// SPDX-License-Identifier: MIT
// Copyright (c) 2026 The RadioFoundry Authors
import { ArtworkError, loadArtworkPixels } from "./artwork.js?v=e1e8498ae0";

export const ARTWORK_PRESETS = ["signal", "summit", "orbit", "ink", "retro", "tide", "palace", "jade", "porcelain"];
export const normalizeCallsign = (value) => String(value).toUpperCase().replace(/[^A-Z0-9/-]/g, "").slice(0, 16);

export async function loadPresetPixels(id, callsign, options = {}) {
	if (!ARTWORK_PRESETS.includes(id)) throw new ArtworkError("badArtwork");
	const url = new URL(`../../img/artwork-presets/${id}.png`, import.meta.url);
	const response = await fetch(url);
	if (!response.ok) throw new ArtworkError("badArtwork");
	return loadArtworkPixels(await response.blob(), { ...options, callsign: normalizeCallsign(callsign) });
}
