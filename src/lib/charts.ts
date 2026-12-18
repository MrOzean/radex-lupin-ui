import * as echarts from "echarts/core";
import { BarChart, CandlestickChart, LineChart } from "echarts/charts";
import {
  AxisPointerComponent,
  DataZoomInsideComponent,
  DataZoomSliderComponent,
  GridComponent,
  LegendComponent,
  TooltipComponent,
} from "echarts/components";
import { CanvasRenderer, SVGRenderer } from "echarts/renderers";
import type { EChartsCoreOption, EChartsType } from "echarts/core";
import type { SampleArray, SpectrumBin } from "./analysis";
import { downloadText } from "./recording";

echarts.use([
  LineChart,
  BarChart,
  CandlestickChart,
  GridComponent,
  LegendComponent,
  TooltipComponent,
  AxisPointerComponent,
  DataZoomInsideComponent,
  DataZoomSliderComponent,
  CanvasRenderer,
  SVGRenderer,
]);

const DARK_COLORS = {
  text: "#819590",
  grid: "rgba(154, 181, 176, 0.12)",
  line: "#c8f76b",
  average: "#70d6c2",
  threshold: "#e6b86a",
};
const LIGHT_COLORS = {
  text: "#536760",
  grid: "rgba(42, 75, 62, 0.14)",
  line: "#5b8f28",
  average: "#168b78",
  threshold: "#a66c08",
};
const COLORS = { ...DARK_COLORS };

function isLightTheme(): boolean {
  return document.documentElement.dataset.theme === "light";
}

function syncChartTheme(): void {
  Object.assign(COLORS, isLightTheme() ? LIGHT_COLORS : DARK_COLORS);
}

interface TooltipItem {
  seriesName: string;
  marker: string;
  value: number[];
}

function tooltipHtml(params: unknown, xUnit: string, yUnit: string, yOffset = 0): string {
  const items = params as TooltipItem[];
  if (!Array.isArray(items) || items.length === 0) return "";
  const rows = items.map((item) => {
    const value = item.value.length >= 5 ? item.value[2] : item.value[1] - yOffset;
    return `<div style="display:flex;gap:18px;justify-content:space-between;margin-top:5px">` +
      `<span>${item.marker}${item.seriesName}</span><strong>${value.toFixed(2)} ${yUnit}</strong></div>`;
  }).join("");
  return `<div>Время/частота: <strong>${items[0].value[0].toFixed(3)} ${xUnit}</strong></div>${rows}`;
}

function baseOption(xDecimals = 2): EChartsCoreOption {
  syncChartTheme();
  return {
    animation: false,
    backgroundColor: "transparent",
    grid: { left: 58, right: 22, top: 50, bottom: 67, containLabel: false },
    legend: {
      top: 4,
      right: 8,
      textStyle: { color: COLORS.text, fontSize: 10 },
      itemWidth: 16,
      itemHeight: 7,
      inactiveColor: "#475852",
    },
    tooltip: {
      trigger: "axis",
      backgroundColor: isLightTheme() ? "rgba(255, 255, 255, 0.97)" : "rgba(9, 17, 19, 0.96)",
      borderColor: isLightTheme() ? "#c5d2cb" : "#354640",
      textStyle: { color: isLightTheme() ? "#21332c" : "#e8eeea", fontSize: 11 },
      axisPointer: { type: "line", lineStyle: { color: "#61776f" } },
    },
    dataZoom: [
      {
        type: "inside",
        xAxisIndex: 0,
        filterMode: "none",
        zoomOnMouseWheel: true,
        moveOnMouseMove: true,
        moveOnMouseWheel: false,
      },
      {
        type: "slider",
        xAxisIndex: 0,
        filterMode: "none",
        height: 18,
        bottom: 10,
        borderColor: "transparent",
        backgroundColor: "rgba(154, 181, 176, 0.035)",
        fillerColor: "rgba(112, 214, 194, 0.12)",
        handleStyle: { color: "#70d6c2", borderColor: "#70d6c2" },
        moveHandleStyle: { color: "#5b756c" },
        textStyle: { color: COLORS.text, fontSize: 9 },
        labelFormatter: (value: number) => Number(value.toFixed(xDecimals)).toString(),
        dataBackground: { lineStyle: { color: "#50675e" }, areaStyle: { color: "rgba(112, 214, 194, .05)" } },
        selectedDataBackground: { lineStyle: { color: COLORS.average }, areaStyle: { color: "rgba(112, 214, 194, .1)" } },
      },
    ],
  };
}

abstract class BaseChart {
  protected readonly chart: EChartsType;
  private readonly observer: ResizeObserver;
  private resizeFrame: number | null = null;
  private readonly windowResizeListener = (): void => this.scheduleResize();
  private readonly crossH: HTMLDivElement;
  private readonly onCrossMove = (event: MouseEvent): void => {
    const rect = this.crossHost.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    // grid offsets from baseOption: hide the line outside the plot area
    if (x < 58 || x > rect.width - 22 || y < 50 || y > rect.height - 67) {
      this.onCrossOut();
      return;
    }
    this.crossH.style.display = "block";
    this.crossH.style.transform = `translateY(${y - 50}px)`;
  };
  private readonly onCrossOut = (): void => {
    this.crossH.style.display = "none";
  };
  private readonly crossHost: HTMLElement;

  constructor(host: HTMLElement, private readonly exportName: string) {
    this.chart = echarts.init(host, undefined, { renderer: "canvas" });
    this.crossHost = host;
    this.observer = new ResizeObserver(() => this.scheduleResize());
    this.observer.observe(host);
    if (host.parentElement) this.observer.observe(host.parentElement);
    window.addEventListener("resize", this.windowResizeListener, { passive: true });

    // Custom horizontal cursor line. ECharts 6.1 lost the built-in 'cross'
    // axisPointer shape (upstream regression); the native axisPointer renders
    // the vertical line, this div renders the horizontal one. Styles are
    // inline because Angular's emulated view encapsulation does not reach
    // dynamically created nodes. The line is clipped to the plot grid.
    this.crossH = document.createElement("div");
    this.crossH.style.cssText =
      "position:absolute;display:none;pointer-events:none;z-index:6;" +
      "top:50px;left:58px;width:calc(100% - 80px);height:1px;" +
      "background-image:linear-gradient(to right, #61776f 0 4px, transparent 4px 6px);" +
      "background-size:6px 1px;background-repeat:repeat-x;";
    host.style.position = "relative";
    host.append(this.crossH);
    host.addEventListener("mousemove", this.onCrossMove);
    host.addEventListener("mouseleave", this.onCrossOut);
  }

  private scheduleResize(): void {
    if (this.resizeFrame !== null) cancelAnimationFrame(this.resizeFrame);
    this.resizeFrame = requestAnimationFrame(() => {
      this.resizeFrame = null;
      this.chart.resize();
    });
  }

  resetZoom(): void {
    this.chart.dispatchAction({ type: "dataZoom", start: 0, end: 100 });
  }

  resize(): void {
    this.chart.resize();
  }

  dispose(): void {
    this.observer.disconnect();
    window.removeEventListener("resize", this.windowResizeListener);
    if (this.resizeFrame !== null) cancelAnimationFrame(this.resizeFrame);
    this.crossHost.removeEventListener("mousemove", this.onCrossMove);
    this.crossHost.removeEventListener("mouseleave", this.onCrossOut);
    this.chart.dispose();
  }

  exportImage(format: "png" | "svg"): void {
    const filename = `${this.exportName}-${new Date().toISOString().replaceAll(":", "-")}.${format}`;
    if (format === "png") {
      const link = document.createElement("a");
      link.href = this.chart.getDataURL({ type: "png", pixelRatio: 2, backgroundColor: isLightTheme() ? "#ffffff" : "#131e20" });
      link.download = filename;
      link.click();
      return;
    }

    const rect = this.chart.getDom().getBoundingClientRect();
    const host = document.createElement("div");
    host.style.cssText = `position:fixed;left:-10000px;top:0;width:${rect.width}px;height:${rect.height}px`;
    document.body.appendChild(host);
    const svgChart = echarts.init(host, undefined, { renderer: "svg", width: rect.width, height: rect.height });
    try {
      svgChart.setOption(this.chart.getOption() as EChartsCoreOption);
      const svg = host.querySelector("svg");
      if (!svg) throw new Error("Не удалось создать SVG");
      downloadText(new XMLSerializer().serializeToString(svg), filename, "image/svg+xml;charset=utf-8");
    } finally {
      svgChart.dispose();
      host.remove();
    }
  }
}

export class SignalChart extends BaseChart {
  constructor(host: HTMLElement) {
    super(host, "lupin-signal");
  }

  update(
    samples: SampleArray,
    sampleRate: number,
    unit = "лк",
    timeOffset = 0,
    overlay: { samples: SampleArray; label: string; sampleRate: number } | null = null,
  ): void {
    const points: [number, number][] = new Array(samples.length);
    let sum = 0;
    for (let i = 0; i < samples.length; i++) {
      const value = samples[i];
      sum += value;
      points[i] = [timeOffset + i / sampleRate, value];
    }
    const mean = samples.length > 0 ? sum / samples.length : 0;

    const overlayPoints: [number, number][] = new Array(overlay?.samples.length ?? 0);
    if (overlay) {
      for (let i = 0; i < overlay.samples.length; i++) {
        overlayPoints[i] = [timeOffset + i / overlay.sampleRate, overlay.samples[i]];
      }
    }

    const signalWindow = samples.length > 1 ? (samples.length - 1) / sampleRate : 0;
    const overlayWindow = overlay ? Math.max(1 / overlay.sampleRate, (overlay.samples.length - 1) / overlay.sampleRate) : 0;
    const windowSeconds = Math.max(1, signalWindow, overlayWindow);
    const average: [number, number][] = [[timeOffset, mean], [timeOffset + windowSeconds, mean]];

    this.chart.setOption({
      ...baseOption(),
      tooltip: {
        trigger: "axis",
        formatter: (params: unknown) => tooltipHtml(params, "с", unit),
      },
      xAxis: {
        type: "value",
        name: "Время, с",
        nameLocation: "middle",
        nameGap: 26,
        min: timeOffset,
        max: timeOffset + windowSeconds,
        axisLabel: { color: COLORS.text, fontSize: 10, formatter: (value: number) => value.toFixed(2) },
        nameTextStyle: { color: COLORS.text, fontSize: 9 },
        axisLine: { lineStyle: { color: isLightTheme() ? "#b8c7bf" : "#354640" } },
        splitLine: { lineStyle: { color: COLORS.grid } },
      },
      yAxis: [
        {
          type: "value",
          name: unit,
          scale: true,
          axisLabel: { color: COLORS.text, fontSize: 10 },
          nameTextStyle: { color: COLORS.text },
          splitLine: { lineStyle: { color: COLORS.grid } },
        },
        ...(overlay ? [{
          type: "value",
          scale: true,
          position: "right",
          axisLabel: { color: COLORS.threshold, fontSize: 10 },
          nameTextStyle: { color: COLORS.threshold },
          splitLine: { show: false },
        } as const] : []),
      ],
      series: [
        {
          name: "Сигнал",
          type: "line",
          data: points,
          showSymbol: false,
          sampling: "lttb",
          lineStyle: { color: COLORS.line, width: 1.5 },
          itemStyle: { color: COLORS.line },
          areaStyle: { color: "rgba(200, 247, 107, 0.055)" },
          emphasis: { disabled: true },
        },
        ...(overlay ? [{
          name: overlay.label,
          type: "line",
          yAxisIndex: 1,
          data: overlayPoints,
          showSymbol: false,
          sampling: "lttb",
          lineStyle: { color: COLORS.threshold, width: 1.2 },
          itemStyle: { color: COLORS.threshold },
          emphasis: { disabled: true },
          z: 3,
        } as const] : []),
        {
          name: "Среднее",
          type: "line",
          data: average,
          showSymbol: false,
          lineStyle: { color: COLORS.average, width: 1.2, type: "dashed" },
          itemStyle: { color: COLORS.average },
          emphasis: { disabled: true },
        },
      ],
    } as EChartsCoreOption);
  }
}

export type SpectrumView = "line" | "bars" | "candles";

export class SpectrumChart extends BaseChart {
  private bins: readonly SpectrumBin[] = [];
  private maxFrequency = 0;
  private view: SpectrumView = "bars";
  private overlay: { bins: readonly SpectrumBin[]; label: string } | null = null;

  constructor(host: HTMLElement) {
    super(host, "lupin-spectrum");
  }

  setView(view: SpectrumView): void {
    if (this.view === view) return;
    this.view = view;
    this.chart.clear();
    this.update(this.bins, this.maxFrequency, this.overlay);
  }

  update(bins: readonly SpectrumBin[], maxFrequency = 0, overlay: { bins: readonly SpectrumBin[]; label: string } | null = null): void {
    this.bins = bins;
    this.maxFrequency = maxFrequency;
    this.overlay = overlay;
    const bars = this.view === "bars";
    const candlesView = this.view === "candles";
    const valueOffset = bars ? 100 : 0;
    const displayPoints = bins.map((bin) => [bin.frequency, bin.decibels + valueOffset] as [number, number]);
    const maxFrequencyValue = Math.max(1, maxFrequency || bins.at(-1)?.frequency || 3000);
    const threshold: [number, number][] = [[0, -40 + valueOffset], [maxFrequencyValue, -40 + valueOffset]];
    const overlayPoints = overlay
      ? overlay.bins.map((bin) => [bin.frequency, bin.decibels + valueOffset] as [number, number])
      : null;

    let spectrumSeries: Record<string, unknown>;
    if (candlesView) {
      const candles = bins.map((bin, index) => {
        const open = bins[index - 1]?.decibels ?? bin.decibels;
        const next = bins[index + 1]?.decibels ?? bin.decibels;
        return [bin.frequency, open, bin.decibels, Math.min(open, bin.decibels, next), Math.max(open, bin.decibels, next)];
      });
      spectrumSeries = {
        name: "Спектр",
        type: "candlestick",
        data: candles,
        barWidth: "65%",
        itemStyle: {
          color: "rgba(112, 214, 194, .6)",
          color0: "rgba(200, 247, 107, .5)",
          borderColor: COLORS.average,
          borderColor0: COLORS.line,
        },
      };
    } else {
      spectrumSeries = {
        name: "Спектр",
        type: bars ? "bar" : "line",
        data: displayPoints,
        showSymbol: false,
        barWidth: "70%",
        large: bars,
        lineStyle: { color: COLORS.average, width: 1.5 },
        itemStyle: { color: COLORS.average },
        areaStyle: bars ? undefined : { color: "rgba(112, 214, 194, 0.08)" },
        emphasis: { disabled: true },
      };
    }

    this.chart.setOption({
      ...baseOption(),
      tooltip: {
        trigger: "axis",
        formatter: (params: unknown) => tooltipHtml(params, "Гц", "дБ", valueOffset),
      },
      xAxis: {
        type: "value",
        name: "Частота, Гц",
        nameLocation: "middle",
        nameGap: 26,
        min: 0,
        max: maxFrequencyValue,
        axisLabel: { color: COLORS.text, fontSize: 10, formatter: (value: number) => value.toFixed(0) },
        nameTextStyle: { color: COLORS.text, fontSize: 9 },
        axisLine: { lineStyle: { color: isLightTheme() ? "#b8c7bf" : "#354640" } },
        splitLine: { lineStyle: { color: COLORS.grid } },
      },
      yAxis: {
        type: "value",
        name: "дБ",
        min: bars ? 0 : -100,
        max: bars ? 100 : 0,
        axisLabel: {
          color: COLORS.text,
          fontSize: 10,
          formatter: (value: number) => String(value - valueOffset),
        },
        nameTextStyle: { color: COLORS.text },
        splitLine: { lineStyle: { color: COLORS.grid } },
      },
      series: [
        spectrumSeries,
        ...(overlayPoints ? [{
          name: overlay!.label,
          type: this.view === "bars" ? "bar" : "line",
          data: overlayPoints,
          showSymbol: false,
          barWidth: "35%",
          sampling: this.view === "bars" ? undefined : "lttb",
          lineStyle: { color: COLORS.threshold, width: 1.2 },
          itemStyle: { color: COLORS.threshold, opacity: 0.55 },
          emphasis: { disabled: true },
          z: 3,
        } as const] : []),
        {
          name: "Порог −40 дБ",
          type: "line",
          data: threshold,
          showSymbol: false,
          lineStyle: { color: COLORS.threshold, width: 1, type: "dashed" },
          itemStyle: { color: COLORS.threshold },
          emphasis: { disabled: true },
        },
      ],
    } as EChartsCoreOption);
  }
}
