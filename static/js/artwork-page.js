// SPDX-License-Identifier: MIT
// Copyright (c) 2026 The RadioFoundry Authors
import { ArtworkError, ArtworkLink, drawArtworkPixels, inspectArtworkBanks, inspectArtworkCandidate, loadArtworkPixels } from "./flasher/artwork.js?v=d0d4c70cee";
import { CABLES, Link, RFOUNDRY_USB, SerialStream, noDeviceChosen, serialApi, serialSupported } from "./flasher/link.js?v=d0d4c70cee";
import { loadPresetPixels, normalizeCallsign } from "./flasher/artwork-presets.js?v=d0d4c70cee";

const root = document.querySelector("[data-artwork]");
const status = root.querySelector("[role=status]");
const connect = root.querySelector("[data-connect]");
const disconnect = root.querySelector("[data-disconnect]");
const read = root.querySelector("[data-read]");
const inspect = root.querySelector("[data-inspect]");
const candidate = root.querySelector("[data-inspect-candidate]");
const legacyWallpaper = root.querySelector("[data-wallpaper-legacy]");
const legacyBoot = root.querySelector("[data-boot-legacy]");
const tabs = Array.from(root.querySelectorAll("[data-slot-tab]"));
const panels = Array.from(root.querySelectorAll("[data-slot]"));
const caseButtons = root.querySelectorAll("[data-case]");
const cards = panels.map((section) => ({
	file: section.querySelector('input[type="file"]'),
	choose: section.querySelector("[data-choose]"),
	presets: section.querySelector("[data-presets]"),
	gallery: section.querySelector("[data-gallery]"),
	presetButtons: section.querySelectorAll("[data-preset]"),
	presetControls: section.querySelector("[data-preset-controls]"),
	discard: section.querySelector("[data-discard-preview]"),
	callsign: section.querySelector("[data-callsign]"),
	canvas: section.querySelector("canvas"),
	state: section.querySelector("[data-state]"),
	write: section.querySelector("[data-write]"),
	clear: section.querySelector("[data-clear]"),
	current: undefined,
	source: null,
	draft: null,
	revision: 0,
	preparing: false,
}));
let stream, artwork, busy = false, connectionLost = false;
const supported = serialSupported();

function showSlot(slot) {
	for (const [index, tab] of tabs.entries()) {
		const selected = index === slot;
		tab.setAttribute("aria-selected", String(selected));
		tab.tabIndex = selected ? 0 : -1;
		panels[index].hidden = !selected;
	}
}

for (const [slot, tab] of tabs.entries()) {
	tab.addEventListener("click", () => showSlot(slot));
	tab.addEventListener("keydown", (event) => {
		let next;
		switch (event.key) {
			case "ArrowRight": next = (slot + 1) % tabs.length; break;
			case "ArrowLeft": next = (slot + tabs.length - 1) % tabs.length; break;
			case "Home": next = 0; break;
			case "End": next = tabs.length - 1; break;
			default: return;
		}
		event.preventDefault();
		showSlot(next);
		tabs[next].focus();
	});
}

for (const button of caseButtons) {
	button.addEventListener("click", () => {
		root.dataset.shell = button.dataset.case;
		for (const choice of caseButtons) {
			choice.setAttribute("aria-pressed", String(choice.dataset.case === root.dataset.shell));
		}
	});
}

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
		const hasPreset = typeof card.source === "string";
		card.choose.disabled = card.presets.disabled = busy;
		for (const button of card.presetButtons) {
			button.disabled = busy;
			button.setAttribute("aria-pressed", String(button.dataset.preset === card.source));
		}
		card.presetControls.hidden = !hasPreset;
		card.callsign.disabled = busy || !hasPreset;
		card.discard.hidden = !card.source;
		card.discard.disabled = busy;
		card.write.disabled = busy || card.preparing || !artwork || !card.draft;
		card.clear.disabled = busy || !artwork || !card.current;
	}
}

function preview(slot) {
	const card = cards[slot];
	const pixels = card.draft || card.current;
	card.canvas.hidden = !pixels;
	const label = card.preparing ? "preparing" : card.draft ? "pending" : card.current ? "onRadio" :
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
		card.source = null;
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

function loadDraft(slot, card, link = artwork) {
	const options = {
		wallpaper: slot === 1 && (link?.colorWallpaper ?? true),
		colorBoot: slot === 0 && (link?.colorBoot ?? true),
	};
	return typeof card.source === "string"
		? loadPresetPixels(card.source, card.callsign.value, options)
		: loadArtworkPixels(card.source, options);
}

async function readAll(link, keepDrafts = false) {
	// Update the preview only after both slots were successfully read.
	const images = [await link.read(0), await link.read(1)];
	if (connectionLost) return;
	for (const [slot, card] of cards.entries()) {
		if (!keepDrafts || !card.draft) card.source = null;
		card.current = images[slot];
		card.draft = null;
		card.revision++;
		card.preparing = false;
		if (card.source) {
			const pixels = await loadDraft(slot, card, link);
			if (connectionLost) return;
			card.draft = pixels;
		}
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
	const showGallery = (open) => {
		card.gallery.hidden = !open;
		card.presets.setAttribute("aria-expanded", String(open));
	};
	const prepare = async () => {
		const revision = ++card.revision;
		card.callsign.value = normalizeCallsign(card.callsign.value);
		card.draft = null;
		card.preparing = true;
		preview(slot);
		refresh();
		announce("preparing");
		try {
			const pixels = await loadDraft(slot, card);
			if (revision !== card.revision) return;
			card.draft = pixels;
			if (!busy) announce(artwork ? "ready" : "readyOffline");
		} catch {
			if (revision !== card.revision) return;
			if (!busy) announce("badArtwork", true);
		} finally {
			if (revision === card.revision) {
				card.preparing = false;
				preview(slot);
				refresh();
			}
		}
	};
	card.presets.addEventListener("click", () => showGallery(card.gallery.hidden));
	for (const button of card.presetButtons) {
		button.addEventListener("click", () => {
			card.source = button.dataset.preset;
			prepare();
		});
	}
	card.callsign.addEventListener("input", prepare);
	card.choose.addEventListener("click", () => card.file.click());
	card.file.addEventListener("change", () => {
		const file = card.file.files[0];
		if (!file) return;
		card.file.value = "";
		card.source = file;
		prepare();
	});
	card.discard.addEventListener("click", () => {
		card.revision++;
		card.preparing = false;
		card.source = card.draft = null;
		preview(slot);
		refresh();
		card.presets.focus();
		announce(artwork ? "connected" : supported ? "idle" : "noSerial");
	});
	card.write.addEventListener("click", () => run(async () => {
		const pixels = await artwork.write(slot, card.draft);
		if (connectionLost) return;
		card.current = pixels;
		card.source = null;
		card.draft = null;
		preview(slot);
	}, "writing", slot === 0 ? "bootSaved" : "wallSaved", "writeFailed"));
	card.clear.addEventListener("click", () => run(async () => {
		await artwork.clear(slot);
		if (connectionLost) return;
		card.revision++;
		card.source = null;
		card.current = card.draft = null;
		preview(slot);
	}, "writing", "removed", "writeFailed"));
	preview(slot);
}
announce(supported ? "idle" : "noSerial");
refresh();
