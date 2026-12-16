// SPDX-License-Identifier: MIT
// Copyright (c) 2026 The RadioFoundry Authors
// 8 kHz G.711 mu-law assets in the existing transactional image/asset store.
import { concat, crc32, equal, le32, u32le } from "./bytes.js?v=966fea90ae";
export const SOUND_RATE = 8000;
export const SOUND_LIMITS = Object.freeze([3000, 200, 800]);
export const SOUND_HEADER = 16;
const le16 = n => Uint8Array.of(n & 255, n >>> 8 & 255);
const u16 = (b, n) => b[n] | b[n + 1] << 8;
export function mulawEncode(sample) {
	if (!Number.isFinite(sample)) throw new RangeError("audio sample");
	let x = Math.round(Math.max(-1, Math.min(1, sample)) * 32767), mask = 255;
	if (x < 0) { x = -x; mask = 127; }
	x = Math.min(x, 32635) + 132;
	let exponent = 7;
	for (let bit = 16384; exponent > 0 && !(x & bit); bit >>>= 1) exponent--;
	return (exponent << 4 | x >>> (exponent + 3) & 15) ^ mask;
}
export function mulawDecode(byte) {
	const value = ~byte & 255;
	const sample = (((value & 15) << 3) + 132) * 2 ** (value >>> 4 & 7) - 132;
	return (value & 128 ? -sample : sample) / 32768;
}
export function encodeSound(samples, event, { route = 2, level = 80 } = {}) {
	if (!Number.isInteger(event) || event < 0 || event >= SOUND_LIMITS.length ||
	    !(samples instanceof Float32Array) || !samples.length || samples.length % 8 ||
	    samples.length > SOUND_LIMITS[event] * 8 || ![2, 3, 4].includes(route) ||
	    event === 0 && route !== 2 || !Number.isInteger(level) || level < 1 || level > 100)
		throw new RangeError("sound profile");
	const bytes = new Uint8Array(SOUND_HEADER + samples.length);
	bytes.set([82, 70, 83, 49, 64, 31, samples.length & 255, samples.length >>> 8, route, level]);
	for (let i = 0; i < samples.length; i++) bytes[SOUND_HEADER + i] = mulawEncode(samples[i]);
	return bytes;
}
export function decodeSound(bytes, event) {
	if (!(bytes instanceof Uint8Array) || bytes.length < SOUND_HEADER || !Number.isInteger(event) ||
	    event < 0 || event >= SOUND_LIMITS.length || ![82, 70, 83, 49].every((v, i) => bytes[i] === v) ||
	    u16(bytes, 4) !== SOUND_RATE || u16(bytes, 6) === 0 || u16(bytes, 6) % 8 ||
	    u16(bytes, 6) > SOUND_LIMITS[event] * 8 || bytes.length !== SOUND_HEADER + u16(bytes, 6) ||
	    ![2, 3, 4].includes(bytes[8]) || event === 0 && bytes[8] !== 2 || bytes[9] < 1 || bytes[9] > 100 ||
	    bytes.slice(10, SOUND_HEADER).some(v => v !== 0)) throw new RangeError("sound profile");
	const samples = Float32Array.from(bytes.subarray(SOUND_HEADER), mulawDecode);
	return { event, samples, rate: SOUND_RATE, ms: samples.length / 8, route: bytes[8], level: bytes[9] };
}
export function soundWav(bytes, event) {
	const { samples, level } = decodeSound(bytes, event), out = new Uint8Array(44 + samples.length * 2);
	const view = new DataView(out.buffer);
	const text = (at, value) => [...value].forEach((c, i) => out[at + i] = c.charCodeAt(0));
	text(0, "RIFF"); view.setUint32(4, out.length - 8, true); text(8, "WAVE"); text(12, "fmt ");
	view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
	view.setUint32(24, SOUND_RATE, true); view.setUint32(28, SOUND_RATE * 2, true);
	view.setUint16(32, 2, true); view.setUint16(34, 16, true); text(36, "data");
	view.setUint32(40, samples.length * 2, true);
	samples.forEach((sample, i) => view.setInt16(44 + i * 2, Math.round(sample * 32768 * level / 100), true));
	return out;
}
export class SoundLink {
	constructor(link) { this.link = link; }
	request(op, event, ...args) {
		if (!Number.isInteger(event) || event < 0 || event >= SOUND_LIMITS.length) throw new RangeError("sound event");
		return this.link.request(0x29, concat(Uint8Array.of(op, event + 2), ...args)).catch(error => { error.soundOperation = op; error.soundEvent = event; throw error; });
	}
	async read(event) {
		const info = await this.request(0, event);
		if (info.length !== 11 || info[0] !== 4) throw new Error("sound firmware required");
		const length = u16(info, 9);
		if (length === 0) return null;
		if (length < SOUND_HEADER || length > SOUND_HEADER + SOUND_LIMITS[event] * 8) throw new Error("sound length");
		const out = new Uint8Array(length);
		for (let at = 0; at < length; at += 512) {
			const n = Math.min(512, length - at), part = await this.request(1, event, info.slice(1, 5), le16(at), le16(n));
			if (part.length !== n) throw new Error("sound read");
			out.set(part, at);
		}
		if (crc32(out) !== u32le(info, 5)) throw new Error("sound checksum");
		decodeSound(out, event);
		return out;
	}
	async write(event, data, progress = () => {}) {
		decodeSound(data, event);
		await this.read(event); // Capability and range validation before the first mutating command.
		const token = await this.request(2, event);
		if (token.length !== 4 || !u32le(token, 0)) throw new Error("sound upload");
		for (let at = 0; at < data.length; at += 56) {
			await this.request(3, event, token, le16(at), data.slice(at, at + 56));
			progress(Math.min(at + 56, data.length), data.length);
		}
		await this.request(4, event, token, le32(crc32(data)));
		const read = await this.read(event);
		if (!read || !equal(read, data)) throw new Error("sound verification");
	}
	async clear(event) { await this.read(event); await this.request(5, event); if (await this.read(event)) throw new Error("sound clear"); }
}

// Keep the failing sub-operation: a refused prepare is not an unsupported-firmware error.
export function soundFailureKey(error) {
	if (error.status === 3) return "radio_busy";
	if (error.status === 4) return "storage_unavailable";
	if (error.status === 7) {
		if (error.soundOperation === 2 || error.soundOperation === 5) return "refused_prepare";
		if (error.soundOperation === 3) return "refused_write";
		if (error.soundOperation === 4) return "refused_commit";
		if (error.soundOperation === 0 || error.soundOperation === 1) return "refused_read";
	}
	return "failed";
}
