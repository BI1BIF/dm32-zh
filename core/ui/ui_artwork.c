// SPDX-License-Identifier: MIT
// Copyright (c) 2026 The RadioFoundry Authors
#include "ui_artwork.h"

#if CONFIG_UI_ARTWORK
#include "storage/storage.h"

enum { ART_W = 120, ART_H = 160, ART_BYTES = ART_W * ART_H / 4 };
typedef struct {
	uint32_t enabled, crc;
	uint8_t pixels[ART_BYTES];
} artwork_t;
extern const artwork_t ui_artwork_slots[2];

static color_t dim(color_t bg, color_t fg, unsigned amount)
{
	unsigned base = 16 - amount;
	return (color_t)(((((bg >> 11) * base + (fg >> 11) * amount) / 16) << 11) |
			 (((((bg >> 5) & 63u) * base + ((fg >> 5) & 63u) * amount) / 16) << 5) |
			 (((bg & 31u) * base + (fg & 31u) * amount) / 16));
}

bool ui_artwork_draw(bool boot, color_t bg, color_t fg)
{
	static int8_t valid[2];
	unsigned slot = boot ? 0 : 1;
	const artwork_t *art = &ui_artwork_slots[slot];
	if (!valid[slot])
		valid[slot] = (art->enabled == 1 && art->crc == storage_crc32(0, art->pixels, ART_BYTES)) ? 1 : -1;
	if (valid[slot] < 0)
		return false;
	color_t shades[4];
	for (unsigned i = 0; i < 4; i++)
		shades[i] = boot ? RGB565(i * 85u, i * 85u, i * 85u) : dim(bg, fg, i);
	return gfx_artwork_2x(art->pixels, ART_W, ART_H, shades);
}
#endif
