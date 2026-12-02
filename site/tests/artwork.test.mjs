// SPDX-License-Identifier: MIT
// Copyright (c) 2026 The RadioFoundry Authors
import assert from "node:assert/strict";
import test from "node:test";
import { ART_WIDTH, ART_HEIGHT, ART_BYTES, artworkOffset, packArtwork, packGrayscale } from "../static/js/flasher/artwork.js";
import { crc32, u32le } from "../static/js/flasher/bytes.js";

function fixture() {
	const image = new Uint8Array(80 + 16 + 2 * (8 + ART_BYTES));
	image.set(new TextEncoder().encode("RF-DISPLAY-ART1!"), 48);
	return image;
}

test("both records can be packed, preserved and reset independently", () => {
	const src = fixture();
	const boot = new Uint8Array(ART_BYTES).fill(3);
	const home = new Uint8Array(ART_BYTES).fill(22);
	const offset = artworkOffset(src);
	const out = packArtwork(src, [boot, home]);
	assert.equal(out.length, src.length);
	assert.deepEqual(out.slice(0, offset), src.slice(0, offset));
	assert.equal(u32le(src, offset), 0);
	assert.equal(u32le(out, offset), 1);
	assert.equal(u32le(out, offset + 4), crc32(boot));
	assert.equal(u32le(out, offset + ART_BYTES + 12), crc32(home));
	const reset = packArtwork(out, [null, undefined]);
	assert.equal(u32le(reset, offset), 0);
	assert.deepEqual(reset.slice(offset + ART_BYTES + 8), out.slice(offset + ART_BYTES + 8));
	out[offset + 8] ^= 1;
	assert.throws(() => artworkOffset(out), /firmware/);
});

test("an unknown or ambiguous firmware is refused", () => {
	assert.throws(() => artworkOffset(new Uint8Array(16)), /firmware/);
	const src = fixture();
	assert.throws(() => artworkOffset(src.slice(0, 64)), /firmware/);
	src.set(new TextEncoder().encode("RF-DISPLAY-ART1!"), 16);
	assert.throws(() => artworkOffset(src), /firmware/);
});

test("two-bit grayscale packs in left-to-right framebuffer order", () => {
	const rgba = new Uint8ClampedArray(ART_WIDTH * ART_HEIGHT * 4);
	for (let i = 0; i < 4; i++) rgba.fill(i * 85, i * 4, i * 4 + 3);
	assert.equal(packGrayscale(rgba)[0], 0x1b);
});
