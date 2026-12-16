// SPDX-License-Identifier: MIT
// Copyright (c) 2026 The RadioFoundry Authors

const FADE_MS = 360;

export function initRadioDemo(demo) {
	if (!demo) return;
	const layers = [...demo.querySelectorAll("img")];
	const toggle = demo.closest("figure").querySelector("[data-demo-toggle]");
	const still = layers[0].src;
	const motion = matchMedia("(prefers-reduced-motion: reduce)");
	const frame = (part, index, ms) => ({
		src: new URL(`${demo.dataset.demoBase}${part}-${String(index).padStart(2, "0")}.png?v=${demo.dataset.demoVersion}`, document.baseURI).href,
		ms,
	});
	const sequence = (part, count, ms) => Array.from({ length: count }, (_, i) => frame(part, i, ms));
	const scenes = [
		[frame("dual", 0, 1000), ...sequence("dual", 8, 270).slice(1)],
		sequence("spectrum", 16, 255),
		[frame("dual", 0, 600), ...sequence("aprs-open", 11, 27), frame("aprs-open", 11, 2300),
			...sequence("aprs-close", 15, 27), frame("dual", 0, 600)],
	];
	const images = new Map();
	const load = ({ src }) => {
		if (!images.has(src)) {
			const img = new Image();
			img.src = src;
			images.set(src, img.decode().then(() => img));
		}
		return images.get(src);
	};
	let shown = layers[0], fading, timer, ready, run = 0, paused = false;

	function stopFade() {
		fading?.cancel();
		fading = undefined;
		for (const layer of layers) layer.hidden = layer !== shown;
	}

	function showStill() {
		shown = layers[0];
		shown.src = still;
		stopFade();
	}

	function play(available, scene = 0, index = 0) {
		const sequence = available[scene];
		const frame = sequence[index];
		const next = () => index + 1 < sequence.length
			? play(available, scene, index + 1)
			: play(available, (scene + 1) % available.length);
		if (index !== 0 || shown.src === frame.src) {
			if (shown.src !== frame.src) shown.src = frame.src;
			timer = setTimeout(next, frame.ms);
			return;
		}
		const previous = shown;
		shown = previous === layers[0] ? layers[1] : layers[0];
		shown.src = frame.src;
		shown.hidden = false;
		shown.style.zIndex = "1";
		previous.style.zIndex = "0";
		fading = shown.animate([{ opacity: 0 }, { opacity: 1 }], { duration: FADE_MS, easing: "ease-in-out", fill: "both" });
		timer = setTimeout(() => {
			stopFade();
			timer = setTimeout(next, frame.ms);
		}, FADE_MS);
	}

	async function start() {
		const current = ++run;
		clearTimeout(timer);
		stopFade();
		toggle.textContent = paused ? toggle.dataset.play : toggle.dataset.pause;
		if (motion.matches || document.hidden) {
			toggle.hidden = true;
			showStill();
			return;
		}
		if (paused) {
			toggle.hidden = false;
			return;
		}
		showStill();
		ready ??= Promise.all(scenes.map(async scene => {
			try {
				await Promise.all(scene.map(load));
				return scene;
			} catch {
				return null;
			}
		})).then(loaded => loaded.filter(Boolean));
		const available = await ready;
		if (current !== run) return;
		toggle.hidden = available.length === 0;
		if (available.length) timer = setTimeout(() => play(available), 900);
	}

	toggle.addEventListener("click", () => { paused = !paused; start(); });
	motion.addEventListener("change", start);
	document.addEventListener("visibilitychange", start);
	start();
}
