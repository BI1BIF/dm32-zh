// SPDX-License-Identifier: MIT
// Copyright (c) 2026 The RadioFoundry Authors
import { ArtworkError, ArtworkLink, drawArtworkPixels, inspectArtworkBanks, inspectArtworkCandidate, loadArtworkPixels } from "./flasher/artwork.js?v=c30925b861";
import { CABLES, Link, RFOUNDRY_USB, SerialStream, noDeviceChosen, serialApi, serialSupported } from "./flasher/link.js?v=c30925b861";
import { loadPresetPixels, normalizeCallsign } from "./flasher/artwork-presets.js?v=c30925b861";

const root = document.querySelector("[data-artwork]");
const status = root.querySelector("[role=status]");
const connect = root.querySelector("[data-connect]");
const disconnect = root.querySelector("[data-disconnect]");
const read = root.querySelector("[data-read]");
const inspect = root.querySelector("[data-inspect]");
const candidate = root.querySelector("[data-inspect-candidate]");
const legacyWallpaper = root.querySelector("[data-wallpaper-legacy]");
const legacyBoot = root.querySelector("[data-boot-legacy]");
const cards = Array.from(root.querySelectorAll("[data-slot]"), (section) => ({
	file: section.querySelector('input[type="file"]'),
	preset: section.querySelector("[data-preset]"),
	callsign: section.querySelector("[data-callsign]"),
	canvas: section.querySelector("canvas"),
	empty: section.querySelector("[data-empty]"),
	state: section.querySelector("[data-state]"),
	write: section.querySelector("[data-write]"),
	clear: section.querySelector("[data-clear]"),
	current: undefined,
	draft: null,
	revision: 0,
	preparing: false,
}));
let stream, artwork, busy = false, connectionLost = false;
const supported = serialSupported();

function announce(key, error = false) {
	status.textContent = root.dataset[key] || "";
	status.classList.toggle("artwork-error", error);
}

function refresh() {
	connect.hidden = !!artwork;
	connect.disabled = busy || cards.some((card) => card.preparing) || !supported;
	disconnect.hidden = !artwork;
	disconnect.disabled = busy;
	read.disabled = busy || !artwork;
	inspect.disabled = busy || !artwork;
	candidate.disabled = busy || !artwork;
	legacyWallpaper.hidden = !artwork || artwork.colorWallpaper;
	legacyBoot.hidden = !artwork || artwork.colorBoot;
	for (const card of cards) {
		card.file.disabled = busy || !artwork;
		card.preset.disabled = busy;
		card.callsign.disabled = busy || !card.preset.value;
		card.write.disabled = busy || card.preparing || !artwork || !card.draft;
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
		card.revision++;
		card.preparing = false;
		card.preset.value = "";
		card.current = undefined;
		card.draft = null;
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
		const result = await work();
		announce(connectionLost ? "disconnected" : success);
		if (!connectionLost && typeof result === "string") status.textContent += ` ${result}`;
	} catch (error) {
		if (connectionLost || stream?.lost) {
			try { await close(); } catch { /* port already removed */ }
			announce("disconnected", true);
		} else if (noDeviceChosen(error)) {
			announce("idle");
		} else {
			announce(error instanceof ArtworkError ? error.code : fallback, true);
			if (Number.isInteger(error?.artworkOperation)) {
				const result = Number.isInteger(error.status) ? error.status : error instanceof ArtworkError ? "VERIFY" :
					/^no answer to command/.test(error.message) ? "NO-REPLY" : "ERROR";
				status.textContent += ` [ART ${error.artworkOperation}/${result}]`;
			}
		}
	} finally {
		busy = false;
		refresh();
	}
}

async function readAll(link, keepPresets = false) {
	// Update the preview only after both slots were successfully read.
	const images = [await link.read(0), await link.read(1)];
	if (connectionLost) return;
	for (const [slot, card] of cards.entries()) {
		card.current = images[slot];
		card.draft = null;
		card.revision++;
		card.preparing = false;
		if (keepPresets && card.preset.value) {
			card.draft = await loadPresetPixels(card.preset.value, card.callsign.value, {
				wallpaper: slot === 1 && link.colorWallpaper, colorBoot: slot === 0 && link.colorBoot,
			});
		} else card.preset.value = "";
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
		try {
			await readAll(connected, true);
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
inspect.addEventListener("click", () => run(async () => {
	const banks = await inspectArtworkBanks(artwork.link);
	return `${root.dataset.storageBoot}: ${banks[0]} · ${root.dataset.storageHome}: ${banks[1]}`;
}, "storageChecking", "storageChecked", "storageCheckFailed"));
candidate.addEventListener("click", () => run(async () => {
	const result = await inspectArtworkCandidate(artwork.link);
	return `${root.dataset.candidateBanks}: ${result.banks} · ${root.dataset.nativeHeader}: ${result.native}`;
}, "storageChecking", "candidateChecked", "storageCheckFailed"));

for (const [slot, card] of cards.entries()) {
	const preparePreset = async () => {
		const revision = ++card.revision;
		card.callsign.value = normalizeCallsign(card.callsign.value);
		card.draft = null;
		card.preparing = !!card.preset.value;
		preview(slot);
		refresh();
		if (!card.preset.value) return;
		announce("preparing");
		try {
			const pixels = await loadPresetPixels(card.preset.value, card.callsign.value, {
				wallpaper: slot === 1 && (artwork?.colorWallpaper ?? true),
				colorBoot: slot === 0 && (artwork?.colorBoot ?? true),
			});
			if (revision !== card.revision) return;
			card.draft = pixels;
			announce("ready");
		} catch {
			if (revision !== card.revision) return;
			announce("badArtwork", true);
		} finally {
			if (revision === card.revision) {
				card.preparing = false;
				preview(slot);
				refresh();
			}
		}
	};
	card.preset.addEventListener("change", preparePreset);
	card.callsign.addEventListener("input", preparePreset);
	card.file.addEventListener("change", () => {
		const file = card.file.files[0];
		if (!file) return;
		card.revision++;
		card.preparing = false;
		card.preset.value = "";
		run(async () => {
			try {
				const pixels = await loadArtworkPixels(file, {
					wallpaper: slot === 1 && artwork.colorWallpaper, colorBoot: slot === 0 && artwork.colorBoot,
				});
				if (connectionLost) return;
				card.draft = pixels;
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
		card.revision++;
		card.preset.value = "";
		card.current = card.draft = null;
		preview(slot);
	}, "writing", "removed", "writeFailed"));
	preview(slot);
}
announce(supported ? "idle" : "noSerial");
refresh();
