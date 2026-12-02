/* SPDX-License-Identifier: MIT */
/* Copyright (c) 2026 The RadioFoundry Authors */
/* A read-only record the local image packer can edit after the build. */
	.section .rodata.ui_artwork,"a"
	.balign 4
	.ascii "RF-DISPLAY-ART1!"
	.global ui_artwork_slots
ui_artwork_slots:
	/* Two records: enable word, CRC-32, 120 x 160 pixels, two bits per pixel. */
	.space 2 * (8 + 4800)
