// SPDX-License-Identifier: MIT
// Copyright (c) 2026 The RadioFoundry Authors
// HR_C7000 FM receive audio for the APRS demodulator (fm_rx_audio.c): the modem's own copy of its demodulated FM
// audio, 8 kHz, into a ring the radio task drains (hal_afsk.h receive side, modem-hrc7000.md 8.5)
#ifndef HRC_FM_RX_AUDIO_H
#define HRC_FM_RX_AUDIO_H

#include <stdint.h>
#include <stdbool.h>
#include "config.h"
#include "modem/hrc7000/hrc7000.h"

#define HRC_FM_RX_BOOST (CONFIG_FM_RX_PROFILE && CONFIG_DMR)

#if CONFIG_APRS_RX || HRC_FM_RX_BOOST
// Once, from the radio init, after the modem is attached
void hrc_fm_rx_attach(hrc7000_t *modem);
// Start and stop (task level). Start takes the ring from the RTOS heap and fails without it, or without the DMR
// glue's system interrupt (CONFIG_DMR off)
bool hrc_fm_rx_start(void);
void hrc_fm_rx_stop(void);
// Up to max samples since the last call (hal_afsk_t rx_read)
uint16_t hrc_fm_rx_read(int16_t *buf, uint16_t max);
// Halves taken and halves dropped because the ring was full
void hrc_fm_rx_stats(uint32_t *halves, uint32_t *dropped);
#else
static inline void hrc_fm_rx_attach(hrc7000_t *modem) { (void)modem; }
#endif

#if HRC_FM_RX_BOOST
// Exclusive with APRS, controlled by the RF task. The speaker timer reads complete chunks.
bool hrc_fm_rx_boost_start(void);
bool hrc_fm_rx_boost_read(int16_t *buf, uint16_t samples, bool prime);
void hrc_fm_rx_boost_skip(void);
#endif

#endif
