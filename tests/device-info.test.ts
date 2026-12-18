import assert from "node:assert/strict";
import test from "node:test";
import { parseLupinCoeffsJson, parseLupinSerial } from "../src/lib/device-info.ts";

export function encodeTestSerial(overrides: { serial?: number; lumDiv?: number; multiplier?: number; marker?: number } = {}): string {
  const bytes = new Uint8Array(26);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, overrides.serial ?? 1592, true);
  view.setUint16(4, 2017, true);
  bytes[6] = 5;
  bytes[7] = 15;
  view.setUint16(10, 643, true);
  view.setFloat32(16, overrides.lumDiv ?? 3.4, true);
  view.setFloat32(20, overrides.multiplier ?? 1, true);
  view.setUint16(24, overrides.marker ?? 13, true);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("").toUpperCase();
}

test("parseLupinSerial decodes serial number, date, firmware and calibration floats", () => {
  const info = parseLupinSerial(encodeTestSerial({ lumDiv: 3.5, multiplier: 1.025, marker: 14 }));
  assert.ok(info);
  assert.equal(info.serialNumber, 1592);
  assert.equal(info.productionDate, "2017-05-15");
  assert.equal(info.lumDiv, 3.5);
  assert.equal(info.multiplier, 1.025);
  assert.equal(info.firmware, "1.4");
});

test("parseLupinSerial rejects non-LUPIN strings, truncated hex and implausible calibration", () => {
  assert.equal(parseLupinSerial(undefined), null);
  assert.equal(parseLupinSerial(""), null);
  assert.equal(parseLupinSerial("LUPIN-0001592"), null);
  assert.equal(parseLupinSerial("ABCD"), null);
  assert.equal(parseLupinSerial("00".repeat(26)), null);
  assert.equal(parseLupinSerial(encodeTestSerial({ lumDiv: 0 })), null);
  assert.equal(parseLupinSerial(encodeTestSerial({ lumDiv: Number.NaN })), null);
  assert.equal(parseLupinSerial(encodeTestSerial({ multiplier: 1e9 })), null);
});

test("parseLupinCoeffsJson imports lupin-coeffs JSON output", () => {
  const info = parseLupinCoeffsJson(JSON.stringify({
    serialNumber: 1592,
    productionDate: "2017-05-15",
    countryCode: 643,
    lumDiv: 3.5,
    multiplier: 1.02,
    firmwareMarker: 13,
  }));
  assert.equal(info.serialNumber, 1592);
  assert.equal(info.lumDiv, 3.5);
  assert.equal(info.multiplier, 1.02);
  assert.equal(info.firmware, "1.3");

  const withRaw = parseLupinCoeffsJson(JSON.stringify({
    serialNumber: 1592,
    lumDiv: 1,
    multiplier: 1,
    raw: encodeTestSerial({ lumDiv: 3.4, multiplier: 1.05 }),
  }));
  assert.equal(withRaw.lumDiv, 3.4);
  assert.equal(withRaw.multiplier, 1.05);
});

test("parseLupinCoeffsJson rejects malformed JSON and out-of-range coefficients", () => {
  assert.throws(() => parseLupinCoeffsJson("not json"), /Некорректный JSON/);
  assert.throws(() => parseLupinCoeffsJson("[]"), /JSON-объект/);
  assert.throws(() => parseLupinCoeffsJson('{"lumDiv":0,"multiplier":1}'), /lumDiv и multiplier/);
  assert.throws(() => parseLupinCoeffsJson('{"lumDiv":3.4,"multiplier":-2}'), /lumDiv и multiplier/);
});
