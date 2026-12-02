// SPDX-License-Identifier: MIT
// Copyright (c) 2026 The RadioFoundry Authors
// D-STAR DV simplex framing from JARL STD7.0, section 4.1 and appendices 1 and 2.
#include <stddef.h>
#include <string.h>
#include "air/air_syms.h"
#include "dstar_tx.h"
#include "fec/crc16_x25.h"

enum { BIT_SYNC_BITS = 64, FRAME_SYNC_BITS = 15, HEADER_OFFSET = BIT_SYNC_BITS + FRAME_SYNC_BITS,
	DEST_OFFSET = 3 + 2 * DSTAR_CALL_BYTES, SOURCE_OFFSET = DEST_OFFSET + DSTAR_CALL_BYTES,
	SUFFIX_OFFSET = SOURCE_OFFSET + DSTAR_CALL_BYTES, FCS_OFFSET = SUFFIX_OFFSET + DSTAR_SUFFIX_BYTES,
	HEADER_BYTES = FCS_OFFSET + 2, INTERLEAVE_ROWS = 24 };

const uint8_t dstar_dv_end[DSTAR_DV_END_BYTES] = { 0xAA, 0xAA, 0xAA, 0xAA, 0x13, 0x5E };

// Transpose the 24-row interleaver. Adjacent coded bits are in the same row;
// the last column has only 12 entries (660 bits total).
static void header_put(uint8_t *out, uint16_t *index, uint16_t *row, uint8_t bit)
{
	air_bit_put(out, HEADER_OFFSET + *index, bit);
	*index += INTERLEAVE_ROWS;
	if (*index >= DSTAR_DV_START_BITS - HEADER_OFFSET) {
		*index = ++*row;
	}
}

static uint8_t scramble_step(uint8_t *state)
{
	uint8_t feedback = (uint8_t)((*state ^ (*state >> 3)) & 1u);
	*state = (uint8_t)((*state >> 1) | (feedback << 6));
	return feedback;
}

void dstar_dv_start(const char source[DSTAR_CALL_BYTES], const char dest[DSTAR_CALL_BYTES],
	const char suffix[DSTAR_SUFFIX_BYTES], uint8_t out[DSTAR_DV_START_BYTES])
{
	uint8_t header[HEADER_BYTES] = { 0 };	// flags: normal DV simplex
	memcpy(header + 3, "DIRECT  DIRECT  ", 2 * DSTAR_CALL_BYTES);
	memcpy(header + DEST_OFFSET, dest, DSTAR_CALL_BYTES);
	memcpy(header + SOURCE_OFFSET, source, DSTAR_CALL_BYTES);
	memcpy(header + SUFFIX_OFFSET, suffix, DSTAR_SUFFIX_BYTES);
	uint16_t fcs = crc16_x25(header, FCS_OFFSET);
	header[FCS_OFFSET] = (uint8_t)fcs;
	header[FCS_OFFSET + 1] = (uint8_t)(fcs >> 8);

	memset(out, 0, DSTAR_DV_START_BYTES);
	memset(out, 0xAA, BIT_SYNC_BITS / 8);
	for (uint16_t i = 0; i < FRAME_SYNC_BITS; i++) {
		air_bit_put(out, BIT_SYNC_BITS + i, (uint8_t)((0x7650u >> (FRAME_SYNC_BITS - 1 - i)) & 1u));
	}

	uint8_t memory = 0;
	uint16_t pos = 0, row = 0;
	for (uint16_t i = 0; i < HEADER_BYTES * 8 + 2; i++) {
		uint8_t bit = i < HEADER_BYTES * 8 ? (uint8_t)((header[i / 8] >> (i % 8)) & 1u) : 0;
		uint8_t even = (uint8_t)(bit ^ (memory >> 1));
		header_put(out, &pos, &row, (uint8_t)(even ^ (memory & 1u)));
		header_put(out, &pos, &row, even);
		memory = (uint8_t)(((memory << 1) | bit) & 3u);
	}

	uint8_t scrambler = 0x7F;
	for (uint16_t i = HEADER_OFFSET; i < DSTAR_DV_START_BITS; i++) {
		air_bit_put(out, i, (uint8_t)(air_bit_get(out, i) ^ scramble_step(&scrambler)));
	}
}

static uint8_t reverse_bits(uint8_t b)
{
	b = (uint8_t)((b >> 4) | (b << 4));
	b = (uint8_t)(((b & 0xCCu) >> 2) | ((b & 0x33u) << 2));
	return (uint8_t)(((b & 0xAAu) >> 1) | ((b & 0x55u) << 1));
}

void dstar_dv_frame(uint32_t index, const uint8_t voice[DSTAR_DV_VOICE_BYTES],
	const uint8_t slow[DSTAR_DV_SLOW_BYTES], uint8_t out[DSTAR_DV_FRAME_BYTES])
{
	for (size_t i = 0; i < DSTAR_DV_VOICE_BYTES; i++) {
		out[i] = reverse_bits(voice[i]);
	}
	if (index % DSTAR_DV_SYNC_FRAMES == 0) {
		memcpy(out + DSTAR_DV_VOICE_BYTES, "\xAA\xB4\x68", DSTAR_DV_SLOW_BYTES);
		return;
	}
	uint8_t scrambler = 0x7F;
	for (size_t i = 0; i < DSTAR_DV_SLOW_BYTES; i++) {
		uint8_t b = reverse_bits(slow != NULL ? slow[i] : 0x66u);
		for (uint8_t bit = 8; bit > 0; bit--) {
			b ^= (uint8_t)(scramble_step(&scrambler) << (bit - 1));
		}
		out[DSTAR_DV_VOICE_BYTES + i] = b;
	}
}
