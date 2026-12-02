<!-- SPDX-License-Identifier: MIT -->
<!-- Copyright (c) 2026 The RadioFoundry Authors -->

# D-STAR, M17 and System Fusion transmit framing

The host suite exercises the transmit framing for direct voice. It builds a call header, voice units and an
end marker for each mode. The inputs are compressed voice bits. The handset still needs a mode engine to take
audio from PTT through a voice encoder, send the framed symbols via the [air interface](air-interface.md),
and release the transmitter after the last symbol.

| Mode | Input | Framing covered by host tests |
|---|---|---|
| D-STAR DV simplex | A 9-byte [MBE2400](mbe-2400.md) frame per 20 ms | Callsign header with FCS, rate-1/2 code and 24-row interleave. Voice with idle or supplied slow data, sync every 21 frames and a 48-bit end marker |
| M17 2.x clear voice | Two 8-byte Codec 2 3200 frames per 40 ms | Preamble, source and destination with CAN, link setup CRC, punctured convolutional FEC, rolling link information, end flag and marker |
| System Fusion DN simplex | Five 49-bit voice blocks per 100 ms | Header, terminator, FICH, rolling callsigns, data and voice whitening, and V/D type 2 voice protection |

The transmit buffers use the bit order in `core/air/air_syms.h`. M17 and YSF already use its dibit mapping.
For D-STAR, a set bit maps to the positive outer symbol and a clear bit to the negative outer symbol.
The initial D-STAR buffer has 739 valid bits. Its final five padding bits must be skipped when joining it to
the first voice unit.

The RF provider must be checked per mode. The existing HR_C7000 path sends its own RRC pulse with roll-off 0.2.
This matches the specified YSF pulse shape, which uses 2700 Hz outer deviation. M17 specifies RRC with
roll-off 0.5 and outer deviation 2400 Hz.
D-STAR interoperable GMSK needs Gaussian shaping and nominal outer deviation 1200 Hz. Measure the actual
waveform and verify that a reference receiver recovers callsign, continuous speech and the end of the call.
Check the codec bit order for YSF and the worst-case microphone-to-frame time and memory use for all three on
the target.

## M17 encoder bench

An isolated host test with the MIT-licensed c2fx encoder at `7306c916` passed two voice runs of 540 and
539 input blocks. An independent frame reader checked link setup, all six link information chunks,
sequence and end flags, and recovered the exact 4320 voice bytes for each run. The encoder looks ahead
by one 20 ms audio block, so the call engine must flush the last audio block and pad an odd block count.
The CK803S DSP archive builds at this revision. The host test does not measure target timing, scheduling
or RF. C-SKY DSP use needs a single codec owner because the RTOS does not save the multiplier state.
[c2fx integration guide](https://github.com/pskillen/c2fx/blob/7306c916dfa8026eb4f710471ba33f26d44130b8/docs/integration.md).

## Sources

- [JARL D-STAR Standard v7.0](https://www.jarl.org/English/7_dstar/STD7_0_E.pdf), section 4.1 and
  appendices 1 and 2. [UP4DAR technical specification](https://dstar.at/cms/userfiles/downloads/up4dar/up4dar_spec_20120620.pdf),
  section 4.2, documents the idle slow-data slot.
- [M17 Air Interface Specification](https://spec.m17project.org/), physical and data link layers and
  appendices A to F. The voice TYPE uses the 2.x field layout.
- [Yaesu Amateur Radio Digital Specs v1.01](https://hb9uf.github.io/gr-ysf/Yaesu_Amateur_Radio_Digital_Specs_1V01.pdf),
  sections 3.2, 4.2 and 4.5.
