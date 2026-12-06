// SPDX-License-Identifier: MIT
// Copyright (c) 2026 The RadioFoundry Authors
// Digital voice channel tags (docs/spec/digital-voice-tx.md).
import { grow } from "./modebytes.js?v=2bc6339dc4";

const WIDTH = 10, BYTES = 2 + 2 * WIDTH;
const field = (p, key) => String(p?.[key] ?? "").trim().toUpperCase();

function dvKind(id, label, max, chars) {
	const m17 = id === 8, dstar = id === 7;
	const valid = new RegExp(`^[A-Z0-9][${chars}]{0,${max - 1}}$`);
	const newParams = () => ({ source: "", destination: "", ...(m17 ? { can: 0 } : {}), ...(dstar ? { rpt1: "", rpt2: "" } : {}) });
	const readCall = (b, at) => String.fromCharCode(...b.subarray(at, at + WIDTH)).split("\0", 1)[0];
	return {
		id, label, feature: "DV_TX", ownFreqs: true, defaultTx: true, recordFields: [], callsignFields: true,
		newParams,
		decode(b) {
			if (b?.length < BYTES || b?.[0] !== 1) return newParams();
			const route = (at) => b.length >= at + 8 ? String.fromCharCode(...b.subarray(at, at + 8)).split("\0", 1)[0] : "";
			return { source: readCall(b, 2), destination: readCall(b, 2 + WIDTH), ...(m17 ? { can: b[1] } : {}),
				...(dstar ? { rpt1: route(BYTES), rpt2: route(BYTES + 8) } : {}) };
		},
		encode(p, prev) {
			const size = dstar ? BYTES + 16 : BYTES;
			const b = grow(prev, size);
			b.fill(0, 0, size);
			b[0] = 1;
			if (m17) b[1] = p.can;
			for (const [i, key] of ["source", "destination"].entries())
				for (const [j, letter] of Array.from(field(p, key).slice(0, WIDTH)).entries())
					b[2 + i * WIDTH + j] = letter.charCodeAt(0);
			if (dstar) for (const [i, key] of ["rpt1", "rpt2"].entries())
				for (const [j, letter] of Array.from(field(p, key).slice(0, 8)).entries()) b[BYTES + i * 8 + j] = letter.charCodeAt(0);
			return b;
		},
		fields: () => [
			{ key: "source", label: "editor.dv.source", type: "text", help: "editor.dv.source_help" },
			{ key: "destination", label: "editor.dv.destination", type: "text", help: "editor.dv.destination_help" },
			...(dstar ? [{ key: "rpt1", label: "editor.dv.rpt1", type: "text", help: "editor.dv.route_help" },
				{ key: "rpt2", label: "editor.dv.rpt2", type: "text", help: "editor.dv.route_help" }] : []),
			...(m17 ? [{ key: "can", label: "editor.dv.can", type: "int", min: 0, max: 15 }] : []),
		],
		validate(c, p, problem) {
			const src = field(p, "source"), dst = field(p, "destination");
			if (!src && c.tagTx) problem.err("source", "dv_source_required", { max });
			else if (src && !valid.test(src)) problem.err("source", "dv_source_invalid", { max });
			if (dst && !valid.test(dst)) problem.err("destination", "dv_destination_invalid", { max });
			if (dstar) for (const key of ["rpt1", "rpt2"]) if (field(p, key) && !valid.test(field(p, key)))
				problem.err(key, "dv_destination_invalid", { max });
			if (m17 && (!Number.isInteger(p?.can) || p.can < 0 || p.can > 15))
				problem.err("can", "range", { min: 0, max: 15 });
		},
	};
}

export const ysfKind = dvKind(6, "editor.mode_name.YSF_DN", 10, "A-Z0-9 /-");
export const dstarKind = dvKind(7, "editor.mode_name.DSTAR", 8, "A-Z0-9 /-");
export const m17Kind = dvKind(8, "editor.mode_name.M17", 9, "A-Z0-9 /.-");
