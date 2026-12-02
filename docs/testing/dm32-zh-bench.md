<!-- SPDX-License-Identifier: MIT -->
<!-- Copyright (c) 2026 The RadioFoundry Authors -->

# DM-32UV Chinese UI bench

The local `dm32-zh-ui` branch uses the regular (400) Noto Sans SC face at 16 × 16 and 18 × 18, with two bits per pixel.
Its baseline is RadioFoundry `62db1ba`. The firmware uses Chinese on a fresh settings store and reads a saved language
preference normally. The original font and author notices are included in the source tree.

## Run the bench

In a Linux shell, including Debian on WSL, install a C compiler, make, Python 3 and the zlib development headers.
From the repository root run:

```sh
bash tools/dm32_zh_bench.sh
```

The script builds the firmware's shared UI for the host and writes PNGs to `build/dm32-zh-bench/current/`. Each
recording uses the 240 × 320 panel geometry, 16-color palette and the DM-32UV's 10 px side and 5 px top and bottom
insets. Most exported PNGs show the 220 × 310 safe area at one pixel per panel pixel. The `panel-strip-*.png`
and `panel-dual-*.png` captures use `uiSim --panel` to show the whole 240 × 320 panel and its side insets.
The menu captures show 26 px list rows, 18 px Chinese and 10 × 20 Latin glyphs. Display shows nine entries before
scrolling. The dual-watch captures use a single receiver and show standby, A and B receive and transmit, mixed DMR/FM,
and a crowded status strip during receive. The capture scripts inject decoded events and show what the firmware
draws for DMR, Tier III, P25, NXDN and APRS.

The menu motion captures use exact simulator ticks (`tap:down`, `tick:16`). For neighboring rows they check that
the logical focus moves immediately and each animation frame sends at most six scan lines in two bands. A battery
sample and an idle dual-watch retune during the slide exercise deferred redrawing. The slide settles after 160 ms
of simulated time. The top-strip captures cover full, middle and low charge. Tests check the battery tint against
two strip colors and verify that the left-hand labels align with the tallest signal bar.
`radioCoreTest` exercises UTC from a valid NMEA sentence without a position fix and fallback to a simulated backup clock.
The simulator exercises the drawing and row selection. Key-to-light latency and frame timing need measurements on a radio.

The protocol tests exercise the decoders on host fixtures separately:

```sh
make -C tests/host -j4 dmrCallTest t3SiteTest p25Test nxdnTest aprsTest aprsRadioTest
cd tests/host
./dmrCallTest && ./t3SiteTest && ./p25Test && ./nxdnTest && ./aprsTest && ./aprsRadioTest
```

The brightness flow tests cover one-point steps, the 1% setting and persistence in the simulator. The radio feature
tests cover the fade to dim, fade to off and a wake that reverses a fade in progress. The LED behavior and the visible
brightness curve can be measured on a radio.

## Lighting on the DM-32UV

| Output | Board pin | Control |
|---|---|---|
| LCD backlight | PTA15 / PWM0 | One PWM level for the whole panel. Eased 420 ms dimming and 320 ms wake in 8 ms tick steps |
| Keypad backlight | Unconfirmed | The numeric keys remained lit with PTB8 driven low on a tested radio. The DM-32UV simulator hides the independent control. A separate simulated display with independent lighting checks preview, cancellation and persistence |
| Receive indicator | PTB0 | Green LED |
| Transmit indicator | PTB1 | Red LED |

See the [pin map](../spec/hardware-dm32.md#5-pin-map) for the confirmed connections.
