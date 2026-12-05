// SPDX-License-Identifier: MIT
// Copyright (c) 2026 BI1BIF
// The private-looking test entrance is not access control. It changes only this page's release metadata.

export function testReleaseFetch(fetcher, siteUrl, release, pageUrl = siteUrl) {
	if (!release || release.board !== "dm32" || release.image !== "downloads/dm32-trunk-test.bin" ||
	    !Number.isSafeInteger(release.size) || release.size <= 0 || !/^[0-9a-f]{64}$/.test(release.sha256) ||
	    typeof release.version !== "string" || !release.version.trim()) {
		throw new Error("测试固件信息无效，请勿刷写。");
	}
	return async (input, options) => {
		const response = await fetcher(input, options);
		const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url, pageUrl);
		if (url.href !== siteUrl.href || !response.ok) return response;
		const data = await response.json();
		data.artwork_base = release.image;
		data.dm32_release = { version: release.version, size: release.size, sha256: release.sha256 };
		return new Response(JSON.stringify(data), { status: response.status, headers: { "Content-Type": "application/json" } });
	};
}

export async function startTrunkTest({ doc = document, location = globalThis.location, fetcher = globalThis.fetch.bind(globalThis),
				       loadFlasher = () => import("./flasher/app.js?v=81494924d0") } = {}) {
	const root = new URL(doc.body.dataset.root, location.href);
	const metadata = await fetcher(new URL("data/dm32-trunk-test.json", root), { cache: "no-store" });
	if (!metadata.ok) throw new Error(`测试固件信息下载失败（${metadata.status}）。`);
	const release = await metadata.json();
	globalThis.fetch = testReleaseFetch(fetcher, new URL("data/site.json", root), release, location.href);
	await loadFlasher();
}

if (typeof document !== "undefined" && document.body?.dataset.trunkTest === "true") {
	startTrunkTest().catch((error) => {
		const box = document.getElementById("flasher");
		if (box) box.textContent = `无法加载测试固件：${error.message}`;
	});
}
