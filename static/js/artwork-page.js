// SPDX-License-Identifier: MIT
// Copyright (c) 2026 The RadioFoundry Authors
import { ART_BOOT_BYTES, ART_BYTES, ART_COLOR_BYTES, ArtworkError, ArtworkLink, drawArtworkPixels, loadArtworkPixels } from "./flasher/artwork.js?v=54d226b4f3";
import { CABLES, Link, RFOUNDRY_USB, SerialStream, noDeviceChosen, serialApi, serialSupported } from "./flasher/link.js?v=54d226b4f3";

const root = document.querySelector("[data-artwork]");
const status = root.querySelector("[role=status]");
const connect = root.querySelector("[data-connect]");
const disconnect = root.querySelector("[data-disconnect]");
const read = root.querySelector("[data-read]");
const legacyWallpaper = root.querySelector("[data-wallpaper-legacy]");
const legacyBoot = root.querySelector("[data-boot-legacy]");
const cards = Array.from(root.querySelectorAll("[data-slot]"), (section) => ({
	file: section.querySelector("input"),
	canvas: section.querySelector("canvas"),
	empty: section.querySelector("[data-empty]"),
	state: section.querySelector("[data-state]"),
	write: section.querySelector("[data-write]"),
	clear: section.querySelector("[data-clear]"),
	current: undefined,
	draft: null,
}));
let stream, artwork, busy = false, connectionLost = false;
const supported = serialSupported();

function announce(key, error = false) {
	status.textContent = root.dataset[key] || "";
	status.classList.toggle("artwork-error", error);
}

function refresh() {
	connect.hidden = !!artwork;
	connect.disabled = busy || !supported;
	disconnect.hidden = !artwork;
	disconnect.disabled = busy;
	read.disabled = busy || !artwork;
	legacyWallpaper.hidden = !artwork || artwork.colorWallpaper;
	legacyBoot.hidden = !artwork || artwork.colorBoot;
	for (const card of cards) {
		card.file.disabled = busy || !artwork;
		card.write.disabled = busy || !artwork || !card.draft;
		card.clear.disabled = busy || !artwork || !card.current;
	}
}

function preview(slot) {
	const card = cards[slot];
	const pixels = card.draft || card.current;
	card.canvas.hidden = !pixels;
	card.empty.hidden = !!pixels;
	const label = card.draft ? "pending" : card.current ? "onRadio" :
		card.current === null ? "defaultImage" : "unread";
	card.state.textContent = root.dataset[label];
	if (!pixels) return;
	drawArtworkPixels(card.canvas, pixels, slot !== 0);
}

async function close() {
	const previous = stream;
	stream = artwork = null;
	for (const [slot, card] of cards.entries()) {
		card.current = undefined;
		preview(slot);
	}
	if (!previous) return;
	previous.port?.removeEventListener?.("disconnect", unplugged);
	await previous.close();
}

async function unplugged() {
	connectionLost = true;
	try { await close(); } catch { /* port already removed */ }
	announce("disconnected");
	refresh();
}

async function run(work, working, success, fallback) {
	if (busy) return;
	busy = true;
	connectionLost = false;
	refresh();
	announce(working);
	try {
		await work();
		announce(connectionLost ? "disconnected" : success);
	} catch (error) {
		if (connectionLost || stream?.lost) {
			try { await close(); } catch { /* port already removed */ }
			announce("disconnected", true);
		} else if (noDeviceChosen(error)) {
			announce("idle");
		} else {
			announce(error instanceof ArtworkError ? error.code : fallback, true);
		}
	} finally {
		busy = false;
		refresh();
	}
}

async function readAll(link) {
	// Update the preview only after both slots were successfully read.
	const images = [await link.read(0), await link.read(1)];
	if (connectionLost) return;
	for (const [slot, card] of cards.entries()) {
		card.current = images[slot];
		preview(slot);
	}
}

connect.addEventListener("click", () => run(async () => {
	const port = await serialApi().requestPort({ filters: [RFOUNDRY_USB, ...CABLES] });
	stream = await SerialStream.open(port);
	try {
		const link = new Link(stream, { timeout: 2500 });
		const version = await link.version();
		const names = root.dataset.boardNames.split("|").map((name) => name.toLowerCase());
		if (!names.includes(version.board?.toLowerCase())) throw new ArtworkError("wrongRadio");
		if (!["1", "2", "3"].includes(version.artwork_api)) throw new ArtworkError("oldFirmware");
		const connected = new ArtworkLink(link, { colorWallpaper: version.artwork_api !== "1", colorBoot: version.artwork_api === "3" });
		const draftSizes = [connected.colorBoot ? ART_BOOT_BYTES : ART_BYTES, connected.colorWallpaper ? ART_COLOR_BYTES : ART_BYTES];
		for (const [slot, card] of cards.entries()) {
			if (card.draft && card.draft.length !== draftSizes[slot]) card.draft = null;
		}
		try {
			await readAll(connected);
		} catch (error) {
			if (error.status === 4) throw new ArtworkError("storageUnavailable");
			throw error;
		}
		artwork = connected;
		port.addEventListener?.("disconnect", unplugged);
	} catch (error) {
		try { await close(); } catch { /* preserve cause */ }
		throw error;
	}
}, "connecting", "connected", "connectFailed"));

disconnect.addEventListener("click", () => run(close, "disconnecting", "disconnected", "disconnectFailed"));
read.addEventListener("click", () => run(() => readAll(artwork), "reading", "readDone", "readFailed"));

for (const [slot, card] of cards.entries()) {
	card.file.addEventListener("change", () => {
		const file = card.file.files[0];
		if (!file) return;
		run(async () => {
			try {
				card.draft = await loadArtworkPixels(file, {
					wallpaper: slot === 1 && artwork.colorWallpaper, colorBoot: slot === 0 && artwork.colorBoot,
				});
				preview(slot);
			} finally {
				card.file.value = "";
			}
		}, "preparing", "ready", "badArtwork");
	});
	card.write.addEventListener("click", () => run(async () => {
		const pixels = await artwork.write(slot, card.draft);
		if (connectionLost) return;
		card.current = pixels;
		card.draft = null;
		preview(slot);
	}, "writing", slot === 0 ? "bootSaved" : "wallSaved", "writeFailed"));
	card.clear.addEventListener("click", () => run(async () => {
		await artwork.clear(slot);
		if (connectionLost) return;
		card.current = card.draft = null;
		preview(slot);
	}, "writing", "removed", "writeFailed"));
	preview(slot);
}
announce(supported ? "idle" : "noSerial");
refresh();
