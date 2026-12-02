// SPDX-License-Identifier: MIT
// Copyright (c) 2026 The RadioFoundry Authors
// The UI task: boot splash, the frame pacing, the backlight, and the glue between the RTOS and the UI's behavior in
// ui_app.c (which the host simulator runs without an RTOS). Reads the radio view and posts requests; never touches
// the radio hardware.
//
// Backlight: full on any key, a banner or an emergency, and while the radio does something the user would want to see
// (radio_view_wakes: a call that plays, an open FM squelch, their own transmission; never ARS, ACKs or other data the
// radio sends or takes on its own); dims to a fifth after the time-out (Settings > Display, default 30 s), off after
// four times that. When it is off, the first key only wakes the screen (PTT and MONITOR still work: the input layer
// sends them to the radio directly).
#include "board.h"
#include "hal_time.h"
#include "FreeRTOS.h"
#include "task.h"
#include "ui.h"
#include "backlight_fade.h"
#include "ui_app.h"
#include "ui_screens.h"
#include "ui_svc.h"
#include "input/input.h"
#include "radio/radio.h"
#include "config.h"
#include "ui_artwork.h"

#ifndef RFOUNDRY_RELEASE
#define RFOUNDRY_RELEASE ""
#endif

#define UI_TASK_PRIORITY	(tskIDLE_PRIORITY + 1)	// below the radio and input tasks
// List screens and Find: about 1.2 KB measured on the host, plus the driver. The static stack check's deepest chain
// needs up to 1720 bytes on the STM32
// radios, the same on macOS and in CI now that the link order is sorted (gotchas 13.10); the quick screen's tiles and
// the dual Home's layout table (dual_choose) live in frames of their own to stay below it, as a 4 bpp panel's palette
// lookup adds 48 bytes under every fill. 516 words (2064 bytes) leave the 208 byte port overhead, the 128 byte margin and 8 bytes.
// Every word here is RAM on all radios: raise it only by what the check shows
#define UI_TASK_STACK_WORDS	516

#define SPLASH_MS		1000
#if CONFIG_UI_RESPONSIVE
#define FRAME_MIN_MS		UI_MENU_FRAME_MS
#define FRAME_DEFER_MS		(2u * UI_MENU_FRAME_MS)
#else
#define FRAME_MIN_MS		50	// at most 20 redraws a second
// Keys still waiting put a redraw off, so a burst of keys costs one: a changed list repaints most of a large panel
// (a full frame of a 240x320 panel driven a byte at a time is near 0.2 s). Not longer than this, so the screen keeps
// up with a held key
#define FRAME_DEFER_MS		300
#endif
// The idle task runs below this one and feeds the watchdog (watchdog.md 4): keys that come faster than the work
// they cause (Find on a full codeplug, a filtered list of 1024 contacts) never let this task wait. After this long
// busy it sleeps a tick, so the idle task's gap stays far below the hang check whatever the work costs
#define BUSY_MAX_MS		250

static uint32_t frame_interval(void)
{
#if CONFIG_UI_RESPONSIVE
	if (ui_list_sliding())
		return UI_MENU_SLIDE_FRAME_MS;
#endif
	return FRAME_MIN_MS;
}

static radio_view_t view;	// static: too large for a modest task stack
static uint8_t backlight_now = 0xFF;
static uint32_t radio_active_ms;
static ui_app_status_t status;

void ui_crit_enter(void) { taskENTER_CRITICAL(); }
void ui_crit_exit(void) { taskEXIT_CRITICAL(); }

static void set_backlight(uint8_t pct)
{
	if (pct != backlight_now) {
		backlight_now = pct;
		board.display->set_backlight(pct);
	}
}

static void update_backlight(ui_backlight_fade_t *fade, uint32_t now, uint8_t pct)
{
#if CONFIG_BACKLIGHT_TEST
	int16_t hold = ui_app_backlight_hold();
	if (hold >= 0) {
		*fade = (ui_backlight_fade_t){ .from = (uint8_t)hold, .target = (uint8_t)hold };
		set_backlight((uint8_t)hold);
		return;
	}
	if (ui_app_take_backlight_reapply()) {
		backlight_now = 0xFF;
		*fade = (ui_backlight_fade_t){ .from = pct, .target = pct };
		set_backlight(pct);
	}
#endif
	if (board.display->fade_backlight != NULL) {
		fade->target = pct;
		backlight_now = board.display->fade_backlight(pct);
		return;
	}
	set_backlight(ui_backlight_step(fade, now, pct, backlight_now));
}

static uint8_t backlight_target(uint32_t now, uint8_t brightness)
{
	uint32_t idle = input_idle_ms();
	uint32_t since_radio = now - radio_active_ms;
	if (since_radio < idle)
		idle = since_radio;
	// Dim and off times from the radio's settings (Display > Backlight Dim/Off), dimmer on a low battery
	return radio_backlight_pct(brightness, idle);
}

const char *ui_screen_name(void)
{
	return status.screen != NULL ? status.screen : "home";
}

uint8_t ui_backlight(void)
{
	return (backlight_now > 100u) ? 100u : backlight_now;	// 0xFF: not set yet, full at start-up
}

void ui_get_status(ui_app_status_t *st)
{
	*st = status;
	// Before the first frame nothing is filled in
	if (st->screen == NULL)
		st->screen = "home";
	if (st->banner == NULL)
		st->banner = "";
	if (st->toast == NULL)
		st->toast = "";
	if (st->query == NULL)
		st->query = "";
}

static void ui_task(void *arg)
{
	(void)arg;
	bool have_fb = gfx_init(board.display);
	input_event_t ev;

	if (have_fb) {
		ui_layout_init();
		char line1[17], line2[17];
		ui_svc_boot_text(line1, line2);
		// the release name when this is one (v26.11), else the commit
		gfx_frame_begin();
#if CONFIG_UI_ARTWORK
		gfx_clear(ui_col.bg);
		if (!ui_artwork_draw(true, ui_col.bg, ui_col.fg))
#endif
		ui_draw_splash(board.name, RFOUNDRY_RELEASE[0] != '\0' ? RFOUNDRY_RELEASE : RFOUNDRY_GIT, line1, line2);
		gfx_flush();
	}
	ui_app_init();
	uint8_t brightness = ui_app_brightness();
	ui_backlight_fade_t fade = { .from = brightness, .target = brightness };
	set_backlight(brightness);
	uint8_t keys_now = ui_app_key_brightness();
	ui_backlight_fade_t key_fade = { .from = keys_now, .target = keys_now };
	if (board.display && board.display->set_key_backlight)
		board.display->set_key_backlight(keys_now);
	uint32_t lcd_changed = hal_millis();
	vTaskDelay(pdMS_TO_TICKS(SPLASH_MS));
	while (input_next(&ev, 0))
		;	// keys pressed during the splash are dropped
	radio_get_view(&view);
	ui_app_status(&status);

	uint32_t serial = radio_view_serial() - 1u;
	uint32_t last_draw = 0;
	uint32_t rested = hal_millis();	// the last time this task waited
	bool dirty = true;
	radio_active_ms = hal_millis();
	for (;;) {
		uint32_t now = hal_millis();
		uint32_t wait = gfx_pass_wait_ms(dirty, gfx_held(now), now - last_draw, frame_interval(), 100);
		if (wait > UI_BACKLIGHT_TICK_MS && (fade.target != backlight_now || key_fade.target != keys_now))
			wait = UI_BACKLIGHT_TICK_MS;
		if (now - rested >= BUSY_MAX_MS) {
			vTaskDelay(1);
			rested = hal_millis();
		}
		// Nothing queued and a wait: input_next blocks until a key or the time-out, and the idle task gets in
		bool rests = wait != 0 && !input_pending();
		bool got = input_next(&ev, wait);
		if (rests)
			rested = hal_millis();
		// The view before the key: the radio core may have changed while this task waited (the VFO turned off from
		// the host link, a scan stopping), and a key read against the old view sends the wrong request (a VFO step
		// the core drops on a channel)
		uint32_t s = radio_view_serial();
		if (s != serial) {
			serial = s;
			radio_get_view(&view);
		}
		if (got) {
			bool was_off = backlight_now == 0 && fade.target == 0;
#if CONFIG_BACKLIGHT_TEST
			was_off = was_off && ui_app_backlight_hold() < 0;	// a key wakes the light, but not in the tests
#endif
			radio_active_ms = hal_millis();
			if (!was_off || ui_app_key_while_dark(&ev))
				ui_app_key(&ev);
			dirty = true;
		}
		now = hal_millis();
		s = radio_view_serial();
		if (s != serial) {	// and after it: what the key changed shows in this pass
			serial = s;
			radio_get_view(&view);
		}
		if (radio_view_wakes(&view))
			radio_active_ms = now;
		if (ui_app_tick(&view, now))
			dirty = true;
		if (ui_app_take_wake())
			radio_active_ms = now;
		uint8_t chosen = ui_app_brightness();
		uint8_t target = backlight_target(now, chosen);
		if (chosen != brightness) {
			brightness = chosen;
			fade = (ui_backlight_fade_t){ .from = target, .target = target };
			set_backlight(target);
		}
		uint8_t last_lcd = backlight_now;
		update_backlight(&fade, now, target);
		if (board.display && board.display->set_key_backlight) {
			if (backlight_now != last_lcd || backlight_now != fade.target)
				lcd_changed = now;
			uint8_t key_target = ui_keylight_target(ui_app_key_brightness(), key_fade.target,
							      fade.target, chosen, now - lcd_changed);
			uint8_t keys = ui_backlight_step(&key_fade, now, key_target, keys_now);
			if (keys != keys_now) {
				keys_now = keys;
				board.display->set_key_backlight(keys);
			}
		}

		if (dirty && have_fb && now - last_draw >= frame_interval() && !gfx_held(now) &&
		    (!input_pending() || now - last_draw >= FRAME_DEFER_MS)) {
			last_draw = now;
			gfx_frame_begin();
			dirty = ui_app_draw();
			gfx_flush();
		} else if (!have_fb) {
			dirty = false;
		}
		ui_app_status(&status);
	}
}

void ui_start(void)
{
	xTaskCreate(ui_task, "ui", UI_TASK_STACK_WORDS, NULL, UI_TASK_PRIORITY, NULL);
}
