import { computed, inject, Injectable, OnDestroy, signal } from "@angular/core";
import { dominantFrequencies, powerSpectrum, signalStats, type SampleArray, type SignalStats, type SpectrumBin } from "../../lib/analysis";
import { decodeBpulse } from "../../lib/bpulse";
import type { DemoChunk } from "../../lib/demo";
import { parseLupinCoeffsJson, type LupinDeviceInfo } from "../../lib/device-info";
import type { DeviceMetadata } from "../../lib/measurement-file";
import type { SerialTransportKind } from "../../lib/serial";
import { LowPassFilter } from "../../lib/filter";
import {
  assessFlicker,
  assessIlluminance,
  DEFAULT_LIGHTING_PROFILE_ID,
  LIGHTING_PROFILES,
  lightingProfileById,
} from "../../lib/lighting";
import {
  decodeMeasurementFile,
  type MeasurementFileData,
  type MeasurementType,
} from "../../lib/measurement-file";
import { downloadBlob, downloadText, Recording, samplesToCsv } from "../../lib/recording";
import {
  decodeSnapshotFile,
  encodeSnapshotFile,
  isSnapshotFile,
  snapshotToMeasurementData,
} from "../../lib/snapshot-file";
import { DemoService } from "./demo.service";
import { SerialService } from "./serial.service";

export interface LoadedMeasurement extends MeasurementFileData {
  fileName: string;
}

export interface OverlayTrack {
  fileName: string;
  samples: Float32Array;
  sampleRate: number;
  label: string;
  detail: string;
}

export type StreamState = "live" | "waiting" | "stalled" | "paused" | "archive" | "idle";

@Injectable({ providedIn: "root" })
export class MeasurementService implements OnDestroy {
  readonly serial = inject(SerialService);
  readonly demo = inject(DemoService);
  private readonly recorder = new Recording();
  private buffer = new Float32Array(2000);
  private rawSnapshotBuffer = new Float32Array(2000);
  private rawSnapshotCount = 0;
  private sampleCount = 0;
  private lastRecorded = 0;
  private lowPass = new LowPassFilter(2000);
  private activeScale: number | null = null;
  private readonly streamClock = signal(Date.now());
  private readonly streamTimer = setInterval(() => this.streamClock.set(Date.now()), 500);

  readonly stats = signal<SignalStats>({ minimum: 0, maximum: 0, mean: 0, flickerPercent: 0 });
  readonly samples = signal<SampleArray>([]);
  readonly spectrum = signal<readonly SpectrumBin[]>([]);
  readonly spectrumMaxFrequency = signal(3000);
  readonly sampleRate = signal(2000);
  readonly spectrumLimit = computed(() => Math.min(this.spectrumMaxFrequency(), this.sampleRate() / 2));
  readonly running = signal(false);
  readonly correction = signal(loadNumberSetting("lupin-correction", 1));
  /** Luminance conversion factor recovered from the LUPIN USB serial string (lumDiv). */
  readonly luminanceDivisor = signal(loadNumberSetting("lupin-luminance-divisor", 3.4));
  readonly factoryInfo = signal<LupinDeviceInfo | null>(null);
  private factoryCalibration = loadFactoryCalibration();
  readonly calibrationDiffersFromFactory = computed(() => {
    const info = this.factoryInfo();
    return info !== null
      && (this.correction() !== info.multiplier || this.luminanceDivisor() !== info.lumDiv);
  });
  /** Combined display scale: correction / (luminance ? luminanceDivisor : 1). */
  readonly displayScale = computed(() =>
    this.correction() / (this.measurementType() === "luminance" ? this.luminanceDivisor() : 1));
  readonly measurementType = signal<MeasurementType>("illuminance");
  readonly lightingProfiles = LIGHTING_PROFILES;
  readonly lightingProfileId = signal(DEFAULT_LIGHTING_PROFILE_ID);
  readonly lightingProfile = computed(() => lightingProfileById(this.lightingProfileId()));
  readonly levelMinimum = computed(() => this.measurementType() === "luminance" ? 50 : this.lightingProfile().minimumLux);
  readonly levelMaximum = computed(() => this.measurementType() === "luminance" ? 1000 : this.lightingProfile().greenMaximumLux);
  readonly unit = computed(() => this.measurementType() === "illuminance" ? "лк" : "кд/м²");
  readonly filterEnabled = signal(true);
  readonly comment = signal("");
  readonly recordActive = signal(false);
  readonly recordCount = signal(0);
  readonly recordSampleCount = signal(0);
  readonly recordSampleRate = signal(2000);
  readonly recordDuration = computed(() => this.recordSampleCount() / this.recordSampleRate());
  readonly archive = signal<LoadedMeasurement | null>(null);
  readonly overlay = signal<OverlayTrack | null>(null);
  /** Overlay samples scaled by the current display units (лк or кд/м²). */
  readonly overlayTrack = computed(() => {
    const track = this.overlay();
    if (!track) return null;
    const scale = this.displayScale();
    return {
      samples: scale === 1 ? track.samples : track.samples.map((value) => value * scale),
      label: `Эталон: ${track.label}`,
      sampleRate: track.sampleRate,
    };
  });
  readonly overlaySpectrum = computed(() => {
    const track = this.overlay();
    if (!track) return null;
    // The overlay keeps its own sample rate (6000 Hz in .bpulse), so limit
    // the spectrum by its own Nyquist rather than the live/demo stream's.
    const limit = Math.min(this.spectrumMaxFrequency(), track.sampleRate / 2);
    return powerSpectrum(track.samples, track.sampleRate, limit);
  });
  /** The spectrum x-axis must cover both the live signal and the overlay. */
  readonly spectrumChartMax = computed(() => {
    const overlayMax = this.overlaySpectrum()?.at(-1)?.frequency ?? 0;
    return Math.max(this.spectrumLimit(), overlayMax);
  });
  readonly overlayStats = computed(() => {
    const track = this.overlayTrack();
    return track ? signalStats(track.samples) : null;
  });
  readonly playbackOffset = signal(0);
  readonly playbackWindowSize = signal(2000);
  readonly playbackDuration = computed(() => (this.archive()?.samples.length ?? 0) / this.sampleRate());
  readonly playbackPosition = computed(() => this.playbackOffset() / this.sampleRate());
  readonly playbackWindowSeconds = computed(() => this.playbackWindowSize() / this.sampleRate());
  readonly playbackMaxOffset = computed(() => Math.max(0, (this.archive()?.samples.length ?? 0) - this.playbackWindowSize()));
  readonly lastPacketAt = signal<number | null>(null);
  readonly connectionIssue = signal<string | null>(null);
  readonly dominant = computed(() => dominantFrequencies(this.spectrum()));
  readonly connected = computed(() => this.serial.state() === "connected");
  readonly streamState = computed<StreamState>(() => {
    this.streamClock();
    if (this.archive()) return "archive";
    if (!this.connected() && !this.demo.running()) return "idle";
    if (!this.running()) return "paused";
    const lastPacket = this.lastPacketAt();
    if (lastPacket === null) return "waiting";
    // A 24 KB packet arrives about once per second; on mobile, UI rendering can
    // briefly delay packet assembly. Consider the link alive while bytes arrive
    // and only report a stall after 5 s without any stream activity.
    const lastActivity = this.connected()
      ? Math.max(lastPacket, this.serial.lastByteAt() ?? 0)
      : lastPacket;
    return Date.now() - lastActivity > 5000 ? "stalled" : "live";
  });
  readonly streamAlert = computed(() => {
    const issue = this.connectionIssue();
    if (issue) return `LUPIN отключён: ${issue}`;
    if (this.streamState() === "stalled") return "Поток данных остановился. Проверьте USB-подключение или переподключите прибор.";
    return null;
  });
  readonly streamStatusText = computed(() => {
    const state = this.streamState();
    if (state === "live") {
      const lastPacket = this.lastPacketAt();
      const age = lastPacket === null ? 0 : Math.max(0, (this.streamClock() - lastPacket) / 1000);
      return `Пакеты принимаются · ${age.toFixed(1)} с назад`;
    }
    if (state === "waiting") return "Ожидание первого пакета";
    if (state === "stalled") {
      const lastPacket = this.lastPacketAt();
      const lastActivity = this.connected()
        ? Math.max(lastPacket ?? 0, this.serial.lastByteAt() ?? 0)
        : lastPacket ?? 0;
      const seconds = lastActivity === 0 ? 0 : (this.streamClock() - lastActivity) / 1000;
      return `Нет данных ${seconds.toFixed(1)} с`;
    }
    if (state === "paused") return "Поток на паузе";
    if (state === "archive") return "Архивный сигнал";
    return "Источник остановлен";
  });
  readonly levelAssessment = computed(() => {
    const value = this.stats().mean;
    if (this.samples().length === 0 || this.stats().maximum <= 0) {
      return { tone: "idle", text: "Нет сигнала" };
    }
    // Luminance limits are a visual approximation; illuminance uses the selected normative guide.
    const luminance = this.measurementType() === "luminance";
    const assessment = luminance
      ? value < 50
        ? { tone: "warning" as const, text: "Ниже 50 кд/м²" }
        : value > 1000
          ? { tone: "warning" as const, text: "Выше 1000 кд/м²" }
          : { tone: "good" as const, text: "Зелёная зона · 50–1000 кд/м²" }
      : assessIlluminance(value, this.lightingProfile());
    return assessment;
  });
  readonly flickerAssessment = computed(() => {
    const flicker = this.stats().flickerPercent;
    if (this.samples().length === 0 || this.stats().maximum <= 0) {
      return { tone: "idle", text: "Нет сигнала" };
    }
    return assessFlicker(flicker, this.lightingProfile());
  });
  readonly modeLabel = computed(() => this.archive() ? "FILE" : this.running() ? "LIVE" : "PAUSE");
  readonly sourceName = computed(() => {
    const archive = this.archive();
    if (archive) return `Архив · ${archive.fileName}`;
    if (this.connected()) return this.running() ? "RADEX LUPIN · live" : "RADEX LUPIN · пауза";
    return this.demo.running() ? "Виртуальный светильник" : "Источник остановлен";
  });
  readonly statusText = computed(() => {
    const state = this.streamState();
    if (state === "archive") return "Архив · просмотр";
    if (state === "waiting") return this.connected() ? "LUPIN · ожидание данных" : "Демо · запуск";
    if (state === "stalled") return this.connected() ? "LUPIN · нет пакетов" : "Демо · нет данных";
    if (state === "paused") return this.connected() ? "Пауза · порт открыт" : "Пауза";
    if (state === "live") return this.connected() ? "LUPIN · live" : "Демо-режим";
    return "Остановлено";
  });

  constructor() {
    this.demo.packets.subscribe((chunk) => this.processChunk(chunk));
    this.serial.packets.subscribe((chunk) => this.processChunk(chunk));
    this.serial.connectionLoss.subscribe((reason) => {
      this.connectionIssue.set(reason);
      this.stopRecording();
      this.running.set(false);
      this.lastPacketAt.set(null);
    });
  }

  /** Start the built-in virtual light source (explicit user action). */
  startDemo(): void {
    if (this.archive() || this.demo.running()) return;
    this.lastPacketAt.set(null);
    this.rawSnapshotCount = 0;
    this.sampleRate.set(2000);
    this.lowPass = new LowPassFilter(2000);
    this.demo.start();
    this.running.set(true);
  }

  async connect(transport?: SerialTransportKind): Promise<void> {
    await this.serial.connect(921600, transport);
    const info = this.serial.deviceInfo();
    this.factoryInfo.set(info);
    if (info) this.syncFactoryCalibration(info);
    this.connectionIssue.set(null);
    this.stopRecording();
    if (this.archive()) this.resetSessionSettings();
    this.archive.set(null);
    this.playbackOffset.set(0);
    this.lastPacketAt.set(null);
    this.rawSnapshotCount = 0;
    this.demo.stop();
    this.sampleRate.set(6000);
    this.lowPass = new LowPassFilter(6000);
    this.running.set(true);
  }

  async disconnect(): Promise<void> {
    this.stopRecording();
    await this.serial.disconnect();
    this.running.set(false);
  }

  dismissConnectionIssue(): void {
    this.connectionIssue.set(null);
  }

  togglePause(): void {
    if (this.archive()) return;
    if (this.connected()) {
      if (!this.running()) this.lowPass.reset();
      this.running.update((running) => !running);
      return;
    }
    if (this.demo.running()) {
      this.demo.stop();
      this.running.set(false);
    } else {
      this.startDemo();
    }
  }

  setCorrection(value: number): void {
    if (Number.isFinite(value) && value > 0) {
      this.correction.set(value);
      saveNumberSetting("lupin-correction", value);
      this.renderPlayback();
    }
  }

  setLuminanceDivisor(value: number): void {
    if (Number.isFinite(value) && value > 0) {
      this.luminanceDivisor.set(value);
      saveNumberSetting("lupin-luminance-divisor", value);
      this.renderPlayback();
    }
  }

  applyFactoryCalibration(): void {
    const info = this.factoryInfo();
    if (!info) return;
    this.setCorrection(info.multiplier);
    this.setLuminanceDivisor(info.lumDiv);
  }

  importCalibration(text: string): LupinDeviceInfo {
    const info = parseLupinCoeffsJson(text);
    this.factoryInfo.set(info);
    this.factoryCalibration = { lumDiv: info.lumDiv, multiplier: info.multiplier };
    saveFactoryCalibration(this.factoryCalibration);
    this.applyFactoryCalibration();
    return info;
  }

  private syncFactoryCalibration(info: LupinDeviceInfo): void {
    const stored = this.factoryCalibration;
    const hasSavedCorrection = loadNumberSetting("lupin-correction", 1) !== 1;
    const hasSavedDivisor = loadNumberSetting("lupin-luminance-divisor", 3.4) !== 3.4;
    const customized = stored
      ? this.correction() !== stored.multiplier || this.luminanceDivisor() !== stored.lumDiv
      : hasSavedCorrection || hasSavedDivisor;

    this.factoryCalibration = { lumDiv: info.lumDiv, multiplier: info.multiplier };
    saveFactoryCalibration(this.factoryCalibration);
    if (!customized) this.applyFactoryCalibration();
  }

  private deviceMetadata(): DeviceMetadata {
    const info = this.serial.deviceInfo();
    if (!this.connected()) return { name: "Виртуальный светильник" };
    return info
      ? { name: "RADEX LUPIN", serialNumber: String(info.serialNumber), firmware: info.firmware }
      : { name: "RADEX LUPIN" };
  }

  setMeasurementType(type: MeasurementType): void {
    this.measurementType.set(type);
    this.renderPlayback();
  }

  setLightingProfile(id: string): void {
    this.lightingProfileId.set(lightingProfileById(id).id);
  }

  setFilterEnabled(enabled: boolean): void {
    this.filterEnabled.set(enabled);
    this.lowPass.reset();
    this.renderPlayback();
  }

  setSpectrumMaxFrequency(value: number): void {
    if (!Number.isFinite(value) || value <= 0) return;
    this.spectrumMaxFrequency.set(value);
    if (this.archive()) this.renderPlayback();
    else this.spectrum.set(powerSpectrum(this.samples(), this.sampleRate(), value));
  }

  toggleRecording(): void {
    if (this.archive()) return;
    if (this.recorder.active) {
      this.stopRecording();
      return;
    }

    const device = this.deviceMetadata();
    const source = this.connected() ? "RADEX LUPIN · USB" : "Виртуальный светильник · demo";
    this.recorder.start(this.sampleRate(), source, device);
    this.lastRecorded = 0;
    this.recordActive.set(true);
    this.recordCount.set(0);
    this.recordSampleCount.set(0);
    this.recordSampleRate.set(this.sampleRate());
  }

  exportCsv(): void {
    const archive = this.archive();
    const comment = this.comment().trim();
    const prefix = comment ? `# ${comment}\r\n` : "";
    if (archive) {
      if (this.samples().length === 0) return;
      const csv = samplesToCsv({
        samples: this.samples(),
        sampleRate: this.sampleRate(),
        startedAt: archive.header.startedAt,
        sampleOffset: this.playbackOffset(),
        unit: this.unit(),
      });
      const baseName = archive.fileName.replace(/\.(lupinlab|lsnap)$/i, "");
      downloadText(prefix + csv, `${baseName}-window-${this.playbackPosition().toFixed(3)}s.csv`);
      return;
    }
    if (this.recorder.count === 0) return;
    downloadText(prefix + this.recorder.toCsv(this.unit()), `lupin-${fileTimestamp()}.csv`);
  }

  /** Save the last second of raw samples (6000 samples at 6 kHz) in the lightweight .lsnap format. */
  saveSnapshot(): boolean {
    if (this.archive() || this.rawSnapshotCount === 0) return false;
    const samples = this.rawSnapshotBuffer.slice(this.rawSnapshotBuffer.length - this.rawSnapshotCount);
    const stats = signalStats(samples);
    const spectrum = powerSpectrum(samples, this.sampleRate(), this.spectrumMaxFrequency());
    const dominant = dominantFrequencies(spectrum);
    const binary = encodeSnapshotFile({
      header: {
        format: "lupin-light-lab",
        kind: "snapshot",
        version: 1,
        encoding: "float32-le",
        capturedAt: new Date().toISOString(),
        sampleRate: this.sampleRate(),
        sampleCount: samples.length,
        measurementType: this.measurementType(),
        correction: this.correction(),
        luminanceDivisor: this.luminanceDivisor(),
        filterEnabled: this.filterEnabled(),
        comment: this.comment().trim(),
        source: this.connected() ? "RADEX LUPIN · USB" : "Виртуальный светильник · demo",
        device: this.deviceMetadata(),
        summary: {
          ...stats,
          dominantFrequencyHz: dominant[0]?.frequency ?? 0,
        },
      },
      samples,
    });
    downloadBlob(binary, `lupin-snapshot-${fileTimestamp()}.lsnap`, "application/octet-stream");
    return true;
  }

  exportMeasurement(): boolean {
    if (this.recorder.sampleCount === 0) return false;
    const binary = this.recorder.toBinary({
      measurementType: this.measurementType(),
      lightingProfileId: this.lightingProfileId(),
      spectrumMaxFrequency: this.spectrumMaxFrequency(),
      correction: this.correction(),
      luminanceDivisor: this.luminanceDivisor(),
      filterEnabled: this.filterEnabled(),
      comment: this.comment(),
    });
    downloadBlob(binary, `lupin-${fileTimestamp()}.lupinlab`, "application/octet-stream");
    return true;
  }

  async loadFile(file: File): Promise<void> {
    const buffer = await file.arrayBuffer();
    const data = isSnapshotFile(buffer)
      ? snapshotToMeasurementData(decodeSnapshotFile(buffer))
      : decodeMeasurementFile(buffer);
    this.stopRecording();
    this.demo.stop();
    if (this.serial.state() !== "disconnected") await this.serial.disconnect();

    this.archive.set({ ...data, fileName: file.name });
    this.lastPacketAt.set(null);
    this.running.set(false);
    this.sampleRate.set(data.header.sampleRate);
    this.measurementType.set(data.header.measurementType);
    this.setLightingProfile(data.header.lightingProfileId ?? DEFAULT_LIGHTING_PROFILE_ID);
    this.spectrumMaxFrequency.set(data.header.spectrumMaxFrequency ?? 3000);
    this.setCorrection(data.header.correction);
    this.setLuminanceDivisor(data.header.luminanceDivisor ?? 3.4);
    this.filterEnabled.set(data.header.filterEnabled);
    this.comment.set(data.header.comment);
    this.playbackWindowSize.set(Math.max(1, Math.round(data.header.sampleRate)));
    this.playbackOffset.set(0);
    this.lowPass = new LowPassFilter(data.header.sampleRate);
    this.renderPlayback();
  }

  async loadOverlay(file: File): Promise<void> {
    const buffer = await file.arrayBuffer();
    if (isSnapshotFile(buffer)) {
      const snapshot = decodeSnapshotFile(buffer);
      const parts = [
        snapshot.header.device?.name,
        `Кп ${snapshot.header.summary.flickerPercent.toFixed(1)} %`,
        snapshot.header.comment,
      ].filter(Boolean);
      this.overlay.set({
        fileName: file.name,
        samples: snapshot.samples,
        sampleRate: snapshot.header.sampleRate,
        label: file.name.replace(/\.lsnap$/i, ""),
        detail: parts.join(" · "),
      });
      return;
    }
    const data = await decodeBpulse(buffer);
    const parts = [
      data.device,
      data.firmware && `fw ${data.firmware}`,
      data.comment,
    ].filter(Boolean);
    this.overlay.set({
      fileName: file.name,
      samples: data.samples,
      sampleRate: data.sampleRate,
      label: file.name.replace(/\.bpulse$/i, ""),
      detail: parts.join(" · "),
    });
  }

  clearOverlay(): void {
    this.overlay.set(null);
  }

  closeFile(): void {
    if (!this.archive()) return;
    this.archive.set(null);
    this.playbackOffset.set(0);
    this.lastPacketAt.set(null);
    this.buffer.fill(0);
    this.sampleCount = 0;
    this.rawSnapshotCount = 0;
    this.resetSessionSettings();
    if (this.connected()) {
      this.sampleRate.set(6000);
      this.lowPass = new LowPassFilter(6000);
      this.running.set(true);
    } else {
      this.demo.stop();
      this.running.set(false);
    }
  }

  setPlaybackOffset(value: number): void {
    if (!this.archive() || !Number.isFinite(value)) return;
    const offset = Math.min(this.playbackMaxOffset(), Math.max(0, Math.round(value)));
    this.playbackOffset.set(offset);
    this.renderPlayback();
  }

  stepPlayback(direction: -1 | 1): void {
    this.setPlaybackOffset(this.playbackOffset() + direction * this.playbackWindowSize());
  }

  setPlaybackWindow(seconds: number): void {
    if (!this.archive() || !Number.isFinite(seconds) || seconds <= 0) return;
    this.playbackWindowSize.set(Math.max(4, Math.round(this.sampleRate() * seconds)));
    this.setPlaybackOffset(this.playbackOffset());
  }

  ngOnDestroy(): void {
    clearInterval(this.streamTimer);
  }

  private processChunk(chunk: DemoChunk): void {
    if (!this.running() || this.archive()) return;
    this.lastPacketAt.set(Date.now());
    if (chunk.samples.length > 0) {
      if (this.rawSnapshotBuffer.length !== chunk.sampleRate) {
        this.rawSnapshotBuffer = new Float32Array(chunk.sampleRate);
        this.rawSnapshotCount = 0;
      }
      if (chunk.samples.length >= this.rawSnapshotBuffer.length) {
        this.rawSnapshotBuffer.set(chunk.samples.subarray(-this.rawSnapshotBuffer.length));
        this.rawSnapshotCount = this.rawSnapshotBuffer.length;
      } else {
        this.rawSnapshotBuffer.copyWithin(0, chunk.samples.length);
        this.rawSnapshotBuffer.set(chunk.samples, this.rawSnapshotBuffer.length - chunk.samples.length);
        this.rawSnapshotCount = Math.min(this.rawSnapshotBuffer.length, this.rawSnapshotCount + chunk.samples.length);
      }
    }
    if (this.recorder.active) {
      if (chunk.sampleRate !== this.recorder.sampleRate) {
        this.stopRecording();
      } else {
        this.recorder.addSamples(chunk.samples);
        this.recordSampleCount.set(this.recorder.sampleCount);
      }
    }

    const scale = this.displayScale();
    if (scale !== this.activeScale) {
      // Unit switch (lx -> cd/m²) or coefficient change: drop the buffered
      // window so the chart restarts in the new scale instead of jumping.
      this.activeScale = scale;
      this.sampleCount = 0;
    }
    const corrected = scale === 1
      ? chunk.samples
      : chunk.samples.map((value) => value * scale);
    const processed = this.filterEnabled() ? this.lowPass.process(corrected) : corrected;

    if (this.buffer.length !== chunk.sampleRate) {
      this.buffer = new Float32Array(chunk.sampleRate);
      this.sampleCount = 0;
    }
    if (processed.length >= this.buffer.length) {
      this.buffer.set(processed.slice(-this.buffer.length));
      this.sampleCount = this.buffer.length;
    } else {
      this.buffer.copyWithin(0, processed.length);
      this.buffer.set(processed, this.buffer.length - processed.length);
      this.sampleCount = Math.min(this.buffer.length, this.sampleCount + processed.length);
    }

    const visible = this.buffer.slice(this.buffer.length - this.sampleCount);
    const analysisSamples = processed.length > this.buffer.length ? processed : visible;
    const stats = signalStats(analysisSamples);
    const spectrum = powerSpectrum(analysisSamples, chunk.sampleRate, this.spectrumMaxFrequency());
    const dominant = dominantFrequencies(spectrum);
    this.samples.set(visible);
    this.sampleRate.set(chunk.sampleRate);
    this.stats.set(stats);
    this.spectrum.set(spectrum);

    const now = Date.now();
    if (this.recorder.active && now - this.lastRecorded >= 250) {
      this.recorder.add({
        timestamp: chunk.timestamp.toISOString(),
        illuminanceLux: stats.mean,
        flickerPercent: stats.flickerPercent,
        dominantFrequencyHz: dominant[0]?.frequency ?? 0,
      });
      this.lastRecorded = now;
      this.recordCount.set(this.recorder.count);
    }
  }

  private renderPlayback(): void {
    const archive = this.archive();
    if (!archive) return;
    const offset = Math.min(this.playbackOffset(), this.playbackMaxOffset());
    const end = Math.min(archive.samples.length, offset + this.playbackWindowSize());
    const raw = archive.samples.slice(offset, end);
    const scale = this.displayScale();
    let processed = scale === 1
      ? raw
      : raw.map((value) => value * scale);
    if (this.filterEnabled()) {
      const warmupOffset = Math.max(0, offset - 100);
      const filterInput = archive.samples.slice(warmupOffset, end);
      const correctedInput = scale === 1
        ? filterInput
        : filterInput.map((value) => value * scale);
      const filtered = new LowPassFilter(this.sampleRate()).process(correctedInput);
      processed = filtered.slice(offset - warmupOffset);
    }
    const spectrum = powerSpectrum(processed, this.sampleRate(), this.spectrumMaxFrequency());
    this.samples.set(processed);
    this.stats.set(signalStats(processed));
    this.spectrum.set(spectrum);
  }

  private stopRecording(): void {
    if (!this.recorder.active) return;
    this.recorder.stop();
    this.recordActive.set(false);
  }

  private resetSessionSettings(): void {
    this.setCorrection(1);
    this.setLuminanceDivisor(3.4);
    this.measurementType.set("illuminance");
    this.lightingProfileId.set(DEFAULT_LIGHTING_PROFILE_ID);
    this.spectrumMaxFrequency.set(3000);
    this.filterEnabled.set(true);
    this.comment.set("");
  }
}

function loadNumberSetting(key: string, fallback: number): number {
  try {
    const raw = localStorage.getItem(key);
    if (raw === null) return fallback;
    const value = Number(raw);
    return Number.isFinite(value) && value > 0 ? value : fallback;
  } catch {
    return fallback;
  }
}

function saveNumberSetting(key: string, value: number): void {
  try {
    localStorage.setItem(key, String(value));
  } catch {
    // Storage can be unavailable in private mode; the in-memory value still works.
  }
}

function loadFactoryCalibration(): { lumDiv: number; multiplier: number } | null {
  try {
    const raw = localStorage.getItem("lupin-factory-calibration");
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === "object" && parsed !== null && "lumDiv" in parsed && "multiplier" in parsed) {
      const { lumDiv, multiplier } = parsed as { lumDiv: unknown; multiplier: unknown };
      if (typeof lumDiv === "number" && typeof multiplier === "number") return { lumDiv, multiplier };
    }
  } catch {
    // Ignore malformed or unavailable storage.
  }
  return null;
}

function saveFactoryCalibration(value: { lumDiv: number; multiplier: number }): void {
  try {
    localStorage.setItem("lupin-factory-calibration", JSON.stringify(value));
  } catch {
    // Storage can be unavailable in private mode.
  }
}

function fileTimestamp(): string {
  return new Date().toISOString().replaceAll(":", "-");
}
