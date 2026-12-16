// SPDX-License-Identifier: MIT
// Copyright (c) 2026 The RadioFoundry Authors
import { CABLES, Link, RFOUNDRY_USB, SerialStream, serialApi, serialSupported, noDeviceChosen } from "./flasher/link.js?v=6c4f71691d";
import { SoundLink, soundFailureKey, SOUND_LIMITS, SOUND_RATE, encodeSound, decodeSound, soundWav } from "./flasher/sound-profile.js?v=6c4f71691d";
import { SOUND_PRESETS, soundPreset } from "./flasher/sound-presets.js?v=6c4f71691d";

const root = document.querySelector("[data-sounds]"), text = JSON.parse(root.querySelector("[data-sound-text]").textContent);
const q = name => root.querySelector("[data-" + name + "]");
const drafts = [null, null, null], saved = [null, null, null], sources = [null, null, null];
const selected = [null, null, null], routes = [2, 2, 2], levels = [80, 80, 80];
const versions = [0, 0, 0], starts = [0, 0, 0], lengths = [3000, 200, 800];
let event = 0, stream, device, busy = false, preparing = false, audioURL = "", originalURL = "", generation = 0;
const t = key => text["sounds." + key];
function status(message) { q("status").textContent = message; }
function download(name, blob) {
	const url = URL.createObjectURL(blob), a = document.createElement("a");
	a.href = url; a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(url), 2000);
}
function profile(values) { return new Blob([JSON.stringify({ format: "RadioFoundrySounds", version: 1, sounds: values.map(b => b ? Array.from(b) : null) })], { type: "application/json" }); }
function render() {
	q("connect").hidden = !!device; q("disconnect").hidden = !device;
	q("connect").disabled = busy || !serialSupported(); q("disconnect").disabled = busy;
	q("backup").disabled = busy || !device;
	q("prepare").disabled = busy;
	q("write").disabled = busy || preparing || !device || !drafts[event];
	q("clear").disabled = busy || !device || !saved[event];
	q("download").disabled = busy || preparing || !drafts[event];
	for (const element of root.querySelectorAll("[data-role], [data-preset], [data-file], [data-route], [data-level], [data-start], [data-duration], [data-import]"))
		element.disabled = busy;
	q("start").value = starts[event]; q("duration").value = lengths[event];
	q("duration").max = SOUND_LIMITS[event];
	q("start").disabled = q("duration").disabled = busy || !sources[event];
	q("route").disabled = busy || event === 0 || (!sources[event] && !drafts[event]);
	q("level").disabled = busy || (!sources[event] && !drafts[event]);
	q("route").value = String(event === 0 ? 2 : routes[event]); q("level").value = String(levels[event]);
	q("limit").textContent = t("limit").replace("{ms}", SOUND_LIMITS[event]);
	q("volume").textContent = q("level").value + "%";
	for (const button of root.querySelectorAll("[data-preset]")) button.setAttribute("aria-pressed", String(button.dataset.preset === selected[event]));
	for (const tab of root.querySelectorAll("[data-role]")) tab.setAttribute("aria-selected", String(Number(tab.dataset.role) === event));
}
function setPreview() {
	q("converted").pause(); q("original").pause();
	if (audioURL) URL.revokeObjectURL(audioURL);
	audioURL = "";
	if (drafts[event]) {
		audioURL = URL.createObjectURL(new Blob([soundWav(drafts[event], event)], { type: "audio/wav" }));
		q("converted").src = audioURL;
		const p = decodeSound(drafts[event], event);
		routes[event] = p.route; levels[event] = p.level;
		if (!sources[event]) { starts[event] = 0; lengths[event] = p.ms; }
		q("result").textContent = t("ready").replace("{ms}", p.ms).replace("{bytes}", drafts[event].length);
	} else {
		q("converted").removeAttribute("src"); q("converted").load(); q("result").textContent = t("empty");
	}
	if (originalURL) URL.revokeObjectURL(originalURL);
	originalURL = "";
	if (sources[event]?.file) { originalURL = URL.createObjectURL(sources[event].file); q("original").src = originalURL; }
	else { q("original").removeAttribute("src"); q("original").load(); }
	drawWave(); render();
}
function drawWave() {
	const canvas = q("wave"), c = canvas.getContext("2d"), src = sources[event];
	c.clearRect(0, 0, canvas.width, canvas.height); c.fillStyle = "#132c32"; c.fillRect(0, 0, canvas.width, canvas.height);
	if (!src) return;
	const from = starts[event] / src.duration * canvas.width, width = lengths[event] / 1000 / src.duration * canvas.width;
	c.fillStyle = "#255a58"; c.fillRect(from, 0, width, canvas.height);
	c.strokeStyle = "#83dfc2"; c.beginPath();
	for (let x = 0; x < canvas.width; x++) {
		let min = 0, max = 0;
		for (let i = Math.floor(x * src.data.length / canvas.width), end = Math.max(i + 1, Math.floor((x + 1) * src.data.length / canvas.width)); i < end; i++) {
			const v = src.data[i] || 0; min = Math.min(min, v); max = Math.max(max, v);
		}
		c.moveTo(x, canvas.height / 2 * (1 - max)); c.lineTo(x, canvas.height / 2 * (1 - min));
	}
	c.stroke();
}
async function prepare() {
	const role = event, version = ++versions[role], src = sources[role];
	const start = Number(q("start").value), ms = Number(q("duration").value);
	const route = role === 0 ? 2 : Number(q("route").value), level = Number(q("level").value);
	if (!src) return;
	starts[role] = start; lengths[role] = ms; routes[role] = route; levels[role] = level;
	preparing = true; drafts[role] = null; q("result").textContent = t("converting"); render();
	try {
		if (!Number.isFinite(start) || !Number.isInteger(ms) || start < 0 || ms < 20 || ms > SOUND_LIMITS[role] ||
		    start + ms / 1000 > src.duration + 0.001) throw new Error(t("crop_error"));
		starts[role] = start; lengths[role] = ms;
		const context = new OfflineAudioContext(1, ms * 8, SOUND_RATE);
		const first = Math.round(start * src.rate), count = Math.min(src.data.length - first, Math.round(ms * src.rate / 1000));
		const input = context.createBuffer(1, count, src.rate); input.copyToChannel(src.data.slice(first, first + count), 0);
		const node = context.createBufferSource(); node.buffer = input; node.connect(context.destination); node.start();
		const rendered = await context.startRendering(), samples = rendered.getChannelData(0).slice();
		for (let i = 0; i < 16; i++) { samples[i] *= i / 16; samples[samples.length - 1 - i] *= i / 16; }
		const data = encodeSound(samples, role, { route, level });
		if (version !== versions[role]) return;
		drafts[role] = data;
		status(device ? t("connected") : t("offline"));
	} catch (error) {
		if (version === versions[role]) status(error.message || t("failed"));
	} finally {
		if (version === versions[role] && role === event) { preparing = false; setPreview(); }
	}
}
for (const preset of SOUND_PRESETS) {
	const button = document.createElement("button"); button.type = "button"; button.className = "btn sound-preset";
	button.dataset.preset = preset.id; button.textContent = t("preset." + preset.id);
	button.addEventListener("click", async () => {
		selected[event] = preset.id;
		const samples = soundPreset(preset.id, event);
		sources[event] = { data: samples, rate: SOUND_RATE, duration: samples.length / SOUND_RATE };
		starts[event] = 0; lengths[event] = samples.length / 8; render(); await prepare();
	});
	q("presets").append(button);
}
for (const button of root.querySelectorAll("[data-role]")) button.addEventListener("click", () => {
	versions[event]++; preparing = false; event = Number(button.dataset.role); setPreview();
});
for (const button of root.querySelectorAll("[data-role]")) button.addEventListener("keydown", key => {
	const step = key.key === "ArrowRight" ? 1 : key.key === "ArrowLeft" ? -1 : 0;
	const next = key.key === "Home" ? 0 : key.key === "End" ? 2 : step ? (event + step + 3) % 3 : null;
	if (next === null) return;
	key.preventDefault();
	const target = root.querySelector('[data-role="' + next + '"]'); target.click(); target.focus();
});
q("file").addEventListener("change", async () => {
	const role = event, file = q("file").files?.[0], revision = ++versions[role];
	q("file").value = "";
	if (!file) return;
	drafts[role] = null; sources[role] = null; selected[role] = null; preparing = true; setPreview(); status(t("converting"));
	try {
		if (file.size > 20 * 1024 * 1024) throw new Error(t("file_large"));
		const context = new (window.AudioContext || window.webkitAudioContext)();
		let buffer;
		try { buffer = await context.decodeAudioData(await file.arrayBuffer()); }
		catch { throw new Error(t("decode_failed")); }
		finally { await context.close(); }
		if (revision !== versions[role]) return;
		if (!buffer.length || buffer.duration > 120) throw new Error(t("file_long"));
		const data = new Float32Array(buffer.length);
		for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
			const values = buffer.getChannelData(channel);
			for (let i = 0; i < data.length; i++) data[i] += values[i] / buffer.numberOfChannels;
		}
		sources[role] = { data, rate: buffer.sampleRate, duration: buffer.duration, file };
		starts[role] = 0; lengths[role] = Math.min(SOUND_LIMITS[role], Math.floor(buffer.duration * 1000));
		render(); await prepare(); status(device ? t("connected") : t("offline"));
	} catch (error) {
		if (revision === versions[role]) { preparing = false; status(error.message || t("decode_failed")); setPreview(); }
	}
});
for (const name of ["start", "duration", "level", "route"]) q(name).addEventListener("input", () => {
	if (name === "level") q("volume").textContent = q("level").value + "%";
	if (!sources[event]) return;
	// Invalidate before blur/change, while the user is still typing.
	versions[event]++; preparing = true; drafts[event] = null;
	q("write").disabled = q("download").disabled = true;
	q("converted").pause(); q("converted").removeAttribute("src"); q("converted").load();
	if (audioURL) URL.revokeObjectURL(audioURL);
	audioURL = ""; q("result").textContent = t("converting");
});
for (const name of ["start", "duration", "level", "route"]) q(name).addEventListener("change", async () => {
	if (sources[event]) await prepare();
	else if (drafts[event]) {
		const data = drafts[event].slice(); data[8] = event === 0 ? 2 : Number(q("route").value); data[9] = Number(q("level").value);
		decodeSound(data, event); drafts[event] = data; setPreview();
	}
});
async function run(operation) {
	if (busy) return; busy = true; render();
	try { await operation(); } catch (error) { if (!noDeviceChosen(error)) status(t(soundFailureKey(error)) + " " + (error.message || "")); }
	finally { busy = false; render(); }
}
q("connect").addEventListener("click", () => run(async () => {
	const port = await serialApi().requestPort({ filters: [RFOUNDRY_USB, ...CABLES] });
	const current = ++generation; stream = await SerialStream.open(port);
	try {
		const link = new Link(stream, { timeout: 2500 }), version = await link.version();
		if (!root.dataset.boards.toLowerCase().split("|").includes(version.board?.toLowerCase())) throw new Error(t("wrong_radio"));
		if (version.custom_sounds_api !== "1") throw new Error(t("old_firmware"));
		const candidate = new SoundLink(link), assets = [];
		for (const role of [0, 1, 2]) assets.push(await candidate.read(role));
		if (current !== generation) return;
		device = candidate; assets.forEach((data, i) => { saved[i] = data; if (!drafts[i]) drafts[i] = data?.slice() || null; });
		port.addEventListener?.("disconnect", () => { generation++; device = null; stream = null; status(t("disconnected")); render(); });
		status(t("connected")); setPreview();
	} catch (error) { await stream?.close().catch(() => {}); stream = null; throw error; }
}));
q("disconnect").addEventListener("click", () => run(async () => { generation++; await stream?.close(); device = null; stream = null; status(t("disconnected")); }));
q("write").addEventListener("click", () => run(async () => {
	const role = event, data = drafts[role]?.slice(), session = generation;
	if (!data || preparing || !device) return;
	status(t("writing")); q("progress").hidden = false;
	try {
		await device.write(role, data, (n, total) => { q("progress").value = n / total * 90; });
		if (session !== generation) throw new Error(t("disconnected"));
		saved[role] = data; q("progress").value = 100; status(t("written"));
	} finally { q("progress").hidden = true; }
}));
q("clear").addEventListener("click", () => run(async () => { await device.clear(event); saved[event] = null; status(t("cleared")); }));
q("backup").addEventListener("click", () => download("RadioFoundry-sounds-backup.json", profile(saved)));
q("download").addEventListener("click", () => download("RadioFoundry-sound-" + event + ".wav", new Blob([soundWav(drafts[event], event)], { type: "audio/wav" })));
q("import").addEventListener("change", () => run(async () => {
	const file = q("import").files?.[0]; q("import").value = ""; if (!file) return;
	if (file.size > 512000) throw new Error(t("invalid_profile"));
	const p = JSON.parse(await file.text());
	if (p.format !== "RadioFoundrySounds" || p.version !== 1 || !Array.isArray(p.sounds) || p.sounds.length !== 3) throw new Error(t("invalid_profile"));
	const data = p.sounds.map((a, i) => {
		if (a === null) return null;
		if (!Array.isArray(a) || a.some(v => !Number.isInteger(v) || v < 0 || v > 255)) throw new Error(t("invalid_profile"));
		const bytes = Uint8Array.from(a); decodeSound(bytes, i); return bytes;
	});
	for (let i = 0; i < 3; i++) { versions[i]++; drafts[i] = data[i]; sources[i] = null; selected[i] = null; }
	preparing = false; status(t("imported")); setPreview();
}));
if (!serialSupported()) status(t("no_serial"));
setPreview();

q("prepare").addEventListener("click", () => run(async () => {
	if (drafts.some(Boolean)) download("RadioFoundry-pending-sounds.json", profile(drafts));
	generation++; await stream?.close(); stream = null; device = null;
	location.href = new URL("../flash/index.html#prepare-sounds", location.href).href;
}));
