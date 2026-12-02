// SPDX-License-Identifier: MIT
// Copyright (c) 2026 The RadioFoundry Authors
#ifndef UI_BACKLIGHT_FADE_H
#define UI_BACKLIGHT_FADE_H

#include <stdbool.h>
#include <stdint.h>

#define UI_BACKLIGHT_FADE_MS 200u
#define UI_BACKLIGHT_TICK_MS 20u
#define UI_KEYLIGHT_DELAY_MS 300u
#define UI_LCD_FADE_UP_MS 320u
#define UI_LCD_FADE_DOWN_MS 420u

typedef struct {
	uint32_t start_ms;
	uint8_t from, target;
} ui_backlight_fade_t;

static inline bool ui_backlight_fading(const ui_backlight_fade_t *fade, uint32_t now)
{
	return fade->from != fade->target && now - fade->start_ms < UI_BACKLIGHT_FADE_MS;
}

static inline uint8_t ui_backlight_step(ui_backlight_fade_t *fade, uint32_t now, uint8_t target, uint8_t written)
{
	if (fade->target != target)
		*fade = (ui_backlight_fade_t){ .start_ms = now, .from = written, .target = target };
	if (!ui_backlight_fading(fade, now)) {
		fade->from = fade->target;
		return fade->target;
	}
	uint32_t elapsed = now - fade->start_ms;
	return (uint8_t)((fade->from * (UI_BACKLIGHT_FADE_MS - elapsed) + fade->target * elapsed +
			  UI_BACKLIGHT_FADE_MS / 2u) / UI_BACKLIGHT_FADE_MS);
}

// The board tick can interpolate in native PWM counts, including the extra half-percent steps at the dark end.
static inline uint8_t ui_backlight_eased_step(ui_backlight_fade_t *fade, uint32_t now, uint8_t target, uint8_t written)
{
	if (fade->target != target)
		*fade = (ui_backlight_fade_t){ .start_ms = now, .from = written, .target = target };
	uint32_t duration = fade->target > fade->from ? UI_LCD_FADE_UP_MS : UI_LCD_FADE_DOWN_MS;
	uint32_t elapsed = now - fade->start_ms;
	if (elapsed >= duration)
		return target;
	uint32_t t = (elapsed << 8) / duration;
	uint32_t mix = (t * t * (768u - 2u * t) + 32768u) >> 16;
	return (uint8_t)((fade->from * (256u - mix) + target * mix + 128u) >> 8);
}

static inline uint8_t ui_keylight_target(uint8_t level, uint8_t previous, uint8_t lcd, uint8_t lcd_normal,
					uint32_t settled_ms)
{
	uint8_t goal = lcd == 0 ? 0 : lcd < lcd_normal ? level / 2u : level;
	return goal >= previous || lcd >= lcd_normal || settled_ms >= UI_KEYLIGHT_DELAY_MS ? goal : previous;
}

#endif
