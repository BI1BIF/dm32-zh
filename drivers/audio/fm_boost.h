// SPDX-License-Identifier: MIT
// Copyright (c) 2026 The RadioFoundry Authors
#ifndef AUDIO_FM_BOOST_H
#define AUDIO_FM_BOOST_H

#include <stdint.h>

typedef struct { int32_t dc, low; } fm_boost_t;

// 8 kHz. Remove DC and blend low-passed speech with the original at 1.5 and 0.375 gain.
// Q8 state keeps the filter moving on quiet speech. Saturate only the final output.
static inline int16_t fm_boost_sample(fm_boost_t *f, int16_t sample)
{
	int32_t x = (int32_t)sample * 256;
	f->dc += (x - f->dc) / 16;
	x -= f->dc;
	f->low += 3 * (x - f->low) / 8;
	int32_t y = (3 * x + 12 * f->low) / 2048;
	if (y > INT16_MAX)
		return INT16_MAX;
	if (y < INT16_MIN)
		return INT16_MIN;
	return (int16_t)y;
}

#endif
