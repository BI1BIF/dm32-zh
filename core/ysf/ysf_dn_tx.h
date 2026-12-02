// SPDX-License-Identifier: MIT
// Copyright (c) 2026 The RadioFoundry Authors
#ifndef RFOUNDRY_YSF_DN_TX_H
#define RFOUNDRY_YSF_DN_TX_H

#include <stdbool.h>
#include <stdint.h>

#define YSF_CALL_BYTES		10
#define YSF_TX_BYTES		120	// 480 symbols in 100 ms
#define YSF_DN_VOICE_BITS	49
#define YSF_DN_VOICE_BLOCKS	5

// Direct V/D type 2 with six rolling metadata frames and no text. Source and destination are
// space-padded ASCII fields without terminators. Output uses the packed dibits of hal_air.h.
void ysf_dn_boundary(bool end, const char source[YSF_CALL_BYTES], const char dest[YSF_CALL_BYTES],
	uint8_t out[YSF_TX_BYTES]);
// index starts at zero. Voice blocks contain one unprotected vocoder bit per byte, in parameter order.
void ysf_dn_voice(uint32_t index, const char source[YSF_CALL_BYTES], const char dest[YSF_CALL_BYTES],
	const uint8_t voice[YSF_DN_VOICE_BLOCKS][YSF_DN_VOICE_BITS], uint8_t out[YSF_TX_BYTES]);

#endif
