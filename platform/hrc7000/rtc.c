// SPDX-License-Identifier: MIT
// Copyright (c) 2026 The RadioFoundry Authors
// Battery-backed RTC on the internal I2C2 (docs/spec/hardware-dm32.md 3.3).
#include "config.h"
#if CONFIG_RTC_CLOCK
#include "platform.h"

#define I2C2(off)		REG32(I2C2_BASE + (off))
#define I2C_CON			I2C2(0x00)
#define I2C_TAR			I2C2(0x04)
#define I2C_DATA		I2C2(0x10)
#define I2C_HCNT		I2C2(0x1C)
#define I2C_LCNT		I2C2(0x20)
#define I2C_INTR_MASK		I2C2(0x30)
#define I2C_RAW_INTR		I2C2(0x34)
#define I2C_CLR_INTR		I2C2(0x40)
#define I2C_ENABLE		I2C2(0x6C)
#define I2C_STATUS		I2C2(0x70)
#define I2C_ENABLED		I2C2(0x9C)
#define I2C_START		I2C2(0xA0)
#define I2C_TX_ABORT		(1u << 6)

#define RTC_ADDR		0x70u
#define RTC_SECONDS		0x00u
#define RTC_DAY_HIGH		0x04u
#define RTC_LOAD_SECONDS	0x0Cu
#define RTC_CONTROL		0x11u
#define RTC_VALID		0x12u
#define RTC_RUN			(1u << 1)
#define RTC_LOAD		(1u << 2)
// Days from 2000 with a high bit set to distinguish our UTC from a clock set by other firmware.
#define RTC_UTC_DAY		0x8000u

static bool wait_mask(volatile uint32_t *reg, uint32_t mask, uint32_t expected)
{
	uint32_t start = hal_micros();
	while ((*reg & mask) != expected) {
		if (hal_micros() - start >= 1000u)
			return false;
	}
	return true;
}

static bool transfer(uint8_t reg, uint8_t *value, bool read)
{
	static bool configured;
	I2C_START = 0;
	I2C_ENABLE = 0;
	if (!wait_mask(&I2C_ENABLED, 1, 0))
		return false;
	if (!configured) {
		I2C_CON = 0x65;
		I2C_INTR_MASK = 0;
		I2C_HCNT = 0x61;
		I2C_LCNT = 0x68;
		configured = true;
	}
	(void)I2C_CLR_INTR;
	if (read) {
		for (unsigned n = 0; n < 16 && (I2C_STATUS & 8u); n++)
			(void)I2C_DATA;
	}
	I2C_TAR = RTC_ADDR;
	I2C_ENABLE = 1;
	I2C_DATA = reg;
	I2C_DATA = read ? 0x100u : *value;
	I2C_START = 1;
	bool ok = read ? wait_mask(&I2C_STATUS, 8, 8) : wait_mask(&I2C_STATUS, 5, 4);
	if (read && ok)
		*value = (uint8_t)I2C_DATA;
	ok = ok && (I2C_RAW_INTR & I2C_TX_ABORT) == 0;
	I2C_START = 0;
	I2C_ENABLE = 0;
	return wait_mask(&I2C_ENABLED, 1, 0) && ok;
}

static bool read_rtc(uint32_t *hms)
{
	uint8_t valid, control, day;
	if (!transfer(RTC_VALID, &valid, true) || !(valid & 1u) ||
	    !transfer(RTC_CONTROL, &control, true) || !(control & RTC_RUN) ||
	    !transfer(RTC_DAY_HIGH, &day, true) || !(day & (RTC_UTC_DAY >> 8)))
		return false;
	for (int attempt = 0; attempt < 2; attempt++) {
		uint8_t sec, min, hour, again;
		if (!transfer(RTC_SECONDS, &sec, true) || !transfer(RTC_SECONDS + 1, &min, true) ||
		    !transfer(RTC_SECONDS + 2, &hour, true) || !transfer(RTC_SECONDS, &again, true))
			return false;
		if (sec != again)
			continue;
		if (hour >= 24 || min >= 60 || sec >= 60)
			return false;
		*hms = hour * 10000u + min * 100u + sec;
		return true;
	}
	return false;
}

static bool sync_rtc(uint32_t date, uint32_t hms)
{
	static const uint8_t month_days[] = { 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31 };
	unsigned day = date / 10000u, month = date / 100u % 100u, year = date % 100u;
	if (year < 20 || year >= 80 || month < 1 || month > 12 || day < 1 ||
	    day > month_days[month - 1] + (unsigned)(month == 2 && year % 4u == 0) ||
	    hms / 10000u >= 24 || hms / 100u % 100u >= 60 || hms % 100u >= 60)
		return false;
	unsigned days = RTC_UTC_DAY + 365u * year + (year + 3u) / 4u + day - 1u;
	if (month > 2 && year % 4u == 0)
		days++;
	for (unsigned m = 0; m + 1 < month; m++)
		days += month_days[m];
	uint8_t valid = 0;
	if (!transfer(RTC_VALID, &valid, false))
		return false;
	uint8_t load[] = { hms % 100u, hms / 100u % 100u, hms / 10000u, days & 0xFFu, days >> 8, RTC_RUN | RTC_LOAD };
	for (unsigned i = 0; i < sizeof load; i++) {
		if (!transfer((uint8_t)(RTC_LOAD_SECONDS + i), &load[i], false))
			return false;
	}
	valid = 1;
	return transfer(RTC_VALID, &valid, false) && read_rtc(&hms);
}

const hal_rtc_t hrc_rtc = { .read = read_rtc, .sync = sync_rtc };
#endif
