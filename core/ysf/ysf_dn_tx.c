// SPDX-License-Identifier: MIT
// Copyright (c) 2026 The RadioFoundry Authors
// Yaesu Amateur Radio Digital Specs v1.01, V/D type 2 framing and coding (sections 4.2 and 4.5).
#include <string.h>
#include "air/air_syms.h"
#include "fec/conv.h"
#include "fec/golay.h"
#include "ysf_dn_tx.h"

enum { SYNC_BYTES = 5, FICH_BYTES = 25, PREFIX_BYTES = SYNC_BYTES + FICH_BYTES,
	FULL_DATA_BYTES = 20, DN_DATA_BYTES = 10, VOICE_BYTES = 13, FRAME_TOTAL = 5,
	FULL_SLICE_BYTES = 9, DN_SLICE_BYTES = 5, BODY_BLOCK_BYTES = 2 * FULL_SLICE_BYTES };

static void whiten(uint8_t *p, uint16_t bits)
{
	uint16_t state = 0x1C9;
	for (uint16_t i = 0; i < bits; i++) {
		uint8_t bit = (uint8_t)(state & 1u);
		air_bit_put(p, i, (uint8_t)(air_bit_get(p, i) ^ bit));
		state = (uint16_t)((state >> 1) | (((state >> 4) ^ bit) & 1u) << 8);
	}
}

// CRC-16, MSB first, polynomial 0x1021, initially zero and complemented at the end.
static void add_crc(uint8_t *p, size_t bytes)
{
	uint16_t crc = 0;
	for (size_t i = 0; i < bytes; i++) {
		crc ^= (uint16_t)p[i] << 8;
		for (unsigned bit = 0; bit < 8; bit++) {
			crc = (uint16_t)((crc << 1) ^ ((crc & 0x8000u) ? 0x1021u : 0u));
		}
	}
	crc = (uint16_t)~crc;
	p[bytes] = (uint8_t)(crc >> 8);
	p[bytes + 1] = (uint8_t)crc;
}

static void encode_dibits(const uint8_t *data, uint16_t depth, uint16_t width, uint8_t *out)
{
	static const fec_conv_code_t code = { 0x19, 0x17 };
	uint8_t coded[FULL_SLICE_BYTES * YSF_DN_VOICE_BLOCKS];
	uint16_t dibits = (uint16_t)(depth * width);
	fec_conv_encode(&code, data, dibits, coded);
	memset(out, 0, dibits / 4);
	for (uint16_t i = 0; i < dibits; i++) {
		uint16_t dest = (uint16_t)((i % width) * depth + i / width);
		air_sym_put(out, dest, air_sym_get(coded, i));
	}
}

static void encode_prefix(uint8_t kind, uint8_t index, uint8_t out[YSF_TX_BYTES])
{
	static const uint8_t sync[SYNC_BYTES] = { 0xD4, 0x71, 0xC9, 0x63, 0x4D };
	uint8_t fich[6] = {
		(uint8_t)((kind << 6) | 0x20u),			// FI, CS=2, group/CQ, first block
		(uint8_t)((index << 3) | FRAME_TOTAL),		// FN and FT, no additional user data
		0x02,						// direct, local, V/D type 2
		0x80,						// code squelch disabled
	};
	uint8_t coded[13] = { 0 };	// 96 Golay bits plus four convolutional flush bits
	add_crc(fich, 4);
	fec_golay24_encode_packed(fich, sizeof(fich) / 3, coded);
	memcpy(out, sync, SYNC_BYTES);
	encode_dibits(coded, 20, 5, out + SYNC_BYTES);
}

static void encode_data(const uint8_t *data, uint16_t bytes, uint16_t width, uint8_t *out)
{
	uint8_t input[FULL_DATA_BYTES + 3] = { 0 };
	memcpy(input, data, bytes);
	whiten(input, (uint16_t)(bytes * 8));
	add_crc(input, bytes);
	encode_dibits(input, 20, width, out);
}

static void encode_voice(const uint8_t voice[YSF_DN_VOICE_BITS], uint8_t out[VOICE_BYTES])
{
	uint8_t input[VOICE_BYTES] = { 0 };
	uint16_t pos = 0;
	for (unsigned i = 0; i < YSF_DN_VOICE_BITS; i++) {
		unsigned count = i < 27 ? 3 : 1;
		while (count--) {
			air_bit_put(input, pos++, voice[i]);
		}
	}
	whiten(input, VOICE_BYTES * 8);
	memset(out, 0, VOICE_BYTES);
	for (uint16_t i = 0; i < VOICE_BYTES * 8; i++) {
		air_bit_put(out, (uint16_t)((i % 26u) * 4u + i / 26u), air_bit_get(input, i));
	}
}

void ysf_dn_boundary(bool end, const char source[YSF_CALL_BYTES], const char dest[YSF_CALL_BYTES],
	uint8_t out[YSF_TX_BYTES])
{
	uint8_t data[FULL_DATA_BYTES];
	uint8_t csd1[FULL_SLICE_BYTES * YSF_DN_VOICE_BLOCKS], csd2[sizeof(csd1)];
	memcpy(data, dest, YSF_CALL_BYTES);
	memcpy(data + YSF_CALL_BYTES, source, YSF_CALL_BYTES);
	encode_data(data, FULL_DATA_BYTES, FULL_SLICE_BYTES, csd1);
	memset(data, ' ', sizeof(data));	// no uplink or downlink callsign on a direct channel
	encode_data(data, FULL_DATA_BYTES, FULL_SLICE_BYTES, csd2);
	encode_prefix(end ? 2 : 0, 0, out);
	for (size_t i = 0; i < YSF_DN_VOICE_BLOCKS; i++) {
		uint8_t *block = out + PREFIX_BYTES + i * BODY_BLOCK_BYTES;
		memcpy(block, csd1 + i * FULL_SLICE_BYTES, FULL_SLICE_BYTES);
		memcpy(block + FULL_SLICE_BYTES, csd2 + i * FULL_SLICE_BYTES, FULL_SLICE_BYTES);
	}
}

void ysf_dn_voice(uint32_t index, const char source[YSF_CALL_BYTES], const char dest[YSF_CALL_BYTES],
	const uint8_t voice[YSF_DN_VOICE_BLOCKS][YSF_DN_VOICE_BITS], uint8_t out[YSF_TX_BYTES])
{
	uint8_t frame_no = (uint8_t)(index % (FRAME_TOTAL + 1));
	const char *fields[] = { dest, source, "          ", "          ", "          ", "          " };
	uint8_t dch[DN_SLICE_BYTES * YSF_DN_VOICE_BLOCKS];
	encode_prefix(1, frame_no, out);
	encode_data((const uint8_t *)fields[frame_no], DN_DATA_BYTES, DN_SLICE_BYTES, dch);
	for (size_t i = 0; i < YSF_DN_VOICE_BLOCKS; i++) {
		uint8_t *block = out + PREFIX_BYTES + i * BODY_BLOCK_BYTES;
		memcpy(block, dch + i * DN_SLICE_BYTES, DN_SLICE_BYTES);
		encode_voice(voice[i], block + DN_SLICE_BYTES);
	}
}
