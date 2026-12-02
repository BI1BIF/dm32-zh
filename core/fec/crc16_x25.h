// SPDX-License-Identifier: MIT
// Copyright (c) 2026 The RadioFoundry Authors
#ifndef RFOUNDRY_CRC16_X25_H
#define RFOUNDRY_CRC16_X25_H

#include <stddef.h>
#include <stdint.h>

// Reflected 0x1021, initial and final XOR 0xFFFF. Transmit the low byte first.
static inline uint16_t crc16_x25(const uint8_t *p, size_t n)
{
	uint16_t crc = 0xFFFFu;
	while (n--) {
		crc ^= *p++;
		for (int i = 0; i < 8; i++) {
			crc = (crc & 1u) ? (uint16_t)((crc >> 1) ^ 0x8408u) : (uint16_t)(crc >> 1);
		}
	}
	return (uint16_t)~crc;
}

#endif
