// SPDX-License-Identifier: MIT
// Copyright (c) 2026 The RadioFoundry Authors
#ifndef RFOUNDRY_M17_TX_H
#define RFOUNDRY_M17_TX_H

#include <stdbool.h>
#include <stdint.h>

#define M17_LSF_BYTES		30
#define M17_TX_BYTES		48	// 192 symbols in 40 ms
#define M17_VOICE_BYTES		16	// two 20 ms Codec 2 3200 blocks

// Build the 2.x clear voice link setup data, including its CRC. NULL destination means broadcast.
// Callsigns are up to nine uppercase base-40 characters; CAN is 0..15. False on invalid input.
bool m17_voice_lsf(const char *source, const char *dest, uint8_t can, uint8_t lsf[M17_LSF_BYTES]);

// All transmit blocks use the packed, MSB-first dibits of hal_air.h.
void m17_tx_preamble(uint8_t out[M17_TX_BYTES]);
void m17_tx_link_setup(const uint8_t lsf[M17_LSF_BYTES], uint8_t out[M17_TX_BYTES]);
// index starts at zero and runs for the entire call. last marks the final voice frame before the end marker.
void m17_tx_voice(const uint8_t lsf[M17_LSF_BYTES], uint32_t index, bool last,
	const uint8_t voice[M17_VOICE_BYTES], uint8_t out[M17_TX_BYTES]);
void m17_tx_end(uint8_t out[M17_TX_BYTES]);

#endif
