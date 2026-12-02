// SPDX-License-Identifier: MIT
// Copyright (c) 2026 The RadioFoundry Authors
// The CJK face (CONFIG_LANG_ZH): a 16x16 glyph for every character core/ui/lang/zh.po uses, which
// tools/cjkfont.py rasterizes from an outline font into cjk_font_data.c. The Latin fonts have no glyph for Chinese, so
// text is UTF-8 and the text layer (gfx.c) looks each character up here. The cell is 16 pixels square, the height of
// the 8x16 font, so a line with Chinese keeps that height (docs/spec/ui.md 2.5).
#ifndef UI_CJK_FONT_H
#define UI_CJK_FONT_H

#include <stdint.h>
#include <stdbool.h>
#include "config.h"

#define CJK_FONT_W		16
#define CJK_FONT_H		16
#define CJK_MENU_FONT_SIZE	18
#define CJK_MENU_FONT_BYTES	(CJK_MENU_FONT_SIZE * ((CJK_MENU_FONT_SIZE * 2 + 7) / 8))
#define CJK_STRIP_SIZE		13

// Rows of one- or two-bit pixels, most significant pixel first. Sets bpp on success, NULL for an unknown character.
// Builds with the menu face decode either size into the caller's CJK_MENU_FONT_BYTES scratch buffer.
const uint8_t *cjk_font_glyph(uint32_t cp, int *bpp, bool menu, uint8_t *scratch);
#if CONFIG_LANG_ZH
// Native status-strip glyph, one bit per pixel, or NULL when only the general face has the character.
const uint8_t *cjk_strip_glyph(uint32_t cp);
#endif

#endif
