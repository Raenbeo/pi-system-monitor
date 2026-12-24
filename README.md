# pi-system-monitor

A [Pi](https://pi.dev) extension that shows CPU and GPU usage and temperature, plus RAM and VRAM usage, below the editor or in the footer.

```text
CPU   5% 52°C  RAM  38% 11.5/30.5 GiB  │  GPU   7% 48°C  VRAM  46%  5.5/12.0 GiB
```

Usage and temperature use the theme's warning color at 75% or 75°C and its error color at 90% or 90°C. On narrow terminals the monitor tightens spacing, then drops GiB amounts and finally temperatures where a percentage is also shown.

## Install

```bash
pi install git:github.com/Raenbeo/pi-system-monitor
```

If Pi is already running, enter `/reload`.

## Settings

Enter `/monitor` to open the settings panel. Changes apply immediately.

```text
  System monitor
  Show             ● On  ○ Off
  Position         ● Below editor  ○ Footer
› Refresh every    ━━━━━●──────────  1000ms
  Language         ● English  ○ 한국어
  CPU usage (%)    ● On  ○ Off
  CPU temp (°C)    ● On  ○ Off
  RAM usage (%)    ● On  ○ Off
  RAM used/total   ● On  ○ Off
  GPU usage (%)    ● On  ○ Off
  GPU temp (°C)    ● On  ○ Off
  VRAM usage (%)   ● On  ○ Off
  VRAM used/total  ● On  ○ Off
```

| Setting | Values |
|---|---|
| Show | Turning it off also stops collecting data |
| Position | `Below editor` (default) uses its own centered line. `Footer` uses the footer's extension status area |
| Refresh every | 500 to 2000 ms in steps of 100 ms (default 1000 ms) |
| Language | English (default) or Korean, for the settings panel and messages |

All eight metrics are independent and on by default. For example, turn off RAM and VRAM percentages to show only the used/total amounts for memory. Turning off all GPU and VRAM metrics stops `nvidia-smi`. Turning off every metric hides the line and stops collection.

Use ↑↓ to select, ←→ to change, Enter or Space to toggle, and Esc to close. In fullscreen mode you can also click or drag the slider.

Settings are saved in `system-monitor.json` in Pi's agent directory (`~/.pi/agent` by default).

## Requirements and limits

- CPU temperature uses Linux `hwmon` sensors (`coretemp`, `k10temp`, `k8temp`, `zenpower`) or a CPU thermal zone in `/sys/class/thermal`.
- GPU usage, temperature and VRAM require an NVIDIA GPU with `nvidia-smi` on `PATH`. Only GPU 0 is shown.
- Unavailable readings show `--` or `--°C`.
- Tested on NixOS with Pi 1.10.0. Other systems are untested.

## Uninstall

```bash
pi remove git:github.com/Raenbeo/pi-system-monitor
```

## License

MIT
