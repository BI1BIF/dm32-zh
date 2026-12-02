// SPDX-License-Identifier: MIT
// Copyright (c) 2026 The RadioFoundry Authors
// DM-32UV display: 240x320 ST7789-class TFT on the SoC's i8080 LCD controller, backlight on GPIO 0x0F / PWM0
// (docs/spec/hardware-dm32.md 3.6, 3.10, 7). Full resolution in 16 colors: the core's frame buffer holds a palette
// index per pixel, and each row goes out as RGB565 through the palette. With GFX_FB_SAFE_AREA (board.mk) the frame
// buffer holds only the safe area inside the bezel's insets (220 x 310, 33.3 KB instead of the panel's 37.5 KB;
// RGB565 would take 150 KB): its rows go to that window of the panel, and the insets are filled with the background
// color whenever it changes (hal_display_t fb_safe_area).
//
// The LCD data lines DB0-DB4 are also the keypad rows. Every LCD burst holds dm32_lcdbus_lock() and hands the bus
// pins to the controller itself, so the key scan may leave them as GPIOs when it unlocks.
#include "dm32.h"
#include "config.h"
#include "pins.h"
#include "platform.h"
#include "hal_time.h"
#include "display/st7789/st7789.h"
#include "ui/backlight_fade.h"

#define LCDC_CMD		REG32(LCDC_BASE + 0x00)	// write: command byte (RS low)
#define LCDC_DATA		REG32(LCDC_BASE + 0x04)	// write: data byte (RS high)
#define LCDC_CFG		REG32(LCDC_BASE + 0x10)
#define LCDC_EN			REG32(LCDC_BASE + 0x28)	// b0 enable, b1 ready
#define LCDC_CFG_VALUE		0x303u
#define LCDC_PINS_MASK		0xFFF80107u		// IO_DIPLEX2 &= this: CS, RS, WR, DB0-DB7 to the controller

#define PANEL_W			240u
#define PANEL_H			320u
#define SAFE_W			(PANEL_W - CONFIG_DISPLAY_INSET_LEFT - CONFIG_DISPLAY_INSET_RIGHT)
#define SAFE_H			(PANEL_H - CONFIG_DISPLAY_INSET_TOP - CONFIG_DISPLAY_INSET_BOTTOM)
#define LCD_BURST_ROWS		8u	// let the higher-priority key scanner take the shared bus between windows
#if GFX_FB_SAFE_AREA
// config.mk sizes the frame buffer from the same insets; this catches the two drifting apart
_Static_assert((SAFE_W + 1u) / 2u * SAFE_H <= GFX_FB_BYTES, "the safe area's frame buffer exceeds GFX_FB_BYTES");
#endif

static bool ready;

// The port needed a few cycles after each byte (3.10)
static inline void byte_gap(void)
{
	for (volatile uint32_t i = 0; i < 4; i++) {
	}
}

static void lcd_pins(void)
{
	uint32_t s = hrc_irq_save();
	IO_DIPLEX2 &= LCDC_PINS_MASK;
	hrc_irq_restore(s);
}

static void bus_begin(void)
{
	dm32_lcdbus_lock();
	lcd_pins();
}

static void bus_end(void)
{
	byte_gap();
	dm32_lcdbus_unlock();
}

static void bus_cmd(uint8_t c)
{
	LCDC_CMD = c;
	byte_gap();
}

static void bus_data(const uint8_t *d, uint32_t n)
{
	for (uint32_t i = 0; i < n; i++) {
		LCDC_DATA = d[i];
		byte_gap();
	}
}

static void bus_pixels(const uint16_t *px, uint32_t n)
{
	for (uint32_t i = 0; i < n; i++) {
		LCDC_DATA = px[i] >> 8;
		byte_gap();
		LCDC_DATA = px[i] & 0xFFu;
		byte_gap();
	}
}

static void bus_reset(bool level)
{
	hrc_pin_write(PIN_LCD_RESET, level);
}

static const st7789_bus_t bus = {
	.begin = bus_begin,
	.end = bus_end,
	.cmd = bus_cmd,
	.data = bus_data,
	.pixels = bus_pixels,
	.reset = bus_reset,
	.delay_ms = hal_delay_ms,
};

// Portrait, turned 180 degrees as the stock firmware sets it (MADCTL 0xC0); swap for 0x00 if the picture is upside down
static const st7789_t panel = {
	.bus = &bus,
	.width = PANEL_W,
	.height = PANEL_H,
	.madctl = 0xC0,
	.invert = true,
	.scale = 1,
};

static void lcdc_init(void)
{
	hrc_pin_out(PIN_LCD_RD, true);
	hrc_pin_out(PIN_LCD_RESET, true);
	LCDC_CFG = LCDC_CFG_VALUE;
	LCDC_EN |= 1u;
	for (uint32_t n = 100000; n != 0 && (LCDC_EN & 2u) == 0; n--) {
	}
}

static volatile uint8_t lcd_target, lcd_counts;
static ui_backlight_fade_t lcd_fade;

static void set_backlight(uint8_t percent)
{
	uint8_t counts = (uint8_t)(percent * (HRC_BACKLIGHT_COUNTS / 100u));
	uint32_t irq = hrc_irq_save();
	lcd_target = lcd_counts = counts;
	lcd_fade = (ui_backlight_fade_t){ .from = counts, .target = counts };
	hrc_backlight_counts(counts);
	hrc_irq_restore(irq);
}

static uint8_t fade_backlight(uint8_t target)
{
	lcd_target = (uint8_t)(target * (HRC_BACKLIGHT_COUNTS / 100u));
	return (uint8_t)((lcd_counts + 1u) / (HRC_BACKLIGHT_COUNTS / 100u));
}

void hrc_board_tick(void)
{
	// A full LCD transfer can occupy the UI task for most of a short fade. Advance PWM from the timer instead.
	static uint8_t lcd_tick;
	if (++lcd_tick == 8u) {
		lcd_tick = 0;
		uint8_t target = lcd_target;
		if (target != lcd_counts) {
			uint8_t next = ui_backlight_eased_step(&lcd_fade, hal_millis(), target, lcd_counts);
			if (next != lcd_counts) {
				hrc_backlight_counts(next);
				lcd_counts = next;
			}
		} else {
			lcd_fade.target = target;
		}
	}
}

static void init(void)
{
	lcdc_init();
	st7789_init(&panel);
	ready = true;
}

static void flush(const void *fb, const uint16_t *palette, uint16_t y0, uint16_t y1)
{
	if (!ready || fb == NULL) {
		return;
	}
	while (y0 < y1) {
		uint16_t end = CONFIG_UI_RESPONSIVE && y1 - y0 > (int)LCD_BURST_ROWS ? (uint16_t)(y0 + LCD_BURST_ROWS) : y1;
#if GFX_FB_SAFE_AREA
		st7789_write_window_indexed(&panel, (const uint8_t *)fb, palette, CONFIG_DISPLAY_INSET_LEFT,
					    CONFIG_DISPLAY_INSET_TOP, SAFE_W, y0, end);
#else
		st7789_write_rows_indexed(&panel, (const uint8_t *)fb, palette, y0, end);
#endif
		y0 = end;
	}
}

#if GFX_FB_SAFE_AREA
// Extend the status strip to the physical top and sides. Other insets follow the screen background.
static void fill_insets(uint16_t color, uint16_t strip, uint16_t strip_rows)
{
	if (!ready) {
		return;
	}
	const uint16_t l = CONFIG_DISPLAY_INSET_LEFT, t = CONFIG_DISPLAY_INSET_TOP;
	const uint16_t strip_end = t + strip_rows, r = l + SAFE_W;
	st7789_fill(&panel, 0, 0, PANEL_W, t, strip_rows ? strip : color);
	st7789_fill(&panel, 0, (uint16_t)(t + SAFE_H), PANEL_W, PANEL_H, color);
	st7789_fill(&panel, 0, t, l, strip_end, strip);
	st7789_fill(&panel, r, t, PANEL_W, strip_end, strip);
	st7789_fill(&panel, 0, strip_end, l, (uint16_t)(t + SAFE_H), color);
	st7789_fill(&panel, r, strip_end, PANEL_W, (uint16_t)(t + SAFE_H), color);
}
#endif

const hal_display_t dm32_display = {
	.inset_top = CONFIG_DISPLAY_INSET_TOP, .inset_bottom = CONFIG_DISPLAY_INSET_BOTTOM,
	.inset_left = CONFIG_DISPLAY_INSET_LEFT, .inset_right = CONFIG_DISPLAY_INSET_RIGHT,
	.width = PANEL_W,
	.height = PANEL_H,
	.bpp = 4,
#if GFX_FB_SAFE_AREA
	.fb_safe_area = true,
	.fill_insets = fill_insets,
#endif
	.init = init,
	.flush_indexed = flush,
	.set_backlight = set_backlight,
	.fade_backlight = fade_backlight,
};
