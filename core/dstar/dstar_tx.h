// SPDX-License-Identifier: MIT
// Copyright (c) 2026 The RadioFoundry Authors
#ifndef RFOUNDRY_DSTAR_TX_H
#define RFOUNDRY_DSTAR_TX_H

#include <stdint.h>

#define DSTAR_CALL_BYTES	8
#define DSTAR_SUFFIX_BYTES	4
#define DSTAR_DV_VOICE_BYTES	9
#define DSTAR_DV_SLOW_BYTES	3
#define DSTAR_DV_SYNC_FRAMES	21
#define DSTAR_DV_START_BITS	(64 + 15 + 660)
#define DSTAR_DV_START_BYTES	((DSTAR_DV_START_BITS + 7) / 8)
#define DSTAR_DV_FRAME_BYTES	(DSTAR_DV_VOICE_BYTES + DSTAR_DV_SLOW_BYTES)
#define DSTAR_DV_END_BYTES	6

// Output is packed in air order, first bit in the MSB. Append exactly DSTAR_DV_START_BITS, with no byte padding.
// Callsigns and suffix are space-padded, with no terminator. Use "CQCQCQ  " as the destination for a CQ call.
void dstar_dv_start(const char source[DSTAR_CALL_BYTES], const char dest[DSTAR_CALL_BYTES],
	const char suffix[DSTAR_SUFFIX_BYTES], uint8_t out[DSTAR_DV_START_BYTES]);
// Voice is in MBE2400 frame order (LSB first). Slow data can be NULL for an idle slot. Frame index starts at zero.
void dstar_dv_frame(uint32_t index, const uint8_t voice[DSTAR_DV_VOICE_BYTES],
	const uint8_t slow[DSTAR_DV_SLOW_BYTES], uint8_t out[DSTAR_DV_FRAME_BYTES]);
extern const uint8_t dstar_dv_end[DSTAR_DV_END_BYTES];

#endif
