// SPDX-License-Identifier: MIT
// Copyright (c) 2026 The RadioFoundry Authors
// M17 Part I voice Stream Mode, chapters 1 to 3 and appendices A to F.
#include <string.h>
#include "air/air_syms.h"
#include "fec/conv.h"
#include "fec/golay.h"
#include "m17_tx.h"

enum { ADDR_BYTES = 6, LICH_CHUNKS = 6, LICH_DATA_BYTES = 5, LICH_CODE_BYTES = 12, PAYLOAD_BITS = 368 };

static bool callsign_address(const char *call, uint8_t out[ADDR_BYTES])
{
	static const char alphabet[] = " ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-/.";
	uint64_t value = 0, place = 1;
	for (size_t i = 0; call[i] != '\0'; i++) {
		const char *digit = strchr(alphabet, call[i]);
		if (digit == NULL || i == 9) {
			return false;
		}
		value += (uint64_t)(digit - alphabet) * place;
		place *= 40;
	}
	if (value == 0) {
		return false;
	}
	for (size_t i = ADDR_BYTES; i > 0; i--) {
		out[i - 1] = (uint8_t)value;
		value >>= 8;
	}
	return true;
}

static uint16_t lsf_crc(const uint8_t *data)
{
	uint16_t crc = 0xFFFF;
	for (size_t i = 0; i < M17_LSF_BYTES - 2; i++) {
		crc ^= (uint16_t)data[i] << 8;
		for (unsigned bit = 0; bit < 8; bit++) {
			crc = (uint16_t)((crc << 1) ^ ((crc & 0x8000u) ? 0x5935u : 0u));
		}
	}
	return crc;
}

bool m17_voice_lsf(const char *source, const char *dest, uint8_t can, uint8_t lsf[M17_LSF_BYTES])
{
	uint8_t data[M17_LSF_BYTES] = { 0 };
	if (source == NULL || can > 15 || !callsign_address(source, data + ADDR_BYTES)) {
		return false;
	}
	if (dest == NULL) {
		memset(data, 0xFF, ADDR_BYTES);
	} else if (!callsign_address(dest, data)) {
		return false;
	}

	uint16_t type = (uint16_t)((can << 7) | 0x0005u);	// 2.x: stream, voice only, clear
	data[12] = (uint8_t)(type >> 8);
	data[13] = (uint8_t)type;
	uint16_t crc = lsf_crc(data);
	data[28] = (uint8_t)(crc >> 8);
	data[29] = (uint8_t)crc;
	memcpy(lsf, data, sizeof(data));
	return true;
}

void m17_tx_preamble(uint8_t out[M17_TX_BYTES])
{
	memset(out, 0x77, M17_TX_BYTES);
}

void m17_tx_end(uint8_t out[M17_TX_BYTES])
{
	for (size_t i = 0; i < M17_TX_BYTES; i += 2) {
		out[i] = 0x55;
		out[i + 1] = 0x5D;
	}
}

static void protect(const uint8_t *input, uint16_t input_bits, uint8_t *out, size_t offset, bool link_setup)
{
	static const fec_conv_code_t code = { 0x19, 0x17 };
	uint8_t coded[(M17_LSF_BYTES * 8 + 4) * 2 / 8];
	fec_conv_encode(&code, input, input_bits, coded);
	for (uint16_t i = 0; i < input_bits * 2; i++) {
		// P1 drops positions 2,6,...,58 of each 61-bit group. P2 drops every twelfth bit.
		bool keep = link_setup ? (i % 61u) % 4u != 2u : i % 12u != 11u;
		if (keep) {
			air_bit_put(out, (uint16_t)offset++, air_bit_get(coded, i));
		}
	}
}

static void frame(uint16_t sync, const uint8_t *payload, uint8_t out[M17_TX_BYTES])
{
	static const uint8_t randomizer[] = {
		0xd6, 0xb5, 0xe2, 0x30, 0x82, 0xff, 0x84, 0x62, 0xba, 0x4e, 0x96, 0x90,
		0xd8, 0x98, 0xdd, 0x5d, 0x0c, 0xc8, 0x52, 0x43, 0x91, 0x1d, 0xf8, 0x6e,
		0x68, 0x2f, 0x35, 0xda, 0x14, 0xea, 0xcd, 0x76, 0x19, 0x8d, 0xd5, 0x80,
		0xd1, 0x33, 0x87, 0x13, 0x57, 0x18, 0x2d, 0x29, 0x78, 0xc3,
	};
	out[0] = (uint8_t)(sync >> 8);
	out[1] = (uint8_t)sync;
	memset(out + 2, 0, sizeof(randomizer));
	for (uint16_t i = 0; i < PAYLOAD_BITS; i++) {
		uint16_t j = (uint16_t)(((45u + 92u * i) * i) % PAYLOAD_BITS);
		air_bit_put(out + 2, j, (uint8_t)(air_bit_get(payload, i) ^ air_bit_get(randomizer, j)));
	}
}

void m17_tx_link_setup(const uint8_t lsf[M17_LSF_BYTES], uint8_t out[M17_TX_BYTES])
{
	uint8_t input[M17_LSF_BYTES + 1] = { 0 };	// includes four flush bits
	uint8_t payload[PAYLOAD_BITS / 8] = { 0 };
	memcpy(input, lsf, M17_LSF_BYTES);
	protect(input, M17_LSF_BYTES * 8 + 4, payload, 0, true);
	frame(0x55F7, payload, out);
}

void m17_tx_voice(const uint8_t lsf[M17_LSF_BYTES], uint32_t index, bool last,
	const uint8_t voice[M17_VOICE_BYTES], uint8_t out[M17_TX_BYTES])
{
	uint8_t payload[PAYLOAD_BITS / 8] = { 0 };
	uint8_t lich[6];
	uint8_t chunk = (uint8_t)(index % LICH_CHUNKS);
	memcpy(lich, lsf + chunk * LICH_DATA_BYTES, LICH_DATA_BYTES);
	lich[5] = (uint8_t)(chunk << 5);
	fec_golay24_encode_packed(lich, sizeof(lich) / 3, payload);

	uint8_t input[2 + M17_VOICE_BYTES + 1] = { 0 };
	uint16_t number = (uint16_t)((index & 0x7FFFu) | (last ? 0x8000u : 0u));
	input[0] = (uint8_t)(number >> 8);
	input[1] = (uint8_t)number;
	memcpy(input + 2, voice, M17_VOICE_BYTES);
	protect(input, (2 + M17_VOICE_BYTES) * 8 + 4, payload, LICH_CODE_BYTES * 8, false);
	frame(0xFF5D, payload, out);
}
