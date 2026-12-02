// SPDX-License-Identifier: MIT
// Copyright (c) 2026 The RadioFoundry Authors
import { crc32, le32, startsWith, u32le } from "./bytes.js?v=8723ed4ca7";

export const ART_WIDTH = 120, ART_HEIGHT = 160, ART_BYTES = ART_WIDTH * ART_HEIGHT / 4;
const MARKER = "RF-DISPLAY-ART1!";
const RECORD = 8 + ART_BYTES;
const MAX_APP_BYTES = 880 * 1024; // keep the separate codec slot outside the image being customized

export function artworkOffset(image) {
	if (!(image instanceof Uint8Array) || image.length > MAX_APP_BYTES) throw new Error("firmware");
	let found = -1;
	for (let i = image.indexOf(82); i >= 0; i = image.indexOf(82, i + 1)) {
		if (!startsWith(image.subarray(i, i + MARKER.length), MARKER)) continue;
		if (found >= 0 || i + MARKER.length + 2 * RECORD > image.length) throw new Error("firmware");
		found = i + MARKER.length;
	}
	if (found < 0) throw new Error("firmware");
	for (let slot = 0; slot < 2; slot++) {
		const offset = found + slot * RECORD;
		const enabled = u32le(image, offset);
		const pixels = image.subarray(offset + 8, offset + RECORD);
		if (enabled > 1 || (enabled && u32le(image, offset + 4) !== crc32(pixels))) throw new Error("firmware");
	}
	return found;
}

// Undefined keeps the artwork already in that slot. Null resets it to the firmware default.
export function packArtwork(image, selections) {
	const offset = artworkOffset(image);
	const out = image.slice();
	for (const [slot, pixels] of selections.entries()) {
		if (slot > 1 || (pixels && (!(pixels instanceof Uint8Array) || pixels.length !== ART_BYTES)))
			throw new Error("artwork");
		if (pixels === undefined) continue;
		const at = offset + slot * RECORD;
		out.fill(0, at, at + RECORD);
		if (pixels) {
			out.set(le32(1), at);
			out.set(le32(crc32(pixels)), at + 4);
			out.set(pixels, at + 8);
		}
	}
	return out;
}

export function packGrayscale(rgba) {
	if (rgba.length !== ART_WIDTH * ART_HEIGHT * 4) throw new Error("artwork");
	const out = new Uint8Array(ART_BYTES);
	for (let i = 0; i < rgba.length; i += 4) {
		const y = (rgba[i] * 54 + rgba[i + 1] * 183 + rgba[i + 2] * 19) / 256;
		const level = Math.round(y * 3 / 255);
		const pixel = i / 4;
		out[pixel >> 2] |= level << (6 - (pixel & 3) * 2);
	}
	return out;
}
