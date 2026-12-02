// SPDX-License-Identifier: MIT
// Copyright (c) 2026 The RadioFoundry Authors
// Look up a code point in the generated CJK face. The build with both sizes decodes one glyph at a time.
#include <stddef.h>
#include "cjk_font.h"

#if CONFIG_CJK_MENU_FONT
static unsigned read_bit(const uint8_t *data, unsigned *bit)
{
	unsigned at = (*bit)++;
	return (data[at / 8] >> (7 - at % 8)) & 1u;
}

// Leaves 0..255 are bytes, 256 introduces an eight-bit literal, and 257 repeats the byte above.
static void unpack_glyph(uint8_t *out, const uint8_t *data, const uint16_t tree[][2], const uint16_t *roots,
	unsigned stride, unsigned rows)
{
	unsigned bit = 0;
	for (unsigned row = 0; row < rows; row++) {
		for (unsigned col = 0; col < stride; col++) {
			unsigned value = roots[col];
			while (value >= 258)
				value = tree[value - 258][read_bit(data, &bit)];
			if (value == 256) {
				unsigned shift = bit % 8;
				value = (unsigned)data[bit / 8] << shift;
				if (shift)
					value |= data[bit / 8 + 1] >> (8 - shift);
				bit += 8;
			} else if (value == 257)
				value = *(out - stride);
			*out++ = (uint8_t)value;
		}
	}
}

static const uint8_t *glyph_bits(uint16_t index, int *bpp, bool menu, uint8_t *scratch)
{
	extern const uint8_t cjk_packed_bits[], cjk_menu_bits[];
	extern const uint16_t cjk_packed_offsets[], cjk_menu_offsets[];
	extern const uint16_t cjk_packed_tree[][2], cjk_menu_tree[][2];
	extern const uint16_t cjk_packed_roots[], cjk_menu_roots[];
	*bpp = 2;
	if (menu)
		unpack_glyph(scratch, cjk_menu_bits + cjk_menu_offsets[index], cjk_menu_tree, cjk_menu_roots,
			     (CJK_MENU_FONT_SIZE * 2 + 7) / 8, CJK_MENU_FONT_SIZE);
	else
		unpack_glyph(scratch, cjk_packed_bits + cjk_packed_offsets[index], cjk_packed_tree, cjk_packed_roots,
			     (CJK_FONT_W * 2 + 7) / 8, CJK_FONT_H);
	return scratch;
}
#elif CONFIG_CJK_GLYPHS
static const uint8_t *glyph_bits(uint16_t index, int *bpp, bool menu, uint8_t *scratch)
{
	(void)menu;
	(void)scratch;
	extern const uint8_t cjk_font_bits[];
	extern const uint8_t cjk_font_bpp;
	*bpp = cjk_font_bpp;
	return cjk_font_bits + (size_t)index * (CJK_FONT_H * CJK_FONT_W / 8) * cjk_font_bpp;
}
#endif

const uint8_t *cjk_font_glyph(uint32_t cp, int *bpp, bool menu, uint8_t *scratch)
{
#if CONFIG_CJK_GLYPHS
	// core/ui/cjk_font_data.c, built by tools/cjkfont.py
	extern const uint16_t cjk_font_cp[];
	extern const uint16_t cjk_font_count;
	if (cp > 0xFFFF)
		return NULL;			// the table holds the BMP only: every CJK block is below it
	uint16_t lo = 0, hi = cjk_font_count;
	while (lo < hi) {
		uint16_t mid = (uint16_t)((lo + hi) / 2u);
		uint16_t at = cjk_font_cp[mid];
		if (at == (uint16_t)cp)
			return glyph_bits(mid, bpp, menu, scratch);
		if (at < (uint16_t)cp)
			lo = (uint16_t)(mid + 1u);
		else
			hi = mid;
	}
#else
	(void)cp;
	(void)bpp;
	(void)menu;
	(void)scratch;
#endif
	return NULL;			// no table built (CONFIG_CJK_GLYPHS off): the text layer draws a box
}

#if CONFIG_LANG_ZH
const uint8_t *cjk_strip_glyph(uint32_t cp)
{
#if CONFIG_CJK_GLYPHS
	// Replacement glyph tables produced before the status face still provide the main face.
	extern const uint16_t cjk_strip_cp[] __attribute__((weak));
	extern const uint8_t cjk_strip_bits[] __attribute__((weak));
	const uint16_t *codes = cjk_strip_cp;
	const uint8_t *bits = cjk_strip_bits;
	if (codes == NULL || bits == NULL)
		return NULL;
	for (unsigned i = 0; codes[i] != 0; i++) {
		if (codes[i] == cp)
			return bits + i * CJK_STRIP_SIZE * ((CJK_STRIP_SIZE + 7) / 8);
	}
#else
	(void)cp;
#endif
	return NULL;
}
#endif
