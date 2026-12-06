<!-- SPDX-License-Identifier: MIT -->
<!-- Copyright (c) 2026 The c2fx Authors -->

# Notice

c2fx is MIT-licensed. See [LICENSE](LICENSE).

The quantizer table values in `src/tables/c2_3200_tab.c` come from Codec 2 (<https://github.com/drowe67/codec2>, LGPL-2.1). They are interoperability data: the numbers a Codec 2 3200 bitstream uses, carried as data rather than as code from that project.

An MIT grant for those values has been requested from the Codec 2 authors. The request is open at
<https://github.com/drowe67/codec2/issues/81>; until it is answered, their status is as stated above.

The following files are adapted from RadioFoundry and carry its MIT notice.

- `src/dsp/c2fx_exp2_tab.c`
- `src/dsp/c2fx_fft.c`
- `src/dsp/c2fx_fxp.h`
- `src/dsp/c2fx_math.c`
- `src/dsp/c2fx_tables.c`
- `src/c2fx_phase.c`: the background-level estimate only (`c2fx_bg_step`), from a RadioFoundry prototype patch. With it
  come the estimate's place in the tail padding of the decoder state and the floor handed to synthesis
  (`include/c2fx_types.h`, `src/c2fx_decode.c`, `src/c2fx_synth.c`, `src/c2fx_lost.c`). The rule and its constants are
  this project's own measurements (specification section 7.1).

The synthesized test phrases `test_transmission` and `ten_second_countdown`
come from RadioFoundry. See the attribution in [REUSE.toml](REUSE.toml).
