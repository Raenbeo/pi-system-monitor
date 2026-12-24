import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { cpus, freemem, totalmem } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import {
  getAgentDir, type ExtensionAPI, type ExtensionContext, type KeybindingsManager, type Theme,
} from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth, visibleWidth, type Component, type TuiMouseEvent } from "@earendil-works/pi-tui";

const WIDGET = "system-monitor";

const LANGUAGES = { en: "English", ko: "한국어" };
type Language = keyof typeof LANGUAGES;

const en = {
  title: "System monitor",
  enabled: "Show",
  on: "On",
  off: "Off",
  placement: "Position",
  below: "Below editor",
  footer: "Footer",
  interval: "Refresh every",
  language: "Language",
  cpuPercent: "CPU usage (%)",
  cpuTemp: "CPU temp (°C)",
  ramPercent: "RAM usage (%)",
  ramAmount: "RAM used/total",
  gpuPercent: "GPU usage (%)",
  gpuTemp: "GPU temp (°C)",
  vramPercent: "VRAM usage (%)",
  vramAmount: "VRAM used/total",
  hint: "↑↓ select · ←→ change",
  close: "close",
  readError: "Could not read monitor settings",
  saveError: "Could not save monitor settings",
};
const TEXT: Record<Language, typeof en> = {
  en,
  ko: {
    title: "시스템 모니터",
    enabled: "표시",
    on: "켜기",
    off: "끄기",
    placement: "위치",
    below: "입력창 아래",
    footer: "하단 상태 칸",
    interval: "새로고침 간격",
    language: "언어",
    cpuPercent: "CPU 사용률 (%)",
    cpuTemp: "CPU 온도 (°C)",
    ramPercent: "RAM 사용률 (%)",
    ramAmount: "RAM 현재/전체",
    gpuPercent: "GPU 사용률 (%)",
    gpuTemp: "GPU 온도 (°C)",
    vramPercent: "VRAM 사용률 (%)",
    vramAmount: "VRAM 현재/전체",
    hint: "↑↓ 이동 · ←→ 변경",
    close: "닫기",
    readError: "모니터 설정을 읽지 못했습니다",
    saveError: "모니터 설정을 저장하지 못했습니다",
  },
};

// Refresh interval in milliseconds.
const MIN = 500, MAX = 2000, STEP = 100;
const STOPS = (MAX - MIN) / STEP + 1;
const toInterval = (value: number) => Math.min(MAX, Math.max(MIN, Math.round(value / STEP) * STEP));

// "below": own centered line under the editor. "footer": Pi's extension status
// area, which some footers (e.g. pi-quota) share with other content.
type Placement = "below" | "footer";

const DEFAULT_METRICS = {
  cpuPercent: true, cpuTemp: true, ramPercent: true, ramAmount: true,
  gpuPercent: true, gpuTemp: true, vramPercent: true, vramAmount: true,
};
const METRICS = Object.keys(DEFAULT_METRICS) as (keyof typeof DEFAULT_METRICS)[];

type Settings = typeof DEFAULT_METRICS & {
  enabled: boolean;
  placement: Placement;
  interval: number;
  language: Language;
};

type Memory = { used: number; total: number }; // GiB

function cpuTimes() {
  let idle = 0, total = 0;
  for (const { times } of cpus()) {
    idle += times.idle;
    total += times.user + times.nice + times.sys + times.irq + times.idle;
  }
  return { idle, total };
}

function systemMemory(): Memory {
  const total = totalmem();
  return { used: (total - freemem()) / 2 ** 30, total: total / 2 ** 30 };
}

function temperature(celsius: number) {
  return celsius >= 0 && celsius <= 150 ? celsius : undefined;
}

function readSensor(file: string) {
  return readFile(file, "utf8").then((text) => text.trim(), () => "");
}

// Discover once, not on every refresh. Never use an arbitrary thermal zone:
// the first sensor is often a disk, the chipset or an integrated GPU.
async function findCpuSensor() {
  if (process.platform !== "linux") return;
  const hwmon = "/sys/class/hwmon";
  for (const entry of await readdir(hwmon).catch(() => [])) {
    const dir = join(hwmon, entry);
    const driver = await readSensor(join(dir, "name"));
    if (driver === "k10temp" && await readSensor(join(dir, "temp2_label")) === "Tdie") {
      return join(dir, "temp2_input");
    }
    // Intel package temperature or AMD Tctl (Tdie when available above).
    if (["coretemp", "k10temp", "k8temp", "zenpower"].includes(driver)) return join(dir, "temp1_input");
  }
  const thermal = "/sys/class/thermal";
  for (const entry of await readdir(thermal).catch(() => [])) {
    if (!entry.startsWith("thermal_zone")) continue;
    const dir = join(thermal, entry);
    if (/^(x86_pkg_temp|cpu[-_]therm(al)?)$/i.test(await readSensor(join(dir, "type")))) {
      return join(dir, "temp");
    }
  }
}

type Monitor = ReturnType<typeof monitor>;

function monitor(settings: Settings) {
  let onUpdate = () => {};
  let previous: ReturnType<typeof cpuTimes> | undefined;
  let cpu: number | undefined;
  let cpuTemp: number | undefined;
  let sensor: Promise<string | undefined> | undefined;
  let readingTemp = false;
  let ram = systemMemory();
  let gpu: number | undefined;
  let gpuTemp: number | undefined;
  let vram: Memory | undefined;

  // Stream from one process rather than launching nvidia-smi on every refresh.
  function startGpu() {
    const smi = spawn("nvidia-smi", [
      "--id=0", "--query-gpu=utilization.gpu,memory.used,memory.total,temperature.gpu",
      "--format=csv,noheader,nounits", `--loop-ms=${settings.interval}`,
    ], { stdio: ["ignore", "pipe", "ignore"] });
    const lines = createInterface({ input: smi.stdout });
    lines.on("line", (line) => {
      const [load = NaN, used = NaN, total = NaN, temp = NaN] = line.split(",").map(Number.parseFloat);
      gpu = load >= 0 && load <= 100 ? load : undefined;
      gpuTemp = temperature(temp);
      vram = total > 0 && used >= 0 && used <= total ? { used: used / 1024, total: total / 1024 } : undefined;
    });
    let stopped = false;
    // Keep the last values when stopped on purpose, e.g. to change the interval.
    const clear = () => { if (!stopped) gpu = gpuTemp = vram = undefined; };
    smi.on("error", clear);
    smi.on("close", clear);
    return () => {
      stopped = true;
      lines.close();
      smi.kill();
    };
  }

  async function tick() {
    if (previous) {
      const current = cpuTimes();
      const elapsed = current.total - previous.total;
      cpu = elapsed > 0 ? 100 * (1 - (current.idle - previous.idle) / elapsed) : undefined;
      previous = current;
    }
    if (settings.ramPercent || settings.ramAmount) ram = systemMemory();
    if (settings.cpuTemp && !readingTemp) {
      readingTemp = true;
      const file = await (sensor ??= findCpuSensor());
      if (file) cpuTemp = temperature(Number.parseFloat(await readSensor(file)) / 1000);
      readingTemp = false;
    }
    onUpdate();
  }

  let stopGpu: (() => void) | undefined;
  let timer = setInterval(tick, settings.interval).unref();
  let restart: NodeJS.Timeout | undefined;

  return {
    onUpdate(callback: () => void) {
      onUpdate = callback;
    },
    syncMetrics() {
      if (settings.cpuPercent) previous ??= cpuTimes();
      else previous = cpu = undefined;
      if (!settings.cpuTemp) cpuTemp = undefined;
      if (settings.gpuPercent || settings.gpuTemp || settings.vramPercent || settings.vramAmount) {
        stopGpu ??= startGpu();
      } else {
        clearTimeout(restart);
        stopGpu?.();
        stopGpu = undefined;
        gpu = gpuTemp = vram = undefined;
      }
      onUpdate();
    },
    setInterval(next: number) {
      clearInterval(timer);
      timer = setInterval(tick, next).unref();
      // Restart nvidia-smi once the slider settles, not on every step.
      clearTimeout(restart);
      restart = setTimeout(() => {
        if (!stopGpu) return;
        stopGpu();
        stopGpu = startGpu();
      }, 300).unref();
    },
    dispose() {
      onUpdate = () => {}; // A sensor read may still be in flight.
      clearInterval(timer);
      clearTimeout(restart);
      stopGpu?.();
    },
    line(width: number, theme: Theme) {
      function value(n: number | undefined, unit: "%" | "°C", padding = 4) {
        if (n === undefined) return theme.fg("dim", (unit === "%" ? "--" : "--°C").padStart(padding));
        const color = n >= 90 ? "error" : n >= 75 ? "warning" : "accent";
        return theme.fg(color, `${Math.round(n)}${unit}`.padStart(padding));
      }
      function amount(memory: Memory) {
        const total = memory.total.toFixed(1);
        const used = memory.used.toFixed(1).padStart(total.length);
        return theme.fg("muted", `${used}/${total} GiB`);
      }

      // Tighten spacing before dropping details. Never drop a device's only enabled field.
      let line = "";
      for (const mode of ["full", "tight", "short", "tiny", "minimal"] as const) {
        const gap = mode === "full" ? "  " : " ";
        const tiny = mode === "tiny" || mode === "minimal";
        const amounts = mode === "full" || mode === "tight";
        function metric(label: string, percent: boolean, load: number | undefined, detail: string | false) {
          if (!percent && !detail) return "";
          const usage = percent && value(load, "%", mode === "full" ? 4 : 3);
          const name = tiny ? label.charAt(0) : label + " ";
          return theme.fg("muted", name) + [usage, detail].filter(Boolean).join(" ");
        }
        function device(label: string, percent: boolean, load: number | undefined, temp: boolean, degrees?: number) {
          const showTemp = temp && (mode !== "minimal" || !percent);
          return metric(label, percent, load, showTemp && value(degrees, "°C"));
        }
        function memory(label: string, percent: boolean, used: boolean, data?: Memory) {
          const showAmount = used && (amounts || !percent);
          const detail = showAmount && (data ? amount(data) : !percent && theme.fg("dim", "--"));
          return metric(label, percent, data && 100 * data.used / data.total, detail);
        }
        const left = [
          device("CPU", settings.cpuPercent, cpu, settings.cpuTemp, cpuTemp),
          memory("RAM", settings.ramPercent, settings.ramAmount, ram),
        ].filter(Boolean).join(gap);
        const right = [
          device("GPU", settings.gpuPercent, gpu, settings.gpuTemp, gpuTemp),
          memory("VRAM", settings.vramPercent, settings.vramAmount, vram),
        ].filter(Boolean).join(gap);
        const space = tiny ? "" : gap;
        line = [left, right].filter(Boolean).join(space + theme.fg("dim", "│") + space);
        if (visibleWidth(line) <= width) return line;
      }
      return truncateToWidth(line, width, "…");
    },
  };
}

// Displays the monitor and returns a function that removes it again.
function show(ctx: ExtensionContext, source: Monitor, placement: Placement) {
  if (placement === "footer") {
    const update = () => {
      ctx.ui.setStatus(WIDGET, source.line(process.stdout.columns || 80, ctx.ui.theme));
    };
    source.onUpdate(update);
    return () => ctx.ui.setStatus(WIDGET, undefined);
  }

  ctx.ui.setWidget(WIDGET, (tui, theme) => {
    source.onUpdate(() => tui.requestRender());
    return {
      invalidate() {},
      render(width: number) {
        const line = source.line(width, theme);
        return [" ".repeat(Math.max(0, Math.floor((width - visibleWidth(line)) / 2))) + line];
      },
    };
  }, { placement: "belowEditor" });
  return () => ctx.ui.setWidget(WIDGET, undefined);
}

function settingsPanel(
  theme: Theme, keys: KeybindingsManager, settings: Settings,
  change: (next: Partial<Settings>) => void, close: () => void,
): Component {
  const FIRST_ROW = 2; // after the border and title
  const rows = ["enabled", "placement", "interval", "language", ...METRICS] as const;
  const SLIDER = rows.indexOf("interval");
  let valueX = 0; // set by render; label widths depend on the language
  let selected = 0;
  let dragging = false;

  function setInterval(value: number) {
    const interval = toInterval(value);
    if (interval !== settings.interval) change({ interval });
  }
  function adjust(direction: number) {
    const key = rows[selected];
    if (key === "placement") change({ placement: settings.placement === "below" ? "footer" : "below" });
    else if (key === "interval") setInterval(settings.interval + direction * STEP);
    else if (key === "language") change({ language: settings.language === "en" ? "ko" : "en" });
    else if (key) change({ [key]: !settings[key] });
  }
  function choices(key: typeof rows[number]) {
    const text = TEXT[settings.language];
    if (key === "interval") return;
    if (key === "placement") return { first: text.below, second: text.footer, firstActive: settings.placement === "below" };
    if (key === "language") return { first: LANGUAGES.en, second: LANGUAGES.ko, firstActive: settings.language === "en" };
    return { first: text.on, second: text.off, firstActive: settings[key] };
  }
  function option(name: string, active: boolean) {
    return active ? theme.fg("accent", `● ${name}`) : theme.fg("dim", `○ ${name}`);
  }
  function slider() {
    const position = (settings.interval - MIN) / STEP;
    return theme.fg("accent", "━".repeat(position) + "●") + theme.fg("dim", "─".repeat(STOPS - 1 - position)) +
      `  ${settings.interval}ms`;
  }

  return {
    invalidate() {},
    render(width) {
      const text = TEXT[settings.language];
      const labelWidth = Math.max(...rows.map((key) => visibleWidth(text[key])));
      valueX = 2 + labelWidth + 2;
      const lines = rows.map((key, i) => {
        const label = text[key];
        const padded = label + " ".repeat(labelWidth - visibleWidth(label));
        const pair = choices(key);
        const value = pair ? option(pair.first, pair.firstActive) + "  " + option(pair.second, !pair.firstActive) : slider();
        return (i === selected ? theme.fg("accent", `› ${padded}`) : `  ${padded}`) + "  " + value;
      });
      const border = theme.fg("border", "─".repeat(width));
      const hint = `  ${text.hint} · ${keys.getKeys("tui.select.cancel").join("/")} ${text.close}`;
      return [border, theme.bold(`  ${text.title}`), ...lines, theme.fg("dim", hint), border]
        .map((line) => truncateToWidth(line, width));
    },
    handleInput(data) {
      if (keys.matches(data, "tui.select.cancel")) close();
      else if (keys.matches(data, "tui.select.up")) selected = (selected + rows.length - 1) % rows.length;
      else if (keys.matches(data, "tui.select.down")) selected = (selected + 1) % rows.length;
      else if (keys.matches(data, "tui.editor.cursorLeft")) adjust(-1);
      else if (keys.matches(data, "tui.editor.cursorRight")) adjust(1);
      else if (selected !== SLIDER && (keys.matches(data, "tui.select.confirm") || matchesKey(data, "space"))) adjust(1);
    },
    // Fullscreen mode only; regular mode leaves the mouse to the terminal.
    handleMouse(event: TuiMouseEvent) {
      const drag = event.type === "drag" && dragging;
      if (event.type === "release") dragging = false;
      if (event.button !== "left" || (event.type !== "press" && !drag)) return undefined;
      if (!drag) {
        const row = event.y - FIRST_ROW;
        const key = rows[row];
        if (!key) return undefined;
        selected = row;
        if (event.x < valueX) return { handled: true, focus: true };
        const pair = choices(key);
        if (pair) {
          // Clicking the active choice or empty space should not flip the setting.
          const start = valueX + (pair.firstActive ? visibleWidth(pair.first) + 4 : 0);
          const end = start + visibleWidth(pair.firstActive ? pair.second : pair.first) + 2;
          if (event.x >= start && event.x < end) adjust(1);
          return { handled: true, focus: true };
        }
        if (event.x >= valueX + STOPS) return { handled: true, focus: true };
        dragging = true;
      }
      setInterval(MIN + (event.x - valueX) * STEP);
      return { handled: true, capture: true, focus: true };
    },
  };
}

export default function (pi: ExtensionAPI) {
  const file = join(getAgentDir(), `${WIDGET}.json`);
  const settings: Settings = { enabled: true, placement: "below", interval: 1000, language: "en", ...DEFAULT_METRICS };
  let source: Monitor | undefined;
  let hide: (() => void) | undefined;

  function stop() {
    hide?.();
    source?.dispose();
    hide = source = undefined;
  }

  function refresh(ctx: ExtensionContext, move = false) {
    if (!settings.enabled || !METRICS.some((key) => settings[key])) return stop();
    source ??= monitor(settings);
    if (!hide || move) {
      hide?.();
      hide = show(ctx, source, settings.placement);
    }
    source.syncMetrics();
  }

  function change(ctx: ExtensionContext, next: Partial<Settings>) {
    Object.assign(settings, next);
    if (next.interval !== undefined) source?.setInterval(next.interval);
    else if (next.language === undefined) refresh(ctx, next.placement !== undefined);
    try {
      writeFileSync(file, JSON.stringify(settings) + "\n");
    } catch {
      ctx.ui.notify(`${TEXT[settings.language].saveError}: ${file}`, "warning");
    }
  }

  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    try {
      const saved = JSON.parse(readFileSync(file, "utf8"));
      settings.enabled = saved.enabled !== false;
      for (const key of METRICS) {
        if (typeof saved[key] === "boolean") settings[key] = saved[key];
      }
      if (saved.placement === "footer") settings.placement = "footer";
      if (saved.language === "ko") settings.language = "ko";
      if (Number.isFinite(saved.interval)) settings.interval = toInterval(saved.interval);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        ctx.ui.notify(`${TEXT[settings.language].readError}: ${file}`, "warning");
      }
    }
    refresh(ctx);
  });

  pi.on("session_shutdown", stop);

  pi.registerCommand("monitor", {
    description: "Open the CPU, RAM, GPU and VRAM monitor settings",
    handler: async (_args, ctx) => {
      if (ctx.mode !== "tui") return;
      await ctx.ui.custom<void>((_tui, theme, keys, done) =>
        settingsPanel(theme, keys, settings, (next) => change(ctx, next), () => done()));
    },
  });
}
