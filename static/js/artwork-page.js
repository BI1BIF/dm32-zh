// SPDX-License-Identifier: MIT
// Copyright (c) 2026 The RadioFoundry Authors
import { ART_WIDTH, ART_HEIGHT, artworkOffset, packArtwork, packGrayscale } from "./flasher/artwork.js?v=8723ed4ca7";

const root = document.querySelector("[data-artwork]");
const source = root.querySelector("[data-firmware]");
const output = root.querySelector("[data-download]");
const status = root.querySelector("[role=status]");
const flash = root.querySelector("[data-flash]");
const slots = Array.from(root.querySelectorAll("[data-slot]"));
const selections = [undefined, undefined];
let firmware;
let filename;

function announce(key) {
	status.textContent = root.dataset[key] || "";
}

function refresh() {
	output.disabled = !firmware || selections.every((item) => item === undefined);
}

source.addEventListener("change", async () => {
	const file = source.files[0];
	firmware = undefined;
	refresh();
	if (!file) return;
	try {
		const bytes = new Uint8Array(await file.arrayBuffer());
		if (source.files[0] !== file) return;
		artworkOffset(bytes);
		firmware = bytes;
		filename = file.name.replace(/\.bin$/i, "");
		announce("ready");
	} catch {
		if (source.files[0] === file) announce("badFirmware");
	}
	refresh();
});

for (const [slot, section] of slots.entries()) {
	const fileField = section.querySelector("input");
	const canvas = section.querySelector("canvas");
	const ctx = canvas.getContext("2d", { willReadFrequently: true });
	section.querySelector("button").addEventListener("click", () => {
		fileField.value = "";
		canvas.hidden = true;
		selections[slot] = null;
		announce("removed");
		refresh();
	});
	fileField.addEventListener("change", async () => {
		const file = fileField.files[0];
		if (!file) return;
		try {
			if (file.size > 20 * 1024 * 1024) throw new Error("artwork");
			const image = await createImageBitmap(file);
			try {
				if (fileField.files[0] !== file) return;
				const scale = Math.max(ART_WIDTH / image.width, ART_HEIGHT / image.height);
				const w = image.width * scale;
				const h = image.height * scale;
				ctx.fillStyle = "#000";
				ctx.fillRect(0, 0, ART_WIDTH, ART_HEIGHT);
				ctx.drawImage(image, (ART_WIDTH - w) / 2, (ART_HEIGHT - h) / 2, w, h);
				const rgba = ctx.getImageData(0, 0, ART_WIDTH, ART_HEIGHT);
				const packed = packGrayscale(rgba.data);
				for (let i = 0; i < rgba.data.length; i += 4) {
					const pixel = i / 4;
					const level = (packed[pixel >> 2] >> (6 - (pixel & 3) * 2)) & 3;
					const value = slot === 0 ? level * 85 : 16 + level * 13;
					rgba.data[i] = rgba.data[i + 1] = rgba.data[i + 2] = value;
				}
				ctx.putImageData(rgba, 0, 0);
				selections[slot] = packed;
				canvas.hidden = false;
				announce("ready");
			} finally {
				image.close();
			}
		} catch {
			if (fileField.files[0] === file) announce("badArtwork");
		}
		refresh();
	});
}

output.addEventListener("click", () => {
	if (!firmware) return;
	try {
		const data = packArtwork(firmware, selections);
		const url = URL.createObjectURL(new Blob([data], { type: "application/octet-stream" }));
		const download = document.createElement("a");
		download.href = url;
		download.download = `${filename}-artwork.bin`;
		download.click();
		setTimeout(() => URL.revokeObjectURL(url), 30000);
		flash.hidden = false;
		announce("packed");
	} catch {
		announce("badFirmware");
	}
});
