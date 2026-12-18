import { parseLupinSerial, type LupinDeviceInfo } from "./device-info.ts";

/**
 * Minimal USB CDC-ACM (Abstract Control Model) serial transport over WebUSB.
 *
 * Used automatically on Android, where Chromium's WebSerial relies on the OS
 * SerialManager (Android 17+), while WebUSB talks to the USB Host API directly.
 */

const CDC_COMMUNICATION_INTERFACE = 0x02;
const CDC_DATA_INTERFACE = 0x0a;
const CDC_SET_LINE_CODING = 0x20;
const CDC_SET_CONTROL_LINE_STATE = 0x22;
const TRANSFER_CHUNK_SIZE = 16 * 1024;

export interface WebUsbDeviceFilter {
  vendorId: number;
  productId?: number;
}

export interface WebUsbSerialFilter {
  usbVendorId?: number;
  usbProductId?: number;
}

export interface WebUsbEndpoint {
  endpointNumber: number;
  direction: "in" | "out";
  type: "bulk" | "interrupt" | "isochronous" | "control";
  packetSize: number;
}

export interface WebUsbAlternateInterface {
  alternateSetting: number;
  interfaceClass: number;
  interfaceSubclass: number;
  interfaceProtocol: number;
  endpoints: WebUsbEndpoint[];
}

export interface WebUsbInterface {
  interfaceNumber: number;
  claimed: boolean;
  alternates: WebUsbAlternateInterface[];
}

export interface WebUsbConfiguration {
  configurationValue: number;
  interfaces: WebUsbInterface[];
}

export interface WebUsbControlTransferParameters {
  requestType: "standard" | "class" | "vendor";
  recipient: "device" | "interface" | "endpoint" | "other";
  request: number;
  value: number;
  index: number;
}

export interface WebUsbOutTransferResult {
  status: "ok" | "stall" | "babble";
  bytesWritten: number;
}

export interface WebUsbInTransferResult {
  status: "ok" | "stall" | "babble";
  data?: DataView;
}

export interface WebUsbDevice {
  readonly vendorId: number;
  readonly productId: number;
  readonly serialNumber?: string;
  readonly productName?: string;
  readonly manufacturerName?: string;
  readonly opened: boolean;
  readonly configuration: WebUsbConfiguration | null;
  open(): Promise<void>;
  close(): Promise<void>;
  selectConfiguration(configurationValue: number): Promise<void>;
  claimInterface(interfaceNumber: number): Promise<void>;
  selectAlternateInterface(interfaceNumber: number, alternateSetting: number): Promise<void>;
  controlTransferOut(
    setup: WebUsbControlTransferParameters,
    data?: BufferSource,
  ): Promise<WebUsbOutTransferResult>;
  transferIn(endpointNumber: number, length: number): Promise<WebUsbInTransferResult>;
  transferOut(endpointNumber: number, data: BufferSource): Promise<WebUsbOutTransferResult>;
  clearHalt(direction: "in" | "out", endpointNumber: number): Promise<void>;
}

export interface WebUsbConnectionEvent extends Event {
  readonly device: WebUsbDevice;
}

export interface WebUsbApi extends EventTarget {
  requestDevice(options?: { filters?: WebUsbDeviceFilter[] }): Promise<WebUsbDevice>;
}

declare global {
  interface Navigator {
    readonly usb?: WebUsbApi;
  }
}

export interface SerialTransport extends EventTarget {
  readonly readable: ReadableStream<Uint8Array> | null;
  readonly writable: WritableStream<Uint8Array> | null;
  readonly deviceInfo?: LupinDeviceInfo | null;
  open(options: SerialOptions): Promise<void>;
  setSignals(signals: SerialOutputSignals): Promise<void>;
  close(): Promise<void>;
}

interface CdcEndpoints {
  control: WebUsbInterface;
  data: WebUsbInterface;
  bulkIn: number;
  bulkOut: number;
}

function hasBulkEndpoints(alternate: WebUsbAlternateInterface): { bulkIn?: WebUsbEndpoint; bulkOut?: WebUsbEndpoint } {
  let bulkIn: WebUsbEndpoint | undefined;
  let bulkOut: WebUsbEndpoint | undefined;
  for (const endpoint of alternate.endpoints) {
    if (endpoint.type !== "bulk") continue;
    if (endpoint.direction === "in" && !bulkIn) bulkIn = endpoint;
    if (endpoint.direction === "out" && !bulkOut) bulkOut = endpoint;
  }
  return { bulkIn, bulkOut };
}

function findCdcInterfaces(configuration: WebUsbConfiguration): CdcEndpoints {
  const controls: WebUsbInterface[] = [];
  const dataPairs: Array<{ iface: WebUsbInterface; bulkIn: number; bulkOut: number }> = [];

  for (const iface of configuration.interfaces) {
    for (const alternate of iface.alternates) {
      if (alternate.interfaceClass === CDC_COMMUNICATION_INTERFACE) {
        if (!controls.includes(iface)) controls.push(iface);
      } else if (alternate.interfaceClass === CDC_DATA_INTERFACE) {
        const { bulkIn, bulkOut } = hasBulkEndpoints(alternate);
        if (bulkIn && bulkOut && !dataPairs.some((pair) => pair.iface === iface)) {
          dataPairs.push({ iface, bulkIn: bulkIn.endpointNumber, bulkOut: bulkOut.endpointNumber });
        }
      }
    }
  }

  if (controls.length === 0 || dataPairs.length === 0) {
    throw new Error("Устройство не предоставило USB CDC-ACM интерфейсы (control + data)");
  }

  // Single-port CDC-ACM devices (such as LUPIN) expose one control and one data interface.
  // With composite devices, prefer the data interface following the control interface.
  for (const control of controls) {
    const pair = dataPairs.find((candidate) => candidate.iface.interfaceNumber > control.interfaceNumber)
      ?? dataPairs[0];
    return { control, data: pair.iface, bulkIn: pair.bulkIn, bulkOut: pair.bulkOut };
  }
  throw new Error("Не удалось сопоставить интерфейсы USB CDC-ACM");
}

function findAlternate(iface: WebUsbInterface, predicate: (alternate: WebUsbAlternateInterface) => boolean): WebUsbAlternateInterface {
  const alternate = iface.alternates.find(predicate) ?? iface.alternates[0];
  if (!alternate) throw new Error(`Интерфейс USB ${iface.interfaceNumber} не имеет альтернативных настроек`);
  return alternate;
}

function buildLineCoding(options: SerialOptions): Uint8Array<ArrayBuffer> {
  const parityMap: Record<string, number> = { none: 0, odd: 1, even: 2, mark: 3, space: 4 };
  const coding = new Uint8Array(7);
  new DataView(coding.buffer).setUint32(0, options.baudRate, true);
  coding[4] = options.stopBits === 2 ? 2 : 1;
  coding[5] = parityMap[options.parity ?? "none"] ?? 0;
  coding[6] = options.dataBits ?? 8;
  return coding;
}

export class WebUsbCdcPort extends EventTarget implements SerialTransport {
  readable: ReadableStream<Uint8Array> | null = null;
  writable: WritableStream<Uint8Array> | null = null;
  deviceInfo: LupinDeviceInfo | null = null;

  private readonly device: WebUsbDevice;
  private readonly usb: WebUsbApi;
  private endpoints: CdcEndpoints | null = null;
  private dtr = false;
  private rts = false;
  private opened = false;
  private closing = false;
  private listening = false;

  private readonly usbDisconnectListener = (event: Event): void => {
    if ((event as WebUsbConnectionEvent).device === this.device) {
      this.dispatchEvent(new Event("disconnect"));
    }
  };

  constructor(device: WebUsbDevice, usb: WebUsbApi) {
    super();
    this.device = device;
    this.usb = usb;
  }

  static async request(filter: WebUsbSerialFilter, usb: WebUsbApi = navigator.usb!): Promise<WebUsbCdcPort> {
    if (filter.usbVendorId === undefined) throw new Error("Для WebUSB требуется usbVendorId устройства");
    const device = await usb.requestDevice({
      filters: [{ vendorId: filter.usbVendorId, productId: filter.usbProductId }],
    });
    return new WebUsbCdcPort(device, usb);
  }

  async open(options: SerialOptions): Promise<void> {
    if (this.opened) return;
    this.closing = false;
    try {
      if (!this.device.opened) await this.device.open();
      this.deviceInfo = parseLupinSerial(this.device.serialNumber);
      const configuration = this.device.configuration
        ?? (await this.device.selectConfiguration(1), this.device.configuration);
      if (!configuration) throw new Error("USB-устройство не имеет активной конфигурации");

      const endpoints = findCdcInterfaces(configuration);
      for (const iface of [endpoints.control, endpoints.data]) {
        const alternate = findAlternate(
          iface,
          iface === endpoints.control
            ? (alt) => alt.interfaceClass === CDC_COMMUNICATION_INTERFACE
            : (alt) => alt.interfaceClass === CDC_DATA_INTERFACE && !!hasBulkEndpoints(alt).bulkIn,
        );
        if (!iface.claimed) await this.device.claimInterface(iface.interfaceNumber);
        if (alternate.alternateSetting !== 0) {
          await this.device.selectAlternateInterface(iface.interfaceNumber, alternate.alternateSetting);
        }
      }
      this.endpoints = endpoints;

      const coding = buildLineCoding(options);
      await this.device.controlTransferOut({
        requestType: "class",
        recipient: "interface",
        request: CDC_SET_LINE_CODING,
        value: 0,
        index: endpoints.control.interfaceNumber,
      }, coding);
      await this.applyControlLineState();

      this.readable = this.createReadable(endpoints.bulkIn);
      this.writable = this.createWritable(endpoints.bulkOut);
      this.opened = true;
      this.addUsbListener();
    } catch (error) {
      await this.releaseDevice();
      throw error;
    }
  }

  async setSignals(signals: SerialOutputSignals): Promise<void> {
    if (signals.dataTerminalReady !== undefined) this.dtr = signals.dataTerminalReady;
    if (signals.requestToSend !== undefined) this.rts = signals.requestToSend;
    if (!this.opened) return;
    await this.applyControlLineState();
  }

  async close(): Promise<void> {
    this.closing = true;
    this.opened = false;
    this.removeUsbListener();
    await this.releaseDevice();
  }

  private async applyControlLineState(): Promise<void> {
    if (!this.endpoints) return;
    await this.device.controlTransferOut({
      requestType: "class",
      recipient: "interface",
      request: CDC_SET_CONTROL_LINE_STATE,
      value: (this.dtr ? 1 : 0) | (this.rts ? 2 : 0),
      index: this.endpoints.control.interfaceNumber,
    });
  }

  private createReadable(bulkIn: number): ReadableStream<Uint8Array> {
    return new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        try {
          const result = await this.device.transferIn(bulkIn, TRANSFER_CHUNK_SIZE);
          if (this.closing) {
            controller.close();
            return;
          }
          if (result.status === "stall") {
            await this.device.clearHalt("in", bulkIn);
            return;
          }
          if (result.status !== "ok") {
            throw new Error(`Ошибка USB bulk IN: ${result.status}`);
          }
          if (result.data && result.data.byteLength > 0) {
            controller.enqueue(new Uint8Array(result.data.buffer, result.data.byteOffset, result.data.byteLength));
          }
        } catch (error) {
          if (this.closing) controller.close();
          else controller.error(error);
        }
      },
    });
  }

  private createWritable(bulkOut: number): WritableStream<Uint8Array> {
    return new WritableStream<Uint8Array>({
      write: async (chunk) => {
        const result = await this.device.transferOut(bulkOut, new Uint8Array(chunk));
        if (result.status !== "ok") throw new Error(`Ошибка USB bulk OUT: ${result.status}`);
      },
    });
  }

  private addUsbListener(): void {
    if (this.listening) return;
    this.usb.addEventListener("disconnect", this.usbDisconnectListener);
    this.listening = true;
  }

  private removeUsbListener(): void {
    if (!this.listening) return;
    this.usb.removeEventListener("disconnect", this.usbDisconnectListener);
    this.listening = false;
  }

  private async releaseDevice(): Promise<void> {
    this.endpoints = null;
    if (this.device.opened) await this.device.close();
  }
}
