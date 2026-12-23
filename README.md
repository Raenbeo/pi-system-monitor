# pi-system-monitor

A [Pi](https://pi.dev) extension that shows CPU, RAM, GPU and VRAM usage below the editor or in the footer.

```text
CPU   5%  RAM  38% 11.5/30.5 GiB  │  GPU   7%  VRAM  46%  5.5/12.0 GiB
```

Values turn to the theme's warning color at 75% and its error color at 90%. On narrow terminals the line is shortened to percentages.

## Install

```bash
pi install git:github.com/Raenbeo/pi-system-monitor
```

If Pi is already running, enter `/reload`.

## Settings

Enter `/monitor` to open the settings panel. Changes apply immediately.

```text
  System monitor
  Show           ● On  ○ Off
  Position       ● Below editor  ○ Footer
› Refresh every  ━━━━━●──────────  1000ms
  Language       ● English  ○ 한국어
```

| Setting | Values |
|---|---|
| Show | Turning it off also stops collecting data |
| Position | `Below editor` (default) uses its own centered line. `Footer` uses the footer's extension status area |
| Refresh every | 500 to 2000 ms in steps of 100 ms (default 1000 ms) |
| Language | English (default) or Korean, for the settings panel and messages |

Use ↑↓ to select, ←→ to change and Esc to close. In fullscreen mode you can also click, or drag the slider.

Settings are saved in `system-monitor.json` in Pi's agent directory (`~/.pi/agent` by default).

## Requirements and limits

- GPU and VRAM need an NVIDIA GPU with `nvidia-smi` on `PATH`. Otherwise they show `--`.
- Only GPU 0 is shown.
- Tested on NixOS with Pi 1.10.0. Other systems are untested.

## Uninstall

```bash
pi remove git:github.com/Raenbeo/pi-system-monitor
```

## License

MIT
