// SPDX-License-Identifier: MIT
// Copyright (c) 2026 The RadioFoundry Authors
import { concat, crc32, equal, le32, startsWith, u32le } from "./bytes.js?v=e1e8498ae0";

export const ART_WIDTH = 120, ART_HEIGHT = 160, ART_BYTES = ART_WIDTH * ART_HEIGHT / 4;
export const ART_COLOR_BYTES = ART_BYTES + 6;
const BOOT_COLORS = 8, BOOT_PIXELS = ART_WIDTH * ART_HEIGHT * 3 / 8;
export const ART_BOOT_BYTES = BOOT_PIXELS + BOOT_COLORS * 2;
const COMMAND = 0x29;
const INFO = 0, READ = 1, BEGIN = 2, APPEND = 3, COMMIT = 4, CLEAR = 5;
const READ_CHUNK = 512, WRITE_CHUNK = 56;
const le16 = (n) => Uint8Array.of(n & 0xff, n >>> 8);
const BOOT_RECORDS = [["RF-BOOT-ART2!!!!", ART_BYTES], ["RF-BOOT-ART3!!!!", ART_BOOT_BYTES]];
const BOOT_HEADER = 12;
const BOOT_MODES = { fork: 0, upstream: 1, custom: 2 };

// Inspect only the dedicated artwork allocation; return classifications, never the bytes.
export async function inspectArtworkBanks(link) {
	const base = 0xff0000, size = 8192, owner = 0x32545241;
	const banks = [];
	try {
		for (let i = 0; i < 8; i++) {
			const { data, complete } = await link.cpsDump(1, base + i * size, size, { chunk: 2045 });
			if (!complete || data.length !== size) throw new ArtworkError("storageCheckFailed");
			banks.push(data.every((byte) => byte === 0xff) ? "B" :
				u32le(data, 0) === owner || u32le(data, size - 4) === owner ? "O" : "U");
		}
	} finally {
		await link.cpsClose();
	}
	return [[4, 5, 0, 1], [6, 7, 2, 3]].map((indices) => indices.map((i) => banks[i]).join(""));
}

// The candidate is inside the native-reserved area; blankness is evidence, not permission to claim it.
export async function inspectArtworkCandidate(link) {
	const base = 0xfe0000, size = 8192, owner = 0x32545241;
	try {
		const header = await link.cpsDump(1, 0xf00000, 4, { chunk: 4 });
		if (!header.complete || header.data.length !== 4) throw new ArtworkError("storageCheckFailed");
		const tag = u32le(header.data, 0);
		const native = tag === 0xffffffff ? "B" : tag === 0x4e52444f ? "N" : "U";
		const banks = [];
		for (let i = 0; i < 8; i++) {
			const { data, complete } = await link.cpsDump(1, base + i * size, size, { chunk: 2045 });
			if (!complete || data.length !== size) throw new ArtworkError("storageCheckFailed");
			banks.push(data.every((byte) => byte === 0xff) ? "B" :
				u32le(data, 0) === owner || u32le(data, size - 4) === owner ? "O" : "U");
		}
		return { native, banks: banks.join("") };
	} finally {
		await link.cpsClose();
	}
}

export class ArtworkError extends Error {
	constructor(code, operation) {
		super(code);
		this.code = code;
		this.artworkOperation = operation;
	}
}

export class ArtworkLink {
	constructor(link, { colorWallpaper = false, colorBoot = false } = {}) {
		this.link = link;
		this.colorWallpaper = colorWallpaper;
		this.colorBoot = colorBoot;
	}

	request(op, slot, ...args) {
		if (slot !== 0 && slot !== 1) throw new RangeError("artwork slot");
		return this.link.request(COMMAND, concat(Uint8Array.of(op, slot), ...args)).catch((error) => {
			if (error && typeof error === "object" && Object.isExtensible(error)) error.artworkOperation = op;
			throw error;
		});
	}

	async read(slot) {
		const info = await this.request(INFO, slot);
		const format = info[0];
		const length = [0, ART_BYTES, ART_COLOR_BYTES, ART_BOOT_BYTES][format];
		if (info.length !== 9 || length === undefined || (format === 2 && (!this.colorWallpaper || slot !== 1)) ||
		    (format === 3 && (!this.colorBoot || slot !== 0)))
			throw new ArtworkError("readFailed", INFO);
		if (!length) return null;
		const pixels = new Uint8Array(length);
		for (let offset = 0; offset < pixels.length; offset += READ_CHUNK) {
			const length = Math.min(READ_CHUNK, pixels.length - offset);
			const part = await this.request(READ, slot, info.subarray(1, 5), le16(offset), le16(length));
			if (part.length !== length) throw new ArtworkError("readFailed", READ);
			pixels.set(part, offset);
		}
		if (crc32(pixels) !== u32le(info, 5)) throw new ArtworkError("readFailed", READ);
		return pixels;
	}

	async write(slot, pixels) {
		const color = slot === 1 ? this.colorWallpaper && pixels?.length === ART_COLOR_BYTES :
			this.colorBoot && pixels?.length === ART_BOOT_BYTES;
		if (!(pixels instanceof Uint8Array) || (pixels.length !== ART_BYTES && !color)) throw new RangeError("artwork image size");
		const token = await this.request(BEGIN, slot);
		if (token.length !== 4 || !u32le(token, 0)) throw new ArtworkError("writeFailed", BEGIN);
		for (let offset = 0; offset < pixels.length; offset += WRITE_CHUNK)
			await this.request(APPEND, slot, token, le16(offset), pixels.subarray(offset, offset + WRITE_CHUNK));
		await this.request(COMMIT, slot, token, le32(crc32(pixels)));
		const verified = await this.read(slot);
		if (!verified || !equal(verified, pixels)) throw new ArtworkError("writeFailed", 6);
		return verified;
	}

	async clear(slot) {
		await this.request(CLEAR, slot);
		if (await this.read(slot) !== null) throw new ArtworkError("writeFailed", 6);
	}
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

const rgb565 = ([r, g, b]) => (r >> 3) << 11 | (g >> 2) << 5 | b >> 3;
const unpack565 = (color) => [(color >> 11) * 255 / 31, (color >> 5 & 63) * 255 / 63, (color & 31) * 255 / 31].map(Math.floor);

function nearestColor(palette, r, g, b) {
	let index = 0, distance = Infinity;
	for (const [i, [pr, pg, pb]] of palette.entries()) {
		const d = 2 * (r - pr) ** 2 + 4 * (g - pg) ** 2 + (b - pb) ** 2;
		if (d < distance) {
			index = i;
			distance = d;
		}
	}
	return { index, distance };
}

function packIndexed(rgba, colors, depth, fixedBlack) {
	if (rgba.length !== ART_WIDTH * ART_HEIGHT * 4) throw new Error("artwork");
	const palette = [[0, 0, 0]];
	while (palette.length < colors) {
		let farthest = -1, seed = [0, 0, 0];
		for (let at = 0; at < rgba.length; at += 4) {
			const r = rgba[at], g = rgba[at + 1], b = rgba[at + 2];
			const { distance } = nearestColor(palette, r, g, b);
			if (distance > farthest) {
				farthest = distance;
				seed = [r, g, b];
			}
		}
		palette.push(seed);
	}
	for (let pass = 0; pass < 6; pass++) {
		const sums = palette.map(() => [0, 0, 0, 0]);
		for (let at = 0; at < rgba.length; at += 4) {
			const r = rgba[at], g = rgba[at + 1], b = rgba[at + 2];
			const { index } = nearestColor(palette, r, g, b);
			const sum = sums[index];
			sum[0] += r;
			sum[1] += g;
			sum[2] += b;
			sum[3]++;
		}
		for (let i = Number(fixedBlack); i < palette.length; i++) {
			const [r, g, b, count] = sums[i];
			if (count) palette[i] = [r, g, b].map((channel) => Math.round(channel / count));
		}
	}
	const first = Number(fixedBlack), pixelBytes = ART_WIDTH * ART_HEIGHT * depth / 8;
	const out = new Uint8Array(pixelBytes + (colors - first) * 2);
	for (let i = first; i < palette.length; i++) {
		const color = rgb565(palette[i]);
		out.set(le16(color), pixelBytes + (i - first) * 2);
		palette[i] = unpack565(color);
	}
	for (let pixel = 0; pixel < ART_WIDTH * ART_HEIGHT; pixel++) {
		const at = pixel * 4;
		const { index } = nearestColor(palette, rgba[at], rgba[at + 1], rgba[at + 2]);
		const bit = pixel * depth, byte = bit >> 3, used = bit & 7;
		const word = index << (16 - used - depth);
		out[byte] |= word >>> 8;
		if (used + depth > 8) out[byte + 1] |= word & 255;
	}
	return out;
}

// Wallpaper index zero is reserved for the radio's theme background.
export const packWallpaper = (rgba) => packIndexed(rgba, 4, 2, true);
export const packBootColor = (rgba) => packIndexed(rgba, BOOT_COLORS, 3, false);

// Modify only the application record reserved for the installer. Runtime images use ArtworkLink and data flash.
export function withBootDefaults(image, { mode, language, pixels }) {
	const type = BOOT_MODES[mode];
	if (!Object.hasOwn(BOOT_MODES, mode) || !["en", "zh"].includes(language) ||
	    (mode === "custom" && (!(pixels instanceof Uint8Array) || ![ART_BYTES, ART_BOOT_BYTES].includes(pixels.length))))
		throw new ArtworkError("bootOptions");
	let offset = -1, capacity;
	for (let start = image.indexOf(82); start >= 0; start = image.indexOf(82, start + 1)) {
		const record = BOOT_RECORDS.find(([marker]) => startsWith(image.subarray(start, start + marker.length), marker));
		if (!record) continue;
		if (offset !== -1) throw new ArtworkError("bootOptions");
		offset = start + record[0].length;
		capacity = record[1];
	}
	if (offset < 0) return null;
	if (offset + BOOT_HEADER + capacity > image.length) throw new ArtworkError("bootOptions");
	if (mode === "custom" && pixels.length > capacity) return null;
	const out = image.slice();
	out.fill(0, offset, offset + BOOT_HEADER + capacity);
	out.set(le32(mode === "custom" && pixels.length === ART_BOOT_BYTES ? 3 : type), offset);
	out.set(le32(language.charCodeAt(0) * 256 + language.charCodeAt(1)), offset + 4);
	if (mode === "custom") {
		out.set(le32(crc32(pixels)), offset + 8);
		out.set(pixels, offset + BOOT_HEADER);
	}
	return out;
}

export async function loadArtworkPixels(file, { wallpaper = false, colorBoot = false, callsign = "" } = {}) {
	if (file.size > 20 * 1024 * 1024) throw new ArtworkError("badArtwork");
	const image = await createImageBitmap(file);
	try {
		const canvas = document.createElement("canvas");
		canvas.width = ART_WIDTH;
		canvas.height = ART_HEIGHT;
		const ctx = canvas.getContext("2d");
		const scale = Math.max(ART_WIDTH / image.width, ART_HEIGHT / image.height);
		const w = image.width * scale, h = image.height * scale;
		ctx.fillStyle = "#000";
		ctx.fillRect(0, 0, ART_WIDTH, ART_HEIGHT);
		ctx.drawImage(image, (ART_WIDTH - w) / 2, (ART_HEIGHT - h) / 2, w, h);
		if (callsign) {
			let size = 18;
			do { ctx.font = `bold ${size--}px monospace`; }
			while (ctx.measureText(callsign).width > ART_WIDTH - 16 && size >= 7);
			ctx.textAlign = "center";
			ctx.textBaseline = "middle";
			ctx.fillStyle = "#000";
			ctx.fillRect(4, 125, ART_WIDTH - 8, 24);
			ctx.fillStyle = "#fff";
			ctx.fillText(callsign, ART_WIDTH / 2, 137);
		}
		const rgba = ctx.getImageData(0, 0, ART_WIDTH, ART_HEIGHT).data;
		return colorBoot ? packBootColor(rgba) : wallpaper ? packWallpaper(rgba) : packGrayscale(rgba);
	} finally {
		image.close();
	}
}

export function drawArtworkPixels(canvas, pixels, dimmed = false) {
	const ctx = canvas.getContext("2d");
	const image = ctx.createImageData(ART_WIDTH, ART_HEIGHT);
	const colorBoot = pixels.length === ART_BOOT_BYTES, depth = colorBoot ? 3 : 2;
	const palette = Array.from({ length: 1 << depth }, (_, level) => {
		if (colorBoot) {
			const at = BOOT_PIXELS + level * 2;
			return unpack565(pixels[at] | pixels[at + 1] << 8);
		}
		if (!dimmed || pixels.length === ART_BYTES || level === 0) {
			const value = dimmed ? Math.floor(level * 255 / 16) : level * 85;
			return [value, value, value];
		}
		const at = ART_BYTES + (level - 1) * 2;
		const source = unpack565(pixels[at] | pixels[at + 1] << 8);
		const gray = (54 * source[0] + 183 * source[1] + 19 * source[2] + 128) >> 8;
		const muted = rgb565(source.map((v) => (3 * v + gray) >> 2));
		// RGB565 component blend over the dark theme background, matching ui_artwork.c.
		const r = muted >> 13;
		const g = (muted >> 5 & 63) >> 2;
		const b = (muted & 31) >> 2;
		return unpack565(r << 11 | g << 5 | b);
	});
	for (let pixel = 0; pixel < ART_WIDTH * ART_HEIGHT; pixel++) {
		const bit = pixel * depth, byte = bit >> 3, used = bit & 7;
		const word = (pixels[byte] << 8) | (used + depth > 8 ? pixels[byte + 1] : 0);
		const level = word >> (16 - used - depth) & ((1 << depth) - 1);
		const i = pixel * 4;
		image.data.set(palette[level], i);
		image.data[i + 3] = 255;
	}
	ctx.putImageData(image, 0, 0);
}
