// SPDX-License-Identifier: MIT
// Copyright (c) 2026 The RadioFoundry Authors
// The UI's Position screen over core/position (ui_svc.h): the board GPS, whatever else is built. Without CONFIG_GPS
// the weak stand-ins answer "no GPS" (ui_svc_stub.c)
#include "config.h"
#if CONFIG_POSITION || CONFIG_RTC_CLOCK
#include "ui_svc.h"
#include "position/position.h"
#include "board.h"
#include "hal_time.h"

#if CONFIG_RTC_CLOCK && CONFIG_POSITION
static uint32_t seconds_of_day(uint32_t hms)
{
	return hms / 10000u * 3600u + hms / 100u % 100u * 60u + hms % 100u;
}
#endif

uint32_t ui_svc_utc_hms(void)
{
	uint32_t utc;
#if CONFIG_POSITION
	uint32_t now = hal_millis(), date;
	if (position_utc_fields(&date, &utc, now)) {
#if CONFIG_RTC_CLOCK
		static uint32_t previous = UINT32_MAX, sync_due;
		const hal_rtc_t *rtc = board.rtc;
		if (rtc != NULL && utc != previous && (sync_due == 0 || (int32_t)(now - sync_due) >= 0)) {
			uint32_t backed;
			// A short difference is usually the age of the last NMEA sentence or a sample across a second boundary.
			bool ok = rtc->read(&backed);
			if (ok) {
				uint32_t diff = (seconds_of_day(backed) + 86400u - seconds_of_day(utc)) % 86400u;
				ok = diff <= 2u || diff >= 86398u;
			}
			if (!ok)
				ok = rtc->sync(date, utc);
			sync_due = now + (ok ? 300000u : 10000u);
		}
		previous = utc;
#endif
		return utc;
	}
#endif
#if CONFIG_RTC_CLOCK
	if (board.rtc != NULL && board.rtc->read(&utc))
		return utc;
#endif
	return UINT32_MAX;
}

#if CONFIG_GPS

// The Position screen reads the board GPS from the position service, the one place its NMEA goes
bool ui_svc_position(ui_position_t *out)
{
	position_gps_t g;
	if (!board_has_gps() || !position_gps(&g, hal_millis())) {
		return false;
	}
	out->fix = g.fix;
	out->sats = g.sats;
	out->lat_e7 = g.lat;
	out->lon_e7 = g.lon;
	out->alt_ok = g.alt_m != POSITION_ALT_NONE;
	out->alt_m = out->alt_ok ? (int16_t)g.alt_m : 0;
	out->mode = g.mode;
	out->in_view = g.in_view;
	out->hdop10 = g.hdop10;
	out->speed_kmh = g.speed_kmh;
	out->course = g.course;
	out->utc_hms = g.utc_hms;
	return true;
}

#if CONFIG_GPS && CONFIG_POSITION && CONFIG_SATELLITE_TLE
bool ui_svc_position_save_gps(void)
{
	return board_has_gps() && position_save_gps(hal_millis());
}
#endif
// The status strip's GPS icon: what the position service was last told, so a change from the debug link counts too
uint8_t ui_svc_gps_power(void)
{
	return !board_has_gps() ? UI_GPS_POWER_NONE : position_gps_enabled() ? UI_GPS_POWER_ON : UI_GPS_POWER_OFF;
}

#if CONFIG_GPS_SKY
bool ui_svc_gps_sat(uint8_t i, ui_gps_sat_t *out)
{
	sky_sat_t k;
	bool used;
	if (!position_gps_sat(i, &k, &used)) {
		return false;
	}
	out->sys = (uint8_t)k.sys;	// SKY_* and UI_GNSS_* share their order
	out->num = (uint8_t)k.num;
	out->elev = k.elev == SKY_ELEV_NONE ? 0xFFu : (uint8_t)k.elev;
	out->snr = (uint8_t)k.snr;
	out->az = k.az2 == SKY_AZ_NONE ? 0xFFFFu : (uint16_t)(k.az2 * 2u);
	out->used = used;
	return true;
}
#endif
#endif
#endif
