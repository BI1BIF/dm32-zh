// SPDX-License-Identifier: MIT
// Copyright (c) 2026 The RadioFoundry Authors
#include <assert.h>
#include <stdio.h>
#include <string.h>
#include "dstar/dstar_tx.h"
#include "mbe/mbe2400.h"

static void test_call_start(void)
{
	// From the JARL appendix's interleave matrix, serial scrambler and the
	// X.25 FCS (0xCE7E for this header). The five low bits at the end are padding.
	static const uint8_t expected[] = {
		0xaa, 0xaa, 0xaa, 0xaa, 0xaa, 0xaa, 0xaa, 0xaa, 0xec, 0xa0, 0x7f, 0x65,
		0x96, 0x46, 0xec, 0x7f, 0x43, 0xfc, 0xdd, 0xf9, 0x14, 0x8b, 0x9a, 0x66,
		0x21, 0x84, 0xaa, 0xc3, 0x53, 0x58, 0x86, 0xac, 0x88, 0xa5, 0x50, 0x32,
		0x96, 0xa8, 0x4b, 0x4c, 0x81, 0x56, 0x7d, 0x96, 0x46, 0x19, 0x66, 0x6c,
		0x66, 0x31, 0xb4, 0x0f, 0xde, 0xe5, 0x22, 0xc7, 0xc4, 0x10, 0xb1, 0x0e,
		0x1e, 0x36, 0x49, 0x49, 0x0a, 0x14, 0xf0, 0x30, 0x09, 0x21, 0xd3, 0xed,
		0x81, 0x96, 0x6a, 0x55, 0x77, 0x20, 0xdf, 0xd7, 0x8b, 0x16, 0x7c, 0xa1,
		0xc3, 0xbf, 0x15, 0xf5, 0xe9, 0xfa, 0x6a, 0xf2, 0x00,
	};
	uint8_t out[DSTAR_DV_START_BYTES];
	dstar_dv_start("Q0TST   ", "CQCQCQ  ", "TEST", out);
	assert(DSTAR_DV_START_BITS == 739);
	assert(sizeof(out) == sizeof(expected));
	assert(memcmp(out, expected, sizeof(expected)) == 0);
}

static void test_voice_and_slow_data(void)
{
	// The existing MBE2400 silence frame as on-air bits, MSB first.
	static const uint8_t voice[] = { 0x79, 0xb1, 0x4c, 0x11, 0x64, 0x58, 0xfc, 0x86, 0x17 };
	static const uint8_t sync[] = { 0xaa, 0xb4, 0x68 };
	static const uint8_t idle[] = { 0x68, 0x94, 0xaf };
	static const uint8_t slow[] = { 0xc2, 0x19, 0x19 };
	static const uint8_t slow_on_air[] = { 0x4d, 0x6a, 0x51 };
	uint8_t out[DSTAR_DV_FRAME_BYTES];
	for (uint32_t i = 0; i <= 42; i++) {
		dstar_dv_frame(i, mbe2400_silence, NULL, out);
		assert(memcmp(out, voice, sizeof(voice)) == 0);
		const uint8_t *expected = i == 0 || i == 21 || i == 42 ? sync : idle;
		assert(memcmp(out + sizeof(voice), expected, sizeof(sync)) == 0);
	}
	dstar_dv_frame(1, mbe2400_silence, slow, out);
	assert(memcmp(out + sizeof(voice), slow_on_air, sizeof(slow_on_air)) == 0);
	dstar_dv_frame(21, mbe2400_silence, slow, out);
	assert(memcmp(out + sizeof(voice), sync, sizeof(sync)) == 0);
}

int main(void)
{
	test_call_start();
	test_voice_and_slow_data();
	assert(memcmp(dstar_dv_end, "\xaa\xaa\xaa\xaa\x13\x5e", DSTAR_DV_END_BYTES) == 0);
	puts("dstarTxTest: PASS");
	return 0;
}
