import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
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

interface Settings {
  enabled: boolean;
  placement: Placement;
  interval: number;
  language: Language;
}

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

type Monitor = ReturnType<typeof monitor>;

function monitor(interval: number) {
  let onUpdate = () => {};
  let previous = cpuTimes();
  let cpu: number | undefined;
  let ram = systemMemory();
  let gpu: number | undefined;
  let vram: Memory | undefined;

  // Stream from one process rather than launching nvidia-smi on every refresh.
  function startGpu() {
    const smi = spawn("nvidia-smi", [
      "--id=0", "--query-gpu=utilization.gpu,memory.used,memory.total",
      "--format=csv,noheader,nounits", `--loop-ms=${interval}`,
    ], { stdio: ["ignore", "pipe", "ignore"] });
    const lines = createInterface({ input: smi.stdout });
    lines.on("line", (line) => {
      const [load = NaN, used = NaN, total = NaN] = line.split(",").map(Number.parseFloat);
      gpu = load >= 0 && load <= 100 ? load : undefined;
      vram = total > 0 && used >= 0 && used <= total ? { used: used / 1024, total: total / 1024 } : undefined;
    });
    let stopped = false;
    // Keep the last values when stopped on purpose, e.g. to change the interval.
    const clear = () => { if (!stopped) gpu = vram = undefined; };
    smi.on("error", clear);
    smi.on("close", clear);
    return () => {
      stopped = true;
      lines.close();
      smi.kill();
    };
  }

  function tick() {
    const current = cpuTimes();
    const elapsed = current.total - previous.total;
    cpu = elapsed > 0 ? 100 * (1 - (current.idle - previous.idle) / elapsed) : undefined;
    previous = current;
    ram = systemMemory();
    onUpdate();
  }

  let stopGpu = startGpu();
  let timer = setInterval(tick, interval).unref();
  let restart: NodeJS.Timeout | undefined;

  return {
    onUpdate(callback: () => void) {
      onUpdate = callback;
    },
    setInterval(next: number) {
      interval = next;
      clearInterval(timer);
      timer = setInterval(tick, interval).unref();
      // Restart nvidia-smi once the slider settles, not on every step.
      clearTimeout(restart);
      restart = setTimeout(() => {
        stopGpu();
        stopGpu = startGpu();
      }, 300).unref();
    },
    dispose() {
      clearInterval(timer);
      clearTimeout(restart);
      stopGpu();
    },
    line(width: number, theme: Theme, amounts = true) {
      const compact = width < 40;
      function metric(label: string, value?: number) {
        const percent = value === undefined ? "--" : `${Math.round(value)}%`;
        const color = value === undefined ? "dim" : value >= 90 ? "error" : value >= 75 ? "warning" : "accent";
        const name = width < 32 ? label.charAt(0) : label;
        return theme.fg("muted", name) + (compact ? "" : " ") + theme.fg(color, percent.padStart(4));
      }
      function amount(memory?: Memory) {
        if (!memory) return "";
        const total = memory.total.toFixed(1);
        const used = memory.used.toFixed(1).padStart(total.length);
        return theme.fg("muted", ` ${used}/${total} GiB`);
      }

      const gap = compact ? " " : "  ";
      const left = metric("CPU", cpu) + gap + metric("RAM", 100 * ram.used / ram.total);
      const right = metric("GPU", gpu) + gap + metric("VRAM", vram && 100 * vram.used / vram.total);
      const divider = theme.fg("dim", "│");
      const full = `${left}${amount(ram)}  ${divider}  ${right}${amount(vram)}`;
      const short = width < 34 ? left + divider + right : `${left} ${divider} ${right}`;
      return amounts && visibleWidth(full) <= width ? full : truncateToWidth(short, width);
    },
  };
}

// Displays the monitor and returns a function that removes it again.
function show(ctx: ExtensionContext, source: Monitor, placement: Placement) {
  if (placement === "footer") {
    const update = () => {
      // The footer decides what shares this row, so leave room by omitting GiB
      // amounts unless the terminal is wide.
      const width = process.stdout.columns || 80;
      ctx.ui.setStatus(WIDGET, source.line(width, ctx.ui.theme, width >= 160));
    };
    source.onUpdate(update);
    update();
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
  const ROWS = 4;
  const SLIDER = 2;
  let valueX = 0; // set by render; label widths depend on the language
  let selected = 0;
  let dragging = false;

  function setInterval(value: number) {
    const interval = toInterval(value);
    if (interval !== settings.interval) change({ interval });
  }
  function adjust(direction: number) {
    if (selected === 0) change({ enabled: !settings.enabled });
    else if (selected === 1) change({ placement: settings.placement === "below" ? "footer" : "below" });
    else if (selected === SLIDER) setInterval(settings.interval + direction * STEP);
    else change({ language: settings.language === "en" ? "ko" : "en" });
  }
  function choice(options: [string, boolean][]) {
    return options.map(([name, active]) => active ? theme.fg("accent", `● ${name}`) : theme.fg("dim", `○ ${name}`)).join("  ");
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
      const labels = [text.enabled, text.placement, text.interval, text.language];
      const labelWidth = Math.max(...labels.map(visibleWidth));
      valueX = 2 + labelWidth + 2;
      const values = [
        choice([[text.on, settings.enabled], [text.off, !settings.enabled]]),
        choice([[text.below, settings.placement === "below"], [text.footer, settings.placement === "footer"]]),
        slider(),
        choice([[LANGUAGES.en, settings.language === "en"], [LANGUAGES.ko, settings.language === "ko"]]),
      ];
      const rows = labels.map((label, i) => {
        const padded = label + " ".repeat(labelWidth - visibleWidth(label));
        return (i === selected ? theme.fg("accent", `› ${padded}`) : `  ${padded}`) + "  " + values[i];
      });
      const border = theme.fg("border", "─".repeat(width));
      const hint = `  ${text.hint} · ${keys.getKeys("tui.select.cancel").join("/")} ${text.close}`;
      return [border, theme.bold(`  ${text.title}`), ...rows, theme.fg("dim", hint), border]
        .map((line) => truncateToWidth(line, width));
    },
    handleInput(data) {
      if (keys.matches(data, "tui.select.cancel")) close();
      else if (keys.matches(data, "tui.select.up")) selected = (selected + ROWS - 1) % ROWS;
      else if (keys.matches(data, "tui.select.down")) selected = (selected + 1) % ROWS;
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
        if (row < 0 || row >= ROWS) return undefined;
        selected = row;
        if (event.x < valueX) return { handled: true, focus: true };
        if (row !== SLIDER) {
          adjust(1);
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
  const settings: Settings = { enabled: true, placement: "below", interval: 1000, language: "en" };
  let source: Monitor | undefined;
  let hide: (() => void) | undefined;

  function stop() {
    hide?.();
    source?.dispose();
    hide = source = undefined;
  }

  function refresh(ctx: ExtensionContext) {
    if (!settings.enabled) return stop();
    // Keep the source when only the position changes, so its values stay.
    hide?.();
    source ??= monitor(settings.interval);
    hide = show(ctx, source, settings.placement);
  }

  function change(ctx: ExtensionContext, next: Partial<Settings>) {
    Object.assign(settings, next);
    if (next.interval !== undefined) source?.setInterval(next.interval);
    if (next.enabled !== undefined || next.placement !== undefined) refresh(ctx);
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
