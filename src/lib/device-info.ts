/** Factory calibration and identity decoded from the LUPIN USB serial-number descriptor. */
export interface LupinDeviceInfo {
  serialNumber: number;
  productionDate: string;
  lumDiv: number;
  multiplier: number;
  firmware: string;
  raw: string;
}

function hexToBytes(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

function round6(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

/**
 * Decodes the 26-byte hex payload stored in the USB iSerial descriptor
 * (see tools/lupin-coeffs/main.go). Returns null for non-LUPIN strings.
 */
export function parseLupinSerial(serial: string | undefined | null): LupinDeviceInfo | null {
  if (!serial) return null;
  const hex = serial.replace(/[^0-9a-fA-F]/g, "").toLowerCase();
  if (hex.length < 52) return null;
  const bytes = hexToBytes(hex);
  const view = new DataView(bytes.buffer);

  const serialNumber = view.getUint32(0, true);
  const year = view.getUint16(4, true);
  const month = bytes[6];
  const day = bytes[7];
  const lumDiv = round6(view.getFloat32(16, true));
  const multiplier = round6(view.getFloat32(20, true));
  const marker = view.getUint16(24, true);

  if (year < 2000 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  if (!(lumDiv >= 0.001 && lumDiv <= 100) || !(multiplier >= 0.001 && multiplier <= 100)) return null;

  return {
    serialNumber,
    productionDate: `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`,
    lumDiv,
    multiplier,
    firmware: `${Math.floor(marker / 10)}.${marker % 10}`,
    raw: hex,
  };
}

function isValidCoefficient(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0.001 && value <= 100;
}

/** Parses JSON printed by `tools/lupin-coeffs` (e.g. `lupin-coeffs > calibration.json`). */
export function parseLupinCoeffsJson(text: string): LupinDeviceInfo {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("Некорректный JSON калибровки");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("Ожидается JSON-объект от lupin-coeffs");
  }
  const record = parsed as Record<string, unknown>;
  if (record.raw !== undefined && typeof record.raw === "string") {
    const fromRaw = parseLupinSerial(record.raw);
    if (fromRaw) return fromRaw;
  }
  if (!isValidCoefficient(record.lumDiv) || !isValidCoefficient(record.multiplier)) {
    throw new Error("В JSON нет корректных lumDiv и multiplier (0.001…100)");
  }
  const serialNumber = typeof record.serialNumber === "number" && Number.isInteger(record.serialNumber) && record.serialNumber >= 0
    ? record.serialNumber
    : 0;
  const marker = typeof record.firmwareMarker === "number" && Number.isInteger(record.firmwareMarker) && record.firmwareMarker >= 0
    ? record.firmwareMarker
    : 0;
  return {
    serialNumber,
    productionDate: typeof record.productionDate === "string" ? record.productionDate : "",
    lumDiv: record.lumDiv,
    multiplier: record.multiplier,
    firmware: marker > 0 ? `${Math.floor(marker / 10)}.${marker % 10}` : "",
    raw: typeof record.raw === "string" ? record.raw.replace(/[^0-9a-fA-F]/g, "").toLowerCase() : "",
  };
}
