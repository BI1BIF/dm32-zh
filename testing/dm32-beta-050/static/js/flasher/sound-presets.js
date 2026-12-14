// SPDX-License-Identifier: MIT
// Copyright (c) 2026 The RadioFoundry Authors
// Original synthesized tones. No manufacturer recordings are bundled.
import { SOUND_RATE } from "./sound-profile.js?v=68bce71a71";
export const SOUND_PRESETS = Object.freeze([
	{ id: "single", pitches: [1600] },
	{ id: "double", pitches: [1600, 0, 1600] },
	{ id: "rise", pitches: [880, 1170, 1560] },
	{ id: "fall", pitches: [1560, 1170, 880] },
	{ id: "chime", pitches: [1040, 1320, 1760, 1320] },
	{ id: "digital", pitches: [1800, 0, 1400, 0, 1800] },
	{ id: "welcome", pitches: [660, 880, 1100, 1320] },
	{ id: "soft", pitches: [880, 0, 660] },
]);
export function soundPreset(id, event) {
	const preset = SOUND_PRESETS.find(p => p.id === id);
	if (!preset || !Number.isInteger(event) || event < 0 || event > 2) throw new RangeError("sound preset");
	const count = [7200, 960, 4000][event], samples = new Float32Array(count);
	for (let i = 0; i < count; i++) {
		const step = Math.min(preset.pitches.length - 1, Math.floor(i * preset.pitches.length / count));
		const start = Math.ceil(step * count / preset.pitches.length), end = Math.ceil((step + 1) * count / preset.pitches.length);
		const gain = Math.min(1, (i - start) / 24, (end - i - 1) / 24);
		samples[i] = preset.pitches[step] ? Math.sin(2 * Math.PI * preset.pitches[step] * (i - start) / SOUND_RATE) * 0.5 * Math.max(0, gain) : 0;
	}
	return samples;
}
