// SPDX-License-Identifier: MIT
// Copyright (c) 2026 The RadioFoundry Authors
// Plan a minimal reservation against a verified full data-flash backup, without modifying the radio.

import { equal, toHex, u32le } from "./bytes.js?v=ba91dcb749";
import { openBundle } from "./backup.js?v=ba91dcb749";

export const ARTWORK_BASE = 0xff0000, ARTWORK_AREA = 0x10000, ARTWORK_BANK = 8192;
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
export async function artworkStubIO(stub) {
	if (!stub.v6 || stub.v6.board !== 1 || stub.v6.flags !== 0 || stub.configured?.id !== 1 || stub.configured?.nand)
		throw new Error("the DM32 loader configuration is not confirmed");
	const jedec = await stub.checkId("q128");
	if (!/^[0-9a-f]{4}18$/i.test(jedec)) throw new Error("a 16 MB data flash is required");
	function check(addr, length) {
		if (!Number.isInteger(addr) || !Number.isInteger(length) || addr % 4096 || length <= 0 || length % 4096 ||
		    addr < ARTWORK_BASE || addr + length > ARTWORK_BASE + ARTWORK_AREA)
			throw new Error("outside the image storage area");
	}
	const address = (a) => Uint8Array.of(a >>> 16 & 255, a >>> 8 & 255, a & 255);
	const io = {
		uid: () => artworkDataUid(stub),
		async read(addr, length) {
			check(addr, length);
			return stub.dump("q128", addr, addr + length);
		},
		async erase(addr) {
			check(addr, 4096);
			await stub.writeCmd("q128", Uint8Array.of(0x20, ...address(addr)), "erase image sector", 3000);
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
export async function reserveArtworkBanks(io, file, confirm) {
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
