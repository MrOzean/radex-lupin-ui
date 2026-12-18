import type { SignalStats } from "./analysis";
import type { DeviceMetadata, MeasurementFileData, MeasurementFileHeader, MeasurementType } from "./measurement-file";

export interface SnapshotSummary extends SignalStats {
  dominantFrequencyHz: number;
}

export interface SnapshotFileHeader {
  format: "lupin-light-lab";
  kind: "snapshot";
  version: 1;
  encoding: "float32-le";
  capturedAt: string;
  sampleRate: number;
  sampleCount: number;
  measurementType: MeasurementType;
  correction: number;
  luminanceDivisor?: number;
  filterEnabled: boolean;
  comment: string;
  source: string;
  device: DeviceMetadata | null;
  summary: SnapshotSummary;
}

export interface SnapshotFileData {
  header: SnapshotFileHeader;
  samples: Float32Array;
}

const MAGIC = new TextEncoder().encode("LUPINSNP");
const PREFIX_LENGTH = MAGIC.length + 4;
const MAX_HEADER_LENGTH = 1024 * 1024;

/** Binary layout: 8-byte magic "LUPINSNP", uint32 LE JSON length, UTF-8 JSON, float32 LE samples. */
export function encodeSnapshotFile(data: SnapshotFileData): ArrayBuffer {
  validateHeader(data.header, data.samples.length);
  const headerBytes = new TextEncoder().encode(JSON.stringify(data.header));
  if (headerBytes.length > MAX_HEADER_LENGTH) throw new Error("Слишком большой заголовок снимка");

  const output = new Uint8Array(PREFIX_LENGTH + headerBytes.length + data.samples.byteLength);
  output.set(MAGIC, 0);
  new DataView(output.buffer).setUint32(MAGIC.length, headerBytes.length, true);
  output.set(headerBytes, PREFIX_LENGTH);

  const sampleBytes = new Uint8Array(
    data.samples.buffer,
    data.samples.byteOffset,
    data.samples.byteLength,
  );
  if (isLittleEndian()) {
    output.set(sampleBytes, PREFIX_LENGTH + headerBytes.length);
  } else {
    const view = new DataView(output.buffer, PREFIX_LENGTH + headerBytes.length, data.samples.byteLength);
    for (let i = 0; i < data.samples.length; i++) view.setFloat32(i * 4, data.samples[i], true);
  }
  return output.buffer;
}

export function decodeSnapshotFile(input: ArrayBuffer | Uint8Array): SnapshotFileData {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.length < PREFIX_LENGTH) throw new Error("Файл слишком короткий: это не снимок Lupin Light Lab");
  if (!isSnapshotFile(bytes)) throw new Error("Неизвестный формат файла. Ожидается снимок .lsnap");

  const headerLength = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    .getUint32(MAGIC.length, true);
  if (headerLength === 0 || headerLength > MAX_HEADER_LENGTH || PREFIX_LENGTH + headerLength > bytes.length) {
    throw new Error("Повреждён заголовок файла снимка");
  }

  let header: SnapshotFileHeader;
  try {
    header = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(
      bytes.subarray(PREFIX_LENGTH, PREFIX_LENGTH + headerLength),
    )) as SnapshotFileHeader;
  } catch {
    throw new Error("Не удалось прочитать JSON-заголовок файла снимка");
  }
  validateHeader(header);

  const dataOffset = PREFIX_LENGTH + headerLength;
  const expectedBytes = header.sampleCount * 4;
  if (bytes.byteLength - dataOffset !== expectedBytes) {
    throw new Error(`Размер данных снимка не совпадает с заголовком: ожидается ${expectedBytes} байт`);
  }

  const samples = new Float32Array(header.sampleCount);
  if (isLittleEndian()) {
    samples.set(new Float32Array(bytes.slice(dataOffset).buffer));
  } else {
    const view = new DataView(bytes.buffer, bytes.byteOffset + dataOffset, expectedBytes);
    for (let i = 0; i < samples.length; i++) samples[i] = view.getFloat32(i * 4, true);
  }
  for (const sample of samples) {
    if (!Number.isFinite(sample)) throw new Error("Снимок содержит некорректные отсчёты");
  }
  return { header, samples };
}

export function isSnapshotFile(input: ArrayBuffer | Uint8Array): boolean {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  return bytes.length >= MAGIC.length && MAGIC.every((byte, index) => bytes[index] === byte);
}

/** Adapt a 1-second snapshot to the archive model so playback, filtering and CSV export work unchanged. */
export function snapshotToMeasurementData(data: SnapshotFileData): MeasurementFileData {
  const startedAt = data.header.capturedAt;
  const durationMs = (data.header.sampleCount / data.header.sampleRate) * 1000;
  const header: MeasurementFileHeader = {
    format: "lupin-light-lab",
    version: 1,
    encoding: "float32-le",
    createdAt: startedAt,
    startedAt,
    endedAt: new Date(Date.parse(startedAt) + durationMs).toISOString(),
    sampleRate: data.header.sampleRate,
    sampleCount: data.header.sampleCount,
    measurementType: data.header.measurementType,
    spectrumMaxFrequency: Math.min(3000, data.header.sampleRate / 2),
    correction: data.header.correction,
    luminanceDivisor: data.header.luminanceDivisor,
    filterEnabled: data.header.filterEnabled,
    comment: data.header.comment,
    source: data.header.source,
    device: data.header.device,
  };
  return { header, samples: data.samples };
}

function validateHeader(header: SnapshotFileHeader, actualSampleCount?: number): void {
  if (!header || typeof header !== "object") throw new Error("Заголовок файла снимка отсутствует");
  if (header.format !== "lupin-light-lab" || header.kind !== "snapshot" || header.version !== 1 || header.encoding !== "float32-le") {
    throw new Error("Неподдерживаемая версия или кодировка файла снимка");
  }
  if (!Number.isSafeInteger(header.sampleCount) || header.sampleCount <= 0) {
    throw new Error("Некорректное количество отсчётов в заголовке снимка");
  }
  if (actualSampleCount !== undefined && header.sampleCount !== actualSampleCount) {
    throw new Error("Количество отсчётов не совпадает с данными снимка");
  }
  if (!Number.isFinite(header.sampleRate) || header.sampleRate <= 1000) {
    throw new Error("Некорректная или неподдерживаемая частота дискретизации снимка");
  }
  if (!Number.isFinite(header.correction) || header.correction <= 0) {
    throw new Error("Некорректный корректирующий множитель в снимке");
  }
  if (header.luminanceDivisor !== undefined && (!Number.isFinite(header.luminanceDivisor) || header.luminanceDivisor <= 0)) {
    throw new Error("Некорректный коэффициент пересчёта яркости в снимке");
  }
  if (header.measurementType !== "illuminance" && header.measurementType !== "luminance") {
    throw new Error("Неизвестный тип измерения в снимке");
  }
  if (typeof header.capturedAt !== "string" || !Number.isFinite(Date.parse(header.capturedAt))) {
    throw new Error("Некорректная дата снимка");
  }
  if (typeof header.filterEnabled !== "boolean" || typeof header.comment !== "string" || typeof header.source !== "string") {
    throw new Error("Некорректные метаданные снимка");
  }
  if (header.device !== null && (typeof header.device !== "object" || typeof header.device.name !== "string")) {
    throw new Error("Некорректные метаданные прибора в снимке");
  }
  const summary = header.summary;
  if (!summary || typeof summary !== "object") {
    throw new Error("В снимке отсутствует сводка показаний");
  }
  for (const key of ["minimum", "maximum", "mean", "flickerPercent", "dominantFrequencyHz"] as const) {
    if (!Number.isFinite(summary[key])) throw new Error(`Некорректное поле сводки снимка: ${key}`);
  }
  if (summary.minimum > summary.maximum || summary.flickerPercent < 0 || summary.dominantFrequencyHz < 0) {
    throw new Error("Некорректные значения сводки снимка");
  }
}

function isLittleEndian(): boolean {
  return new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;
}
