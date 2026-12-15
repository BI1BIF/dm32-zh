// SPDX-License-Identifier: MIT
// Copyright (c) 2026 The RadioFoundry Authors
// Plan a minimal reservation against a verified full data-flash backup, without modifying the radio.

import { crc32, equal, startsWith, toHex, u16le, u32le } from "./bytes.js?v=e1b05396c8";
import { openBundle } from "./backup.js?v=e1b05396c8";
import { SECTOR, WINDOW } from "./stub.js?v=e1b05396c8";

export const ARTWORK_BASE = 0xff0000, ARTWORK_AREA = 0x10000, ARTWORK_BANK = 8192;
export const RESOURCE_BASE = 0xb00000, RESOURCE_BANK = 0x4a000, RESOURCE_AREA = 0x288000;
const LEGACY_CJK_SIZE = 269534, APRS_OFFSET = 0x42000, LARGE_CJK_OFFSET = 0x50000;
export const RESOURCE_IMAGE_OLD_SIZE = APRS_OFFSET + 28216, RESOURCE_IMAGE_SIZE = LARGE_CJK_OFFSET + 2324354;
const CJK_INDEX_SIZE = 48 + (87 * 94 + 7445) * 2, CJK_CHUNK_SIZE = 26 * 308;
const CJK_PAIR_OFFSET = 0x49000, CJK_PAIR_BYTES = 2 * 308;
const CJK_PAIR_END = CJK_PAIR_OFFSET + 12 + 4 * Math.ceil(7445 / 2);
export const CHECKED_RESOURCE_IMAGE_SIZE = RESOURCE_IMAGE_SIZE + 12 +
	4 * Math.ceil((2324354 - CJK_INDEX_SIZE) / CJK_CHUNK_SIZE);
// Validity markers in the existing resource layout, in the order in which it is safe to invalidate them.
const RESOURCE_MARKERS = [
	{ start: 0, end: LEGACY_CJK_SIZE, magic: "CJKP" },
	{ start: APRS_OFFSET, end: RESOURCE_IMAGE_OLD_SIZE, magic: "ASPK" },
	{ start: CJK_PAIR_OFFSET, end: CJK_PAIR_END, magic: "CJK2" },
	{ start: LARGE_CJK_OFFSET, end: RESOURCE_IMAGE_SIZE, magic: "CJKP" },
	{ start: RESOURCE_IMAGE_SIZE, end: CHECKED_RESOURCE_IMAGE_SIZE, magic: "CJKI" },
];
const OWNER = 0x32545241;
const SLOT_BANKS = [[4, 5, 0, 1], [6, 7, 2, 3]];

export function classifyArtworkBanks(current) {
	if (!(current instanceof Uint8Array) || current.length !== ARTWORK_AREA)
		throw new Error("the whole image storage area must be read");
	return Array.from({ length: 8 }, (_, i) => {
		const data = current.subarray(i * ARTWORK_BANK, (i + 1) * ARTWORK_BANK);
		return data.every((v) => v === 0xff) ? "blank" :
			u32le(data, 0) === OWNER || u32le(data, ARTWORK_BANK - 4) === OWNER ? "owned" : "unknown";
	});
}

export function artworkBanksToReserve(banks) {
	if (!Array.isArray(banks) || banks.length !== 8 || banks.some((bank) => !["blank", "owned", "unknown"].includes(bank)))
		throw new Error("invalid image storage classification");
	const reserve = [];
	for (const slot of SLOT_BANKS) {
		let needed = Math.max(0, 2 - slot.filter((i) => banks[i] !== "unknown").length);
		for (const i of slot) {
			if (needed && banks[i] === "unknown") {
				reserve.push(ARTWORK_BASE + i * ARTWORK_BANK);
				needed--;
			}
		}
		if (needed) throw new Error("not enough banks for two image copies");
	}
	return reserve;
}

// Match the UID reported by HR_C7000 INFO_CHIP from its 16-byte data-flash UID.
export async function artworkDataUid(stub) {
	const raw = await stub.spi("q128", Uint8Array.of(0x4b, 0, 0, 0, 0), 16);
	if (!(raw instanceof Uint8Array) || raw.length !== 16 || raw.every((x) => x === raw[0])) return null;
	const uid = raw.slice(0, 12);
	for (let i = 0; i < 4; i++) uid[i] ^= raw[i + 12];
	return toHex(uid);
}

// Restrict the existing loader's SPI commands to whole sectors in the designated artwork area.
async function flashStubIO(stub, base, area) {
	if (!stub.v6 || stub.v6.board !== 1 || stub.v6.flags !== 0 || stub.configured?.id !== 1 || stub.configured?.nand)
		throw new Error("the DM32 loader configuration is not confirmed");
	const jedec = await stub.checkId("q128");
	if (!/^[0-9a-f]{4}18$/i.test(jedec)) throw new Error("a 16 MB data flash is required");
	function check(addr, length) {
		if (!Number.isInteger(addr) || !Number.isInteger(length) || addr % 4096 || length <= 0 || length % 4096 ||
		    addr < base || addr + length > base + area)
			throw new Error("outside the reserved storage area");
	}
	const address = (a) => Uint8Array.of(a >>> 16 & 255, a >>> 8 & 255, a & 255);
	const io = {
		uid: () => artworkDataUid(stub),
		async checksums(addr, length, progress = () => {}) {
			check(addr, length);
			const checks = [];
			for (let off = 0; off < length; off += WINDOW * SECTOR) {
				const n = Math.min(WINDOW, (length - off) / SECTOR);
				checks.push(...(await stub.sums("q128", addr + off, n)).map(({ crc }) => crc));
				progress(off + n * SECTOR, length);
			}
			return checks;
		},
		async read(addr, length, progress = () => {}) {
			check(addr, length);
			return stub.dump("q128", addr, addr + length, {
				progress: (done, total) => progress(done, total, false),
				verifyProgress: (done, total) => progress(done, total, true),
			});
		},
		async erase(addr) {
			check(addr, 4096);
			await stub.writeCmd("q128", Uint8Array.of(0x20, ...address(addr)), "erase image sector", 3000);
		},
		async commitResourceMarker(addr, data) {
			if (base !== RESOURCE_BASE || !RESOURCE_MARKERS.some(({ start }) => addr === base + start) ||
			    !(data instanceof Uint8Array) || data.length !== 4 || (addr % 256) + data.length > 256)
				throw new Error("invalid resource marker address or size");
			check(addr - addr % SECTOR, SECTOR);
			await stub.writeCmd("q128", Uint8Array.of(0x02, ...address(addr), ...data), "commit resource marker", 1000);
		},
		async write(addr, data) {
			check(addr, 4096);
			if (!(data instanceof Uint8Array) || data.length !== 4096) throw new Error("a whole image sector is required");
			await io.erase(addr);
			for (let offset = 0; offset < 4096; offset += 256) {
				const page = data.subarray(offset, offset + 256);
				if (!page.every((byte) => byte === 0xff)) {
					const cmd = new Uint8Array(260);
					cmd.set([0x02, ...address(addr + offset)]);
					cmd.set(page, 4);
					await stub.writeCmd("q128", cmd, "restore image page", 1000);
				}
			}
		},
	};
	return io;
}

export const artworkStubIO = (stub) => flashStubIO(stub, ARTWORK_BASE, ARTWORK_AREA);
export const resourceStubIO = (stub) => flashStubIO(stub, RESOURCE_BASE, RESOURCE_AREA);

export const SOUND_BASE = 0xec0000, SOUND_AREA = 0x30000, SOUND_BANK = 0x8000;
export const soundStubIO = (stub) => flashStubIO(stub, SOUND_BASE, SOUND_AREA);
export function classifySoundBanks(current) {
	if (!(current instanceof Uint8Array) || current.length !== SOUND_AREA)
		throw new Error("the complete sound area is required");
	return Array.from({ length: 6 }, (_, i) => {
		const data = current.subarray(i * SOUND_BANK, (i + 1) * SOUND_BANK);
		return data.every((v) => v === 0xff) ? "blank" :
			u32le(data, 0) === OWNER || u32le(data, SOUND_BANK - 4) === OWNER ? "owned" : "unknown";
	});
}
export function soundBanksToReserve(current) {
	return classifySoundBanks(current).flatMap((kind, i) => kind === "unknown" ? [SOUND_BASE + i * SOUND_BANK] : []);
}
// Ordinary updates compare short sector checksums, then only the ownership sectors of nonblank banks.
// A write still checks every unknown byte in firmware; a CRC collision cannot authorize erasing it here.
export async function inspectSoundBanks(io) {
	if (!io.checksums) return classifySoundBanks(await io.read(SOUND_BASE, SOUND_AREA));
	const checks = await io.checksums(SOUND_BASE, SOUND_AREA);
	if (checks.length !== SOUND_AREA / SECTOR || checks.some(c => !Number.isInteger(c) || c < 0 || c > 0xffffffff))
		throw new Error("incomplete sound sector checksums");
	const blank = crc32(new Uint8Array(SECTOR).fill(0xff)), banks = [];
	for (let i = 0; i < 6; i++) {
		if (checks.slice(i * 8, i * 8 + 8).every(c => c === blank)) { banks.push("blank"); continue; }
		const addr = SOUND_BASE + i * SOUND_BANK;
		const head = await io.read(addr, SECTOR), tail = await io.read(addr + SOUND_BANK - SECTOR, SECTOR);
		if (head.length !== SECTOR || tail.length !== SECTOR) throw new Error("short sound ownership read");
		banks.push(u32le(head, 0) === OWNER || u32le(tail, SECTOR - 4) === OWNER ? "owned" : "unknown");
	}
	return banks;
}
export async function planFromSoundBackup(file, current, uid) {
	const backup = await verifiedBackup(file, uid);
	if (!equal(backup.data.subarray(SOUND_BASE, SOUND_BASE + SOUND_AREA), current))
		throw new Error("the sound area changed after the backup");
	return { reserve: soundBanksToReserve(current) };
}

// Unknown data is released only after a full, checksummed same-radio backup and concrete consent.
export async function reserveSoundBanks(io, file, confirm, progress = () => {}, current = () => true) {
	const uid = await io.uid(), backup = await verifiedBackup(file, uid);
	const before = await io.read(SOUND_BASE, SOUND_AREA);
	if (!equal(backup.data.subarray(SOUND_BASE, SOUND_BASE + SOUND_AREA), before))
		throw new Error("the sound area changed after the backup");
	const banks = soundBanksToReserve(before);
	if (!banks.length) return { cancelled: false, erased: [] };
	if (!current() || await confirm([...banks]) !== true) return { cancelled: true, erased: [] };
	if (!current() || await io.uid() !== backup.uid || !equal(await io.read(SOUND_BASE, SOUND_AREA), before))
		throw new Error("radio or sound area changed after confirmation");
	const erased = [];
	for (const bank of banks) {
		for (let off = 0; off < SOUND_BANK; off += SECTOR) {
			const addr = bank + off;
			if (!current() || await io.uid() !== backup.uid ||
			    !equal(await io.read(addr, SECTOR), backup.data.subarray(addr, addr + SECTOR)))
				throw new Error("radio or sound sector changed before preparation");
			await io.erase(addr);
			const erasedBytes = await io.read(addr, SECTOR);
			if (erasedBytes.length !== SECTOR || !erasedBytes.every((v) => v === 0xff))
				throw new Error("sound preparation readback failed; keep the backup");
			erased.push(addr); progress(erased.length, banks.length * SOUND_BANK / SECTOR);
		}
	}
	return { cancelled: false, erased };
}

// A partial erase can be restored, but a subsequently uploaded owned bank is never overwritten.
export async function restoreSoundBanks(io, file, confirm, progress = () => {}, current = () => true) {
	const backup = await verifiedBackup(file, await io.uid());
	const original = backup.data.subarray(SOUND_BASE, SOUND_BASE + SOUND_AREA);
	const banks = soundBanksToReserve(original);
	if (!current() || await confirm([...banks]) !== true) return { cancelled: true, restored: [] };
	const restored = [];
	for (const bank of banks) {
		const now = await io.read(bank, SOUND_BANK), old = backup.data.subarray(bank, bank + SOUND_BANK);
		if (classifySoundBanks(await io.read(SOUND_BASE, SOUND_AREA))[(bank - SOUND_BASE) / SOUND_BANK] === "owned" ||
		    now.some((v, i) => (v | old[i]) !== v))
			throw new Error("sound bank contains newer data; refusing restore");
		for (let off = 0; off < SOUND_BANK; off += SECTOR) {
			const addr = bank + off, bytes = backup.data.subarray(addr, addr + SECTOR);
			if (!current() || await io.uid() !== backup.uid) throw new Error("radio changed before restore");
			await io.write(addr, bytes);
			if (!equal(await io.read(addr, SECTOR), bytes)) throw new Error("sound restore verification failed");
			restored.push(addr); progress(restored.length, banks.length * SOUND_BANK / SECTOR);
		}
	}
	return { cancelled: false, restored };
}

// Re-open the file selected from disk: openBundle checks the checksum of every part before returning it.
async function verifiedBackup(file, radioUid) {
	const bundle = await openBundle(file);
	const data = bundle.parts.get("c7000-data") || bundle.parts.get("spi-flash");
	const radio = bundle.meta.radio;
	const program = bundle.parts.get("c7000-progmem");
	if (radio?.board !== "dm32" || bundle.meta.artwork_identity_verified !== true || !data || data.addr !== 0 || data.complete !== true ||
	    !program || program.complete !== true || program.addr !== 0x3000000 || program.data.length !== 0x100000)
		throw new Error("a complete DM32 data-flash backup is required");
	const backupUid = radio.chip?.uid || radio.uid;
	if (!/^[0-9a-f]{24}$/i.test(backupUid || "") || /^(00|ff){12}$/i.test(backupUid))
		throw new Error("backup has no verifiable radio identity");
	const uid = typeof radioUid === "string" ? radioUid.toLowerCase() : "";
	if (uid !== backupUid.toLowerCase()) throw new Error("backup belongs to a different or unidentified radio");
	if (!(data.data instanceof Uint8Array) || data.data.length !== 0x1000000)
		throw new Error("a complete 16 MB data-flash backup is required");
	return { data: data.data, uid };
}

// Resource-only backups are made after a valid installed image has been identified; they cannot restore firmware.
async function verifiedResourceBackup(file, radioUid, allowLegacy = false) {
	const bundle = await openBundle(file);
	const part = bundle.parts.get("dm32-resource-area");
	if (!part) {
		const full = await verifiedBackup(file, radioUid);
		return { data: full.data.subarray(RESOURCE_BASE, RESOURCE_BASE + RESOURCE_AREA), uid: full.uid };
	}
	const uid = bundle.meta.radio?.chip?.uid;
	if (bundle.meta.radio?.board !== "dm32" || bundle.meta.resource_identity_verified !== true ||
	    !/^[0-9a-f]{24}$/i.test(uid || "") || /^(00|ff){12}$/i.test(uid) || uid.toLowerCase() !== String(radioUid).toLowerCase() ||
	    part.addr !== RESOURCE_BASE || part.complete !== true ||
	    !(part.data.length === RESOURCE_AREA || (allowLegacy && part.data.length === 2 * RESOURCE_BANK)))
		throw new Error("resource backup does not identify this radio and its complete resource area");
	return { data: part.data, uid: uid.toLowerCase() };
}

export async function planFromArtworkBackup(file, current, radioUid) {
	const backup = await verifiedBackup(file, radioUid);
	return planArtworkReservation(backup.data, current, backup.uid, backup.uid);
}

export function planArtworkReservation(backup, current, backupUid, radioUid) {
	if (!(backup instanceof Uint8Array) || backup.length !== 0x1000000 ||
	    !(current instanceof Uint8Array) || current.length !== ARTWORK_AREA)
		throw new Error("complete 16 MB data-flash backup and current artwork area required");
	if (typeof backupUid !== "string" || !backupUid || backupUid !== radioUid)
		throw new Error("backup belongs to a different or unidentified radio");
	if (!equal(backup.subarray(ARTWORK_BASE, ARTWORK_BASE + ARTWORK_AREA), current))
		throw new Error("the artwork area has changed since the backup");
	const banks = classifyArtworkBanks(current);
	return { banks, reserve: artworkBanksToReserve(banks) };
}

// io runs in the radio's exclusive loader session; no write occurs until confirm accepts the concrete bank list.
export async function reserveArtworkBanks(io, file, confirm, progress = () => {}) {
	const uid = await io.uid();
	const backup = await verifiedBackup(file, uid);
	const current = await io.read(ARTWORK_BASE, ARTWORK_AREA);
	const plan = planArtworkReservation(backup.data, current, backup.uid, uid);
	if (!plan.reserve.length) return { cancelled: false, erased: [] };
	if (await confirm([...plan.reserve]) !== true) return { cancelled: true, erased: [] };
	if (await io.uid() !== backup.uid || !equal(await io.read(ARTWORK_BASE, ARTWORK_AREA), current))
		throw new Error("radio or artwork area changed after confirmation");
	const erased = [];
	for (const bank of plan.reserve) {
		if (!equal(await io.read(bank, ARTWORK_BANK), backup.data.subarray(bank, bank + ARTWORK_BANK)))
			throw new Error("an artwork bank changed before reservation");
		for (let offset = 0; offset < ARTWORK_BANK; offset += 4096) {
			await io.erase(bank + offset);
			const actual = await io.read(bank + offset, 4096);
			if (actual.length !== 4096 || !actual.every((byte) => byte === 0xff))
				throw new Error("artwork reservation did not verify; keep the backup for recovery");
			erased.push(bank + offset);
			progress(erased.length, plan.reserve.length * 2);
		}
	}
	return { cancelled: false, erased };
}

// The backup deterministically identifies the same banks even after an interrupted erase.
export async function restoreArtworkBanks(io, file, confirm) {
	const uid = await io.uid();
	const backup = await verifiedBackup(file, uid);
	const original = backup.data.subarray(ARTWORK_BASE, ARTWORK_BASE + ARTWORK_AREA);
	const plan = planArtworkReservation(backup.data, original, backup.uid, uid);
	if (!plan.reserve.length) return { cancelled: false, restored: [] };
	if (await confirm([...plan.reserve]) !== true) return { cancelled: true, restored: [] };
	if (await io.uid() !== backup.uid) throw new Error("radio changed after confirmation");
	const restored = [];
	for (const bank of plan.reserve) {
		for (let offset = 0; offset < ARTWORK_BANK; offset += 4096) {
			const addr = bank + offset, expected = backup.data.subarray(addr, addr + 4096);
			if (!equal(await io.read(addr, 4096), expected)) {
				await io.write(addr, expected);
				if (!equal(await io.read(addr, 4096), expected))
					throw new Error("artwork restoration did not verify; keep the backup for recovery");
			}
			restored.push(addr);
		}
	}
	return { cancelled: false, restored };
}

// The resource reserve is not claimed until its saved bytes have been checked against this radio.
export function planResourceReservation(backup, current, backupUid, radioUid) {
	if (!(backup instanceof Uint8Array) || backup.length !== 0x1000000 ||
	    !(current instanceof Uint8Array) || current.length !== RESOURCE_AREA)
		throw new Error("complete 16 MB data-flash backup and current resource area required");
	if (typeof backupUid !== "string" || !backupUid || backupUid !== radioUid)
		throw new Error("backup belongs to a different or unidentified radio");
	if (!equal(backup.subarray(RESOURCE_BASE, RESOURCE_BASE + RESOURCE_AREA), current))
		throw new Error("the resource area has changed since the backup");
	const reserve = [];
	for (let off = 0; off < RESOURCE_AREA; off += 4096)
		if (!current.subarray(off, off + 4096).every((byte) => byte === 0xff)) reserve.push(RESOURCE_BASE + off);
	return { reserve };
}

export async function planFromResourceBackup(file, current, radioUid) {
	const backup = await verifiedResourceBackup(file, radioUid);
	if (!(current instanceof Uint8Array) || current.length !== RESOURCE_AREA || !equal(backup.data, current))
		throw new Error("the resource area has changed since the backup");
	const reserve = [];
	for (let off = 0; off < RESOURCE_AREA; off += 4096)
		if (!current.subarray(off, off + 4096).every((byte) => byte === 0xff)) reserve.push(RESOURCE_BASE + off);
	return { reserve };
}

export async function reserveResourceSectors(io, file, confirm) {
	const uid = await io.uid();
	const backup = await verifiedBackup(file, uid);
	const current = await io.read(RESOURCE_BASE, RESOURCE_AREA);
	const plan = planResourceReservation(backup.data, current, backup.uid, uid);
	if (!plan.reserve.length) return { cancelled: false, erased: [] };
	if (await confirm([...plan.reserve]) !== true) return { cancelled: true, erased: [] };
	if (await io.uid() !== backup.uid || !equal(await io.read(RESOURCE_BASE, RESOURCE_AREA), current))
		throw new Error("radio or resource area changed after confirmation");
	const erased = [];
	for (const addr of plan.reserve) {
		if (!equal(await io.read(addr, 4096), backup.data.subarray(addr, addr + 4096)))
			throw new Error("a resource sector changed before reservation");
		await io.erase(addr);
		const actual = await io.read(addr, 4096);
		if (actual.length !== 4096 || !actual.every((byte) => byte === 0xff))
			throw new Error("resource reservation did not verify; keep the backup for recovery");
		erased.push(addr);
	}
	return { cancelled: false, erased };
}

// Restore the whole candidate area: installation may also have changed sectors that were blank in the backup.
export async function restoreResourceSectors(io, file, confirm, progress = () => {}) {
	const backup = await verifiedResourceBackup(file, await io.uid(), true);
	const length = backup.data.length;
	if (await confirm(RESOURCE_BASE, length) !== true) return { cancelled: true, restored: [] };
	if (await io.uid() !== backup.uid) throw new Error("radio changed after confirmation");
	const current = await io.read(RESOURCE_BASE, length);
	if (await io.uid() !== backup.uid) throw new Error("radio changed while reading the resources");
	const plan = resourceWritePlan(current, backup.data);
	await writeResourcePlan(io, plan, matchesResourceBytes, progress, length);
	return { cancelled: false, restored: plan.map(({ addr }) => addr) };
}

// Matches the experimental firmware's two raw resource readers, not the candidate dual-bank model.
export function validateResourceImage(image, { ignorePairChecks = false } = {}) {
	const fontSize = LEGACY_CJK_SIZE, symbolOffset = APRS_OFFSET, symbolSize = 28216;
	if (!(image instanceof Uint8Array) || ![RESOURCE_IMAGE_OLD_SIZE, RESOURCE_IMAGE_SIZE, CHECKED_RESOURCE_IMAGE_SIZE].includes(image.length))
		throw new Error("invalid resource image size");
	const font = image.subarray(0, fontSize), symbols = image.subarray(symbolOffset, symbolOffset + symbolSize);
	if (!startsWith(font, "CJKP") || u16le(font, 4) !== 1 || u16le(font, 6) !== 7445 ||
	    u32le(font, 8) !== fontSize - 48 || crc32(font.subarray(48)) !== u32le(font, 12) ||
	    !image.subarray(fontSize, symbolOffset).every((byte) => byte === 0xff))
		throw new Error("invalid Chinese font resource");
	let previous = 0;
	const index = 48 + 87 * 94 * 2;
	for (let i = 0; i < 7445; i++) {
		const cp = u16le(font, index + i * 2);
		if (cp <= previous) throw new Error("invalid Chinese glyph index");
		previous = cp;
	}
	if (!startsWith(symbols, "ASPK") || symbols[4] !== 1 || symbols[5] !== 24 ||
	    u16le(symbols, 6) !== 188 || u32le(symbols, 8) !== symbolSize - 16 ||
	    crc32(symbols.subarray(16)) !== u32le(symbols, 12))
		throw new Error("invalid APRS symbol resource");
	if (image.length >= RESOURCE_IMAGE_SIZE) {
		const large = image.subarray(LARGE_CJK_OFFSET, RESOURCE_IMAGE_SIZE);
		if (!image.subarray(RESOURCE_IMAGE_OLD_SIZE, CJK_PAIR_OFFSET).every((byte) => byte === 0xff) ||
		    !image.subarray(CJK_PAIR_END, LARGE_CJK_OFFSET).every((byte) => byte === 0xff) ||
		    !startsWith(large, "CJKP") || u16le(large, 4) !== 3 || u16le(large, 6) !== 7445 ||
		    u32le(large, 8) !== large.length - 48 || crc32(large.subarray(48)) !== u32le(large, 12) ||
		    !equal(large.subarray(16, 48), font.subarray(16, 48)) ||
		    !equal(large.subarray(48, index), font.subarray(48, index)))
			throw new Error("invalid antialiased Chinese font resource");
		let prev = 0;
		for (let i = 0; i < 7445; i++) {
			const cp = u16le(large, index + i * 2);
			if (cp <= prev || cp !== u16le(font, index + i * 2)) throw new Error("invalid antialiased glyph index");
			prev = cp;
		}
		const pairs = image.subarray(CJK_PAIR_OFFSET, CJK_PAIR_END);
		if (!ignorePairChecks && !pairs.every((byte) => byte === 0xff)) {
			if (image.length !== CHECKED_RESOURCE_IMAGE_SIZE || !startsWith(pairs, "CJK2") ||
			    u32le(pairs, 4) !== u32le(large, 12) || crc32(pairs.subarray(12)) !== u32le(pairs, 8))
				throw new Error("invalid Chinese font pair checks");
			for (let pos = CJK_INDEX_SIZE, entry = 12; pos < large.length; pos += CJK_PAIR_BYTES, entry += 4)
				if (crc32(large.subarray(pos, pos + CJK_PAIR_BYTES)) !== u32le(pairs, entry))
					throw new Error("invalid Chinese font pair block check");
		}
		if (image.length === CHECKED_RESOURCE_IMAGE_SIZE) {
			const checks = image.subarray(RESOURCE_IMAGE_SIZE);
			if (!startsWith(checks, "CJKI") || crc32(large.subarray(0, CJK_INDEX_SIZE)) !== u32le(checks, 4) ||
			    crc32(checks.subarray(12)) !== u32le(checks, 8))
				throw new Error("invalid Chinese font boot checks");
			for (let pos = CJK_INDEX_SIZE, entry = 12; pos < large.length; pos += CJK_CHUNK_SIZE, entry += 4)
				if (crc32(large.subarray(pos, pos + CJK_CHUNK_SIZE)) !== u32le(checks, entry))
					throw new Error("invalid Chinese font block check");
		}
	}
	return true;
}

// Old published manifests may not carry checksums. Only use the differential scanner with a complete table.
export function resourceChecksumTable(meta) {
	const checks = meta?.sector_crc32;
	return [RESOURCE_IMAGE_OLD_SIZE, RESOURCE_IMAGE_SIZE, CHECKED_RESOURCE_IMAGE_SIZE].includes(meta?.size) &&
		Array.isArray(checks) && checks.length === Math.ceil(meta.size / SECTOR) &&
		checks.every((n) => Number.isInteger(n) && n >= 0 && n <= 0xffffffff) ? checks : null;
}

export function paddedResourceImage(image) {
	const padded = new Uint8Array(Math.ceil(image.length / SECTOR) * SECTOR).fill(0xff);
	padded.set(image);
	return padded;
}

export function resourceChanges(offsets) {
	return {
		font: offsets.some((off) => off < APRS_OFFSET || off >= CJK_PAIR_OFFSET),
		icons: offsets.some((off) => off >= APRS_OFFSET && off < CJK_PAIR_OFFSET),
	};
}

// Include a marker's sector even if the target bytes there already match. Its old marker must stay
// invalid while a different part of that same resource is being written. Other resources stay usable.
function resourceWritePlan(before, after) {
	const sectors = new Map();
	function sector(off) {
		if (!sectors.has(off)) {
			const bytes = after.subarray(off, off + SECTOR);
			sectors.set(off, {
				addr: RESOURCE_BASE + off, before: before.subarray(off, off + SECTOR), after: bytes, staged: bytes,
				markers: [],
			});
		}
		return sectors.get(off);
	}
	for (let off = 0; off < after.length; off += SECTOR)
		if (!equal(before.subarray(off, off + SECTOR), after.subarray(off, off + SECTOR))) sector(off);

	for (const { start, end, magic } of RESOURCE_MARKERS) {
		const original = before.subarray(start, end), target = after.subarray(start, end);
		if (target.length < 4 || equal(original, target) ||
		    (!startsWith(original, magic) && !startsWith(target, magic))) continue;
		const off = start - start % SECTOR, part = sector(off);
		if (!part.markers.length) part.staged = part.after.slice();
		part.staged.fill(0xff, start - off, start - off + 4);
		part.markers.push({ addr: RESOURCE_BASE + start, bytes: target.subarray(0, 4) });
	}
	return [...sectors.values()].sort((a, b) => a.addr - b.addr);
}

// A compatible update changes the differing sectors and the validity markers of those resources.
export async function planResourceUpdate(file, image, uid) {
	validateResourceImage(image);
	const backup = await verifiedResourceBackup(file, uid);
	const layout = image.length >= RESOURCE_IMAGE_SIZE ? RESOURCE_IMAGE_SIZE : RESOURCE_IMAGE_OLD_SIZE;
	validateResourceImage(backup.data.subarray(0, layout), { ignorePairChecks: true });
	return { uid: backup.uid, sectors: resourceWritePlan(backup.data, paddedResourceImage(image)) };
}

// Check contiguous changed sectors together, without revisiting unrelated sectors.
async function resourceDeltaMatches(io, sectors, field) {
	for (let start = 0; start < sectors.length; ) {
		const addr = sectors[start].addr;
		let end = start + 1;
		while (end < sectors.length && sectors[end].addr === addr + (end - start) * SECTOR) end++;
		const checks = await io.checksums(addr, (end - start) * SECTOR);
		if (sectors.slice(start, end).some((sector, i) => crc32(sector[field]) !== checks[i])) return false;
		start = end;
	}
	return true;
}

async function matchesResourceBytes(io, sectors, field) {
	for (const sector of sectors)
		if (!equal(await io.read(sector.addr, SECTOR), sector[field])) return false;
	return true;
}

async function writeResourcePlan(io, sectors, verify, progress, total = sectors.length * SECTOR, phase = () => {}) {
	const headers = sectors.filter(({ markers }) => markers.length);
	// Keep the primary large-font header invalid before writing its last sector, which also holds
	// the boot-check marker. Program the four marker bytes without erasing their verified sectors.
	if (headers.length) phase("invalidate");
	for (const header of headers) {
		if (!equal(header.before, header.staged)) await io.write(header.addr, header.staged);
		if (!await verify(io, [header], "staged"))
			throw new Error("resource marker invalidation did not verify; keep the backup for recovery");
	}
	let done = total - sectors.length * SECTOR;
	const body = sectors.filter(({ markers }) => !markers.length);
	if (body.length) phase("writing");
	for (const part of body) {
		await io.write(part.addr, part.staged);
		progress(done += SECTOR, total);
	}
	if (body.length) phase("verify");
	if (!await verify(io, body, "staged"))
		throw new Error("resource payload did not verify; keep the backup for recovery");
	if (headers.length) phase("commit");
	for (const { markers } of [...headers].reverse())
		for (const { addr, bytes } of markers)
			if (!bytes.every((byte) => byte === 0xff)) await io.commitResourceMarker(addr, bytes);
	if (headers.length) phase("verify");
	if (!await verify(io, headers, "after"))
		throw new Error("resource markers did not verify; keep the backup for recovery");
	if (total && (headers.length || !sectors.length)) progress(total, total);
}

export async function writeResourceUpdate(io, plan, progress = () => {}, phase = () => {}) {
	if (await io.uid() !== plan.uid) throw new Error("radio changed after preparing the resource update");
	if (!await resourceDeltaMatches(io, plan.sectors, "before"))
		throw new Error("a resource sector changed after the backup");
	await writeResourcePlan(io, plan.sectors, resourceDeltaMatches, progress, undefined, phase);
}

// Explicit initial installation with rollback through the saved full backup. No automatic A/B update yet.
export async function installResourceImage(io, file, image, confirm, progress = () => {}, phase = () => {}) {
	validateResourceImage(image);
	const backup = await verifiedResourceBackup(file, await io.uid());
	const current = await io.read(RESOURCE_BASE, RESOURCE_AREA);
	if (!equal(backup.data, current)) throw new Error("the resource area has changed since the backup");
	const padded = paddedResourceImage(image), size = padded.length;
	if (await confirm({ start: RESOURCE_BASE, length: size, uid: backup.uid }) !== true)
		return { cancelled: true, written: [] };
	if (await io.uid() !== backup.uid || !equal(await io.read(RESOURCE_BASE, RESOURCE_AREA), current))
		throw new Error("radio or resource area changed after confirmation");
	const plan = resourceWritePlan(current, padded);
	await writeResourcePlan(io, plan, matchesResourceBytes, progress, size, phase);
	phase("readback");
	if (!equal(await io.read(RESOURCE_BASE, size), padded))
		throw new Error("resource image did not verify; keep the backup for recovery");
	return { cancelled: false, written: plan.map(({ addr }) => addr) };
}
