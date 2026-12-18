import type { LupinDeviceInfo } from "./device-info.ts";
import { WebUsbCdcPort, type SerialTransport } from "./webusb-cdc.ts";

export const LUPIN_USB = { usbVendorId: 0xabba, usbProductId: 0xe011 } as const;

export type SerialTransportKind = "webserial" | "webusb";

export interface SerialLogEntry {
  direction: "rx" | "tx" | "system";
  timestamp: Date;
  data: Uint8Array | string;
}

export type SerialState = "disconnected" | "connecting" | "connected";

export class SerialConnection extends EventTarget {
  private port: SerialTransport | null = null;
  private selectedPort: SerialTransport | null = null;
  private transportKind: SerialTransportKind | null = null;
  private reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  private writer: WritableStreamDefaultWriter<Uint8Array> | null = null;
  private readTask: Promise<void> | null = null;
  private closing = false;
  private lossInProgress = false;
  private readonly portDisconnectListener = (): void => {
    void this.handleConnectionLoss("USB-устройство отключено");
  };
  state: SerialState = "disconnected";

  static preferredTransport(): SerialTransportKind | null {
    if (typeof navigator === "undefined") return null;
    const isAndroid = /Android/i.test(navigator.userAgent ?? "");
    if (isAndroid && "usb" in navigator) return "webusb";
    if ("serial" in navigator) return "webserial";
    if ("usb" in navigator) return "webusb";
    return null;
  }

  static supported(): boolean {
    return SerialConnection.preferredTransport() !== null;
  }

  static webUsbSupported(): boolean {
    return typeof navigator !== "undefined" && "usb" in navigator;
  }

  get deviceInfo(): LupinDeviceInfo | null {
    return this.port?.deviceInfo ?? null;
  }

  private async selectPort(kind: SerialTransportKind): Promise<SerialTransport> {
    if (kind === "webusb") {
      return WebUsbCdcPort.request(LUPIN_USB);
    }
    try {
      return await navigator.serial.requestPort({ filters: [LUPIN_USB] });
    } catch (error) {
      // On desktop a cancelled picker (NotFoundError) stays silent; any other
      // WebSerial failure can still try WebUSB when the browser exposes it.
      if ((error as Error)?.name === "NotFoundError" || !("usb" in navigator)) throw error;
      this.log("system", `Web Serial недоступен (${errorMessage(error)}), пробуем WebUSB`);
      return WebUsbCdcPort.request(LUPIN_USB);
    }
  }

  async connect(baudRate = 921600, transport?: SerialTransportKind): Promise<void> {
    if (this.port) return;
    const kind = transport ?? SerialConnection.preferredTransport();
    if (!kind) {
      throw new Error("Web Serial / WebUSB API не поддерживается этим браузером");
    }

    this.state = "connecting";
    this.emitState();
    try {
      this.port = this.selectedPort ?? await this.selectPort(kind);
      this.transportKind = this.selectedPort ? this.transportKind ?? kind : kind;
      this.selectedPort = this.port;
      this.port.addEventListener("disconnect", this.portDisconnectListener);
      await this.port.open({ baudRate, dataBits: 8, stopBits: 1, parity: "none" });
      try {
        await this.port.setSignals({ dataTerminalReady: false, requestToSend: false });
        await new Promise((resolve) => setTimeout(resolve, 50));
        await this.port.setSignals({ dataTerminalReady: true, requestToSend: false });
      } catch (error) {
        this.log("system", `Не удалось установить DTR/RTS: ${errorMessage(error)}`);
      }
      this.writer = this.port.writable?.getWriter() ?? null;
      this.closing = false;
      this.state = "connected";
      const transportLabel = this.transportKind === "webusb" ? "WebUSB CDC" : "Web Serial";
      this.log("system", `Порт открыт (${transportLabel}): ${baudRate} бод, 8N1`);
      this.readTask = this.readLoop();
      this.emitState();
    } catch (error) {
      this.port?.removeEventListener("disconnect", this.portDisconnectListener);
      this.port = null;
      this.writer = null;
      this.state = "disconnected";
      this.emitState();
      throw error;
    }
  }

  private async readLoop(): Promise<void> {
    if (!this.port?.readable) {
      await this.handleConnectionLoss("Порт не предоставил поток чтения");
      return;
    }
    this.reader = this.port.readable.getReader();
    let lossReason: string | null = null;
    try {
      while (!this.closing) {
        const { value, done } = await this.reader.read();
        if (done) {
          if (!this.closing) lossReason = "Устройство завершило поток данных";
          break;
        }
        if (value?.length) {
          this.log("rx", value);
          this.dispatchEvent(new CustomEvent("data", { detail: value }));
        }
      }
    } catch (error) {
      if (!this.closing) lossReason = errorMessage(error);
    } finally {
      try {
        this.reader?.releaseLock();
      } catch {
        // The browser may already have released the reader after a USB disconnect.
      }
      this.reader = null;
      if (lossReason) await this.handleConnectionLoss(lossReason);
    }
  }

  async write(data: Uint8Array): Promise<void> {
    if (!this.writer) throw new Error("Порт не открыт");
    await this.writer.write(data);
    this.log("tx", data);
  }

  async disconnect(): Promise<void> {
    if (!this.port) return;
    this.closing = true;
    this.port.removeEventListener("disconnect", this.portDisconnectListener);
    try {
      await this.reader?.cancel();
      if (this.readTask) await this.readTask;
      try {
        await this.port.setSignals({ dataTerminalReady: false, requestToSend: false });
      } catch {
        // Closing must continue even if the device disappeared concurrently.
      }
      try {
        this.writer?.releaseLock();
      } catch {
        // A pending browser write can release the lock during shutdown.
      }
      this.writer = null;
      await this.port.close();
    } finally {
      this.port = null;
      this.reader = null;
      this.writer = null;
      this.readTask = null;
      this.state = "disconnected";
      this.log("system", "Порт закрыт");
      this.emitState();
    }
  }

  private async handleConnectionLoss(reason: string): Promise<void> {
    if (this.state === "disconnected" || this.lossInProgress) return;
    this.lossInProgress = true;
    this.closing = true;
    this.log("system", `Соединение потеряно: ${reason}`);
    this.port?.removeEventListener("disconnect", this.portDisconnectListener);
    try {
      await this.reader?.cancel();
    } catch {
      // An errored reader is already closed by the browser.
    }
    try {
      this.writer?.releaseLock();
    } catch {
      // The writer lock can already be released by the browser.
    }
    this.writer = null;
    try {
      await this.port?.close();
    } catch {
      // A physically disconnected port commonly cannot be closed cleanly.
    }
    this.port = null;
    this.selectedPort = null;
    this.readTask = null;
    this.state = "disconnected";
    this.lossInProgress = false;
    this.emitState();
    this.dispatchEvent(new CustomEvent<string>("connectionloss", { detail: reason }));
  }

  private log(direction: SerialLogEntry["direction"], data: Uint8Array | string): void {
    const entry: SerialLogEntry = { direction, data, timestamp: new Date() };
    this.dispatchEvent(new CustomEvent("log", { detail: entry }));
  }

  private emitState(): void {
    this.dispatchEvent(new CustomEvent("state", { detail: this.state }));
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function hexDump(data: Uint8Array): string {
  return Array.from(data, (byte) => byte.toString(16).padStart(2, "0").toUpperCase()).join(" ");
}
