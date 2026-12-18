import assert from "node:assert/strict";
import test from "node:test";
import {
  decodeSnapshotFile,
  encodeSnapshotFile,
  isSnapshotFile,
  snapshotToMeasurementData,
  type SnapshotFileHeader,
} from "../src/lib/snapshot-file.ts";

function header(sampleCount: number): SnapshotFileHeader {
  return {
    format: "lupin-light-lab",
    kind: "snapshot",
    version: 1,
    encoding: "float32-le",
    capturedAt: "2026-12-18T10:00:00.000Z",
    sampleRate: 6000,
    sampleCount,
    measurementType: "illuminance",
    correction: 1.1,
    luminanceDivisor: 3.4,
    filterEnabled: true,
    comment: "Быстрый снимок рабочего места",
    source: "RADEX LUPIN · Web Serial",
    device: { name: "RADEX LUPIN", serialNumber: "1592", firmware: "1.3" },
    summary: {
      minimum: 140,
      maximum: 155,
      mean: 147.5,
      flickerPercent: 1.53,
      dominantFrequencyHz: 100,
    },
  };
}

test("snapshot round-trip preserves float32 samples and summary", () => {
  const samples = Float32Array.from([140, 147.5, 155, 141.25, 150.75, 149]);
  const original = { header: header(samples.length), samples };
  const binary = encodeSnapshotFile(original);
  const decoded = decodeSnapshotFile(binary);

  assert.equal(isSnapshotFile(binary), true);
  assert.deepEqual(decoded.header, original.header);
  assert.deepEqual(decoded.samples, samples);
  assert.equal(binary.byteLength, 12 + new TextEncoder().encode(JSON.stringify(original.header)).length + samples.byteLength);
});

test("snapshot decoder accepts a bounded Uint8Array view", () => {
  const samples = Float32Array.from([10, 20, 30, 40]);
  const binary = encodeSnapshotFile({ header: header(samples.length), samples });
  const padded = new Uint8Array(binary.byteLength + 12);
  padded.set(new Uint8Array(binary), 5);
  const decoded = decodeSnapshotFile(padded.subarray(5, 5 + binary.byteLength));

  assert.deepEqual(decoded.samples, samples);
});

test("snapshot decoder rejects wrong magic and truncated payload", () => {
  const samples = new Float32Array(100);
  const binary = encodeSnapshotFile({ header: header(samples.length), samples });
  const wrongMagic = new Uint8Array(binary.slice(0));
  wrongMagic[0] = 0;

  assert.equal(isSnapshotFile(wrongMagic), false);
  assert.throws(() => decodeSnapshotFile(wrongMagic), /Неизвестный формат/);
  assert.throws(() => decodeSnapshotFile(binary.slice(0, binary.byteLength - 4)), /Размер данных/);
});

test("snapshot encoder rejects empty data and invalid summary", () => {
  assert.throws(() => encodeSnapshotFile({ header: header(0), samples: new Float32Array(0) }), /количество отсчётов/);
  const badSummary = { ...header(2), summary: { ...header(2).summary, mean: Number.NaN } };
  assert.throws(() => encodeSnapshotFile({ header: badSummary, samples: new Float32Array(2) }), /сводки снимка/);
});

test("snapshotToMeasurementData maps snapshot to a 1-second archive header", () => {
  const samples = Float32Array.from([1, 2, 3, 4]);
  const snapHeader = header(samples.length);
  const archive = snapshotToMeasurementData({ header: snapHeader, samples });

  assert.equal(archive.header.startedAt, snapHeader.capturedAt);
  assert.equal(archive.header.endedAt, "2026-12-18T10:00:00.000Z"); // 4 samples @ 6000 Hz < 1 ms
  assert.equal(archive.header.spectrumMaxFrequency, 3000);
  assert.equal(archive.samples, samples);
});
