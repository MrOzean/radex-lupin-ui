import assert from "node:assert/strict";
import test from "node:test";
import { SerialConnection } from "../src/lib/serial.ts";
import type {
  WebUsbApi,
  WebUsbControlTransferParameters,
  WebUsbDevice,
  WebUsbInTransferResult,
} from "../src/lib/webusb-cdc.ts";

interface ControlCall {
  setup: WebUsbControlTransferParameters;
  data?: Uint8Array;
}

class FakeUsbDevice extends EventTarget implements WebUsbDevice {
  readonly vendorId = 0xabba;
  readonly productId = 0xe011;
  readonly serialNumber = "38060000E107050F00008302000000009A9959400000803F0D00";
  opened = false;
  configuration = null as WebUsbDevice["configuration"];
  readonly claimedInterfaces: number[] = [];
  readonly controlCalls: ControlCall[] = [];
  readonly writes: Uint8Array[] = [];
  readonly inTransfers: number[] = [];
  pendingRead: ((result: WebUsbInTransferResult) => void) | null = null;
  rejectRead: ((reason: unknown) => void) | null = null;
  chunks: DataView[] = [];

  async open(): Promise<void> {
    this.opened = true;
    this.configuration = {
      configurationValue: 1,
      interfaces: [
        {
          interfaceNumber: 0,
          claimed: false,
          alternates: [{
            alternateSetting: 0,
            interfaceClass: 0x02,
            interfaceSubclass: 0x02,
            interfaceProtocol: 0x01,
            endpoints: [],
          }],
        },
        {
          interfaceNumber: 1,
          claimed: false,
          alternates: [{
            alternateSetting: 0,
            interfaceClass: 0x0a,
            interfaceSubclass: 0,
            interfaceProtocol: 0,
            endpoints: [
              { endpointNumber: 1, direction: "in", type: "bulk", packetSize: 64 },
              { endpointNumber: 2, direction: "out", type: "bulk", packetSize: 64 },
            ],
          }],
        },
      ],
    };
  }

  async close(): Promise<void> {
    this.opened = false;
    const reject = this.rejectRead;
    this.pendingRead = null;
    this.rejectRead = null;
    reject?.(new DOMException("Device closed", "AbortError"));
  }

  async selectConfiguration(value: number): Promise<void> {
    if (value !== 1 || !this.configuration) throw new Error("Invalid configuration");
  }

  async claimInterface(interfaceNumber: number): Promise<void> {
    this.claimedInterfaces.push(interfaceNumber);
  }

  async selectAlternateInterface(): Promise<void> {}

  async controlTransferOut(setup: WebUsbControlTransferParameters, data?: BufferSource): Promise<{ status: "ok"; bytesWritten: number }> {
    const bytes = data ? new Uint8Array(data instanceof ArrayBuffer ? data : data.buffer, data.byteOffset, data.byteLength) : undefined;
    this.controlCalls.push({ setup, data: bytes ? new Uint8Array(bytes) : undefined });
    return { status: "ok", bytesWritten: bytes?.byteLength ?? 0 };
  }

  transferIn(endpointNumber: number): Promise<WebUsbInTransferResult> {
    this.inTransfers.push(endpointNumber);
    const next = this.chunks.shift();
    if (next) return Promise.resolve({ status: "ok", data: next });
    return new Promise((resolve, reject) => {
      this.pendingRead = (result) => {
        if (result instanceof Error) reject(result);
        else resolve(result);
      };
      this.rejectRead = reject;
    });
  }

  async transferOut(endpointNumber: number, data: BufferSource): Promise<{ status: "ok"; bytesWritten: number }> {
    const bytes = new Uint8Array(data instanceof ArrayBuffer ? data : data.buffer, data.byteOffset, data.byteLength);
    this.writes.push(new Uint8Array(bytes));
    return { status: "ok", bytesWritten: bytes.byteLength };
  }

  async clearHalt(): Promise<void> {}
}

class FakeUsbApi extends EventTarget implements WebUsbApi {
  deviceRequests = 0;
  lastFilters: Array<{ vendorId: number; productId?: number }> | undefined;
  private readonly device: FakeUsbDevice;

  constructor(device: FakeUsbDevice) {
    super();
    this.device = device;
  }

  async requestDevice(options?: { filters?: Array<{ vendorId: number; productId?: number }> }): Promise<WebUsbDevice> {
    this.deviceRequests++;
    this.lastFilters = options?.filters;
    return this.device;
  }
}

function installNavigator(value: Record<string, unknown>, t: { after: (callback: () => void) => void }): void {
  const original = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { configurable: true, value });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "navigator", original);
    else delete (globalThis as { navigator?: unknown }).navigator;
  });
}

const ANDROID_UA = "Mozilla/5.0 (Linux; Android 11; Pixel 3) AppleWebKit/537.36 Chrome/131.0.0.0 Mobile Safari/537.36";

test("Android automatically selects WebUSB CDC-ACM and configures 921600 8N1 and DTR", async (t) => {
  const device = new FakeUsbDevice();
  const usb = new FakeUsbApi(device);
  let serialRequests = 0;
  installNavigator({
    userAgent: ANDROID_UA,
    usb,
    serial: { requestPort: async () => { serialRequests++; throw new Error("must not be called"); } },
  }, t);

  const connection = new SerialConnection();
  assert.equal(SerialConnection.preferredTransport(), "webusb");
  await connection.connect(921600);

  assert.equal(connection.state, "connected");
  assert.equal(serialRequests, 0);
  assert.equal(usb.deviceRequests, 1);
  assert.deepEqual(usb.lastFilters, [{ vendorId: 0xabba, productId: 0xe011 }]);
  assert.deepEqual(device.claimedInterfaces, [0, 1]);
  assert.deepEqual(device.inTransfers, [1]);

  const lineCoding = device.controlCalls.find((call) => call.setup.request === 0x20);
  assert.ok(lineCoding?.data);
  assert.equal(new DataView(lineCoding.data.buffer).getUint32(0, true), 921600);
  assert.deepEqual([...lineCoding.data.slice(4)], [1, 0, 8]);

  const lineStates = device.controlCalls
    .filter((call) => call.setup.request === 0x22)
    .map((call) => call.setup.value);
  assert.deepEqual(lineStates, [0, 0, 1]);

  assert.equal(connection.deviceInfo?.serialNumber, 1592);
  assert.equal(connection.deviceInfo?.lumDiv, 3.4);
  assert.equal(connection.deviceInfo?.multiplier, 1);
  assert.equal(connection.deviceInfo?.firmware, "1.3");

  await connection.disconnect();
  assert.equal(connection.state, "disconnected");
  assert.equal(device.opened, false);
});

test("WebUSB forwards binary stream chunks and writes bulk OUT packets", async (t) => {
  const device = new FakeUsbDevice();
  const usb = new FakeUsbApi(device);
  installNavigator({ userAgent: ANDROID_UA, usb }, t);

  const connection = new SerialConnection();
  const received: Uint8Array[] = [];
  connection.addEventListener("data", (event) => {
    received.push((event as CustomEvent<Uint8Array>).detail);
  });

  await connection.connect();
  device.chunks.push(new DataView(Uint8Array.from([0x4f, 0x53, 0x43]).buffer));
  device.chunks.push(new DataView(Uint8Array.from([0x49, 0x4c, 0x4c]).buffer));
  const pending = device.pendingRead;
  device.pendingRead = null;
  pending?.({ status: "ok", data: new DataView(Uint8Array.from([0x01]).buffer) });

  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(received.map((chunk) => [...chunk]), [[1], [79, 83, 67], [73, 76, 76]]);
  await connection.disconnect();

  // Reconnect reuses the granted USBDevice without a second picker.
  await connection.connect();
  const tx = Uint8Array.from([0xaa, 0x55, 0x01]);
  await connection.write(tx);
  assert.deepEqual(device.writes.map((bytes) => [...bytes]), [[0xaa, 0x55, 0x01]]);
  assert.equal(usb.deviceRequests, 1);
  await connection.disconnect();
});

test("WebUSB unplug reports connection loss and allows reconnecting", async (t) => {
  const device = new FakeUsbDevice();
  const usb = new FakeUsbApi(device);
  installNavigator({ userAgent: ANDROID_UA, usb }, t);

  const connection = new SerialConnection();
  await connection.connect();

  const lost = new Promise<string>((resolve) => {
    connection.addEventListener("connectionloss", (event) => {
      resolve((event as CustomEvent<string>).detail);
    }, { once: true });
  });
  const error = new Error("USB device removed");
  const rejectRead = device.pendingRead;
  device.pendingRead = null;
  rejectRead?.(error as unknown as WebUsbInTransferResult);
  usb.dispatchEvent(Object.assign(new Event("disconnect"), { device }));

  assert.match(await lost, /USB/);
  assert.equal(connection.state, "disconnected");

  await connection.connect();
  assert.equal(connection.state, "connected");
  assert.equal(usb.deviceRequests, 2);
  await connection.disconnect();
});

test("manual WebUSB disconnect does not report an unexpected connection loss", async (t) => {
  const device = new FakeUsbDevice();
  const usb = new FakeUsbApi(device);
  installNavigator({ userAgent: ANDROID_UA, usb }, t);

  const connection = new SerialConnection();
  let unexpectedLoss = false;
  connection.addEventListener("connectionloss", () => { unexpectedLoss = true; });

  await connection.connect();
  await connection.disconnect();
  await new Promise((resolve) => setTimeout(resolve, 10));

  assert.equal(unexpectedLoss, false);
  assert.equal(connection.state, "disconnected");
  assert.equal(device.opened, false);
});

test("desktop prefers WebSerial and does not open WebUSB when the picker is cancelled", async (t) => {
  const device = new FakeUsbDevice();
  const usb = new FakeUsbApi(device);
  installNavigator({
    userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0.0.0",
    usb,
    serial: {
      requestPort: async () => {
        throw new DOMException("No port selected by the user.", "NotFoundError");
      },
    },
  }, t);

  assert.equal(SerialConnection.preferredTransport(), "webserial");
  const connection = new SerialConnection();
  await assert.rejects(connection.connect(), { name: "NotFoundError" });
  assert.equal(usb.deviceRequests, 0);
  assert.equal(connection.state, "disconnected");
});

test("explicit WebUSB transport override works on desktop", async (t) => {
  const device = new FakeUsbDevice();
  const usb = new FakeUsbApi(device);
  let serialRequests = 0;
  installNavigator({
    userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0.0.0",
    usb,
    serial: { requestPort: async () => { serialRequests++; return new EventTarget(); } },
  }, t);

  const connection = new SerialConnection();
  await connection.connect(921600, "webusb");
  assert.equal(connection.state, "connected");
  assert.equal(serialRequests, 0);
  assert.equal(usb.deviceRequests, 1);
  assert.equal(connection.deviceInfo?.serialNumber, 1592);
  await connection.disconnect();
});

test("browser without WebSerial falls back to WebUSB automatically", async (t) => {
  const device = new FakeUsbDevice();
  const usb = new FakeUsbApi(device);
  installNavigator({
    userAgent: "Mozilla/5.0 (X11; Linux x86_64) Chrome/131.0.0.0",
    usb,
  }, t);

  assert.equal(SerialConnection.supported(), true);
  const connection = new SerialConnection();
  await connection.connect();
  assert.equal(connection.state, "connected");
  assert.equal(usb.deviceRequests, 1);
  await connection.disconnect();
});
