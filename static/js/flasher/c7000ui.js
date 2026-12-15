// SPDX-License-Identifier: MIT
// Copyright (c) 2026 The RadioFoundry Authors
// The flasher's steps for the HR_C7000 radios, which install through the C7 stub over the
// programming cable instead of a bootloader (stub.js, c7000.js):
//
//   connect   choose the cable; the page finds what answers: a stub left running, RadioFoundry (which hands over to the stub, no
//             buttons), or nothing, and then asks for the radio to be switched off and on to meet its boot ROM
//   check     back up the program memory (and the data memory), find out what the radio runs, decide the codec
//   write     write only the sectors that differ, each read back by CRC; the first sector last
//   done      restart the radio and ask RadioFoundry on it for its version and codec
//
// Redundancy, in order: the boot ROM is in the chip and the bootloader is never written (on a board the boot ROM starts
// directly only its flag sector, last), so the radio can always be loaded again; before a first install the whole
// program memory is read, kept in this browser and saved as a download; the codec slot is kept in this browser before anything is written; every sector is checked by CRC after
// it is written, and a second pass checks them all; a failed or interrupted install is resumed by running it again
// (only what still differs is written).

import { h, t, HOME, ROOT, notice, button, panel, progressBar, logBox, download, filePicker, localTime, partNames } from "./dom.js?v=e1b05396c8";
import { crc32, hex, sha256, sleep } from "./bytes.js?v=e1b05396c8";
import { SerialStream, Link, CableError, probe, serialSupported, serialApi, knownRadioPort, grantedPorts, CABLES } from "./link.js?v=e1b05396c8";
import { Stub, stubImages, univForBoard, StubError, DONE_LED, MEM, ROM_REPEAT, SECTOR, hasRomFlag } from "./stub.js?v=e1b05396c8";
import * as c7 from "./c7000.js?v=e1b05396c8";
import { openVendorFile, describe as describeVendorFile, analysisCandidate, whyNot } from "./vendorfile.js?v=e1b05396c8";
import { pickProblem } from "./explain.js?v=e1b05396c8";
import { upgradeSlot } from "./c7000v1.js?v=e1b05396c8";
import { radioTop, hasNoScreen } from "./radiotop.js?v=e1b05396c8";
import { putBlob, getBlob, keepFullBackup } from "./codecsave.js?v=e1b05396c8";
import { makeBundle, describeFirmware, bundleName } from "./backup.js?v=e1b05396c8";
import { ARTWORK_BASE, ARTWORK_AREA, artworkDataUid, artworkStubIO, classifyArtworkBanks, artworkBanksToReserve, planFromArtworkBackup, reserveArtworkBanks, restoreArtworkBanks,
	SOUND_BASE, SOUND_AREA, SOUND_BANK, soundStubIO, soundBanksToReserve, inspectSoundBanks, planFromSoundBackup, reserveSoundBanks, restoreSoundBanks,
	RESOURCE_BASE, RESOURCE_AREA, RESOURCE_IMAGE_OLD_SIZE, RESOURCE_IMAGE_SIZE, CHECKED_RESOURCE_IMAGE_SIZE,
	resourceStubIO, planFromResourceBackup, validateResourceImage, installResourceImage, restoreResourceSectors,
	paddedResourceImage, resourceChecksumTable, resourceChanges, planResourceUpdate, writeResourceUpdate } from "./artwork-reservation.js?v=e1b05396c8";
import { register } from "./backends.js?v=e1b05396c8";
import { makeStockRoutes, variantVerdict, noCodecNotice } from "./iapui.js?v=e1b05396c8";
import { confirmNoCodec } from "./nocodec.js?v=e1b05396c8";
import { versionText, writable } from "./variant.js?v=e1b05396c8";
import { Usmart, stockVersion, stockName } from "./usmart.js?v=e1b05396c8";
import { Iap, checkInstallImage } from "./iap.js?v=e1b05396c8";
import { BfLoader } from "./bfloader.js?v=e1b05396c8";
import { errorNotice, reportLine, reportButton } from "../report.js?v=e1b05396c8";
import * as diag from "../diag.js?v=e1b05396c8";
import { fromSerialInfo, isCh340 } from "./adapter.js?v=e1b05396c8";
import * as crumbs from "./trail.js?v=e1b05396c8";

const CH340 = 0x1A86;
const ROM_WAIT = 180000;		// how long the page listens for the boot ROM per try
const BOOT_MS = 9000;			// a soft reset to RadioFoundry answering its debug link (bench 2026-10-15: 8-9 s)

let ctx = null;				// from app.js: {S, next, render, fb, flashStarted, flashFinished, flashMark, errorText, analysisOffer,
					// problemNotice, failureNotice, stubJson}
const S = () => ctx.S;
const C = () => ctx.fb().c7000;
const boardId = () => S().radio.flash.board;
const store = (what) => `c7000-${what}-${boardId()}`;

// What a board's radios.json flash data adds (iapui.js): stock_console, the stub started through the stock firmware's
// debug console (usmart.js); update_mode, the radio's own factory update mode, by protocol: the way in when nothing
// else answers or the boot ROM load fails
let routes = null;
const flash = () => S().radio.flash;
// The radio's data memory, from its board profile: the SPI NOR data flash (q128), or an SPI NAND (nand) on the same bus.
// Where the factory calibration sits is the profile's too (board.toml [flash.stub] calibration): a page of the data
// flash's stock codeplug area ({area, page_id}), or two 4 KB copies, in the program memory and the NAND ({progmem,
// nand, magic})
const dataMem = () => (C().boards[boardId()].data_flash === false ? "nand" : "q128");
const calLayout = () => C().boards[boardId()].calibration || null;
const hasCal = () => !!calLayout();
const CONSOLES = { usmart: Usmart };	// flash.stock_console: the console's protocol
const stockRadio = () => !!CONSOLES[flash().stock_console];
// flash.update_mode: iap, a vendor IAP loader (iap.js) that a radio without a complete application stays in at every
// power-on (stuck), so the page looks for it when nothing else answers; baofeng, the Baofeng updater (bfloader.js),
// entered only with the keys held, which erases the whole application area. Neither loader is ever written.
const LOADERS = {
	iap: { stuck: true, make: (c) => new Iap(c.stream, { log: (l) => c.log.add(l), firstStage: flash().first_stage,
		protect: C().boards[boardId()].protect }) },
	baofeng: { stuck: false, make: (c) => new BfLoader(c.stream, { log: (l) => c.log.add(l), id: C().boards[boardId()].bootloader_id,
		appMax: C().app_end - C().app_start, appStart: C().app_start, protect: C().boards[boardId()].protect }) },
};
const updateMode = () => !!LOADERS[flash().update_mode];
const stuckMode = () => !!LOADERS[flash().update_mode]?.stuck;
const iap = (c) => LOADERS[flash().update_mode].make(c);
const progSize = () => c7.totalSize(C(), boardId());
const viaIap = () => session().how === "iap";
// What the radio's screen shows while the stub runs: RadioFoundry's loader screen, whatever the original firmware last drew, or
// nothing after a boot ROM load
// A radio without a display: what the page tells the user to look at can't be its screen
const noScreen = () => hasNoScreen(S().radio);
const screenNow = () => ({ rfoundry: "loader", usmart: "any" })[session().how] || "off";

export function init(context) {
	ctx = context;
	routes = makeStockRoutes({ S, ctx, C, boardId, session, busy, loader: iap, fill: (el, ...p) => fill(el, ...p), stubImage: boardStub,
		cableBanner: () => cableBanner() });
}

// The factory update mode route of a radio (radios.json flash.update_mode), or null: its protocol, and what the install
// needs for the codec, since nothing can be read from the radio that way: "file", the radio's stock firmware file (a
// profile of the board names one), else "backup", a program memory backup of the radio (or a slot this browser kept).
// fb: the site's own data, not a practice radio's (whose made-up profile has no file)
export function factoryRoute(radio, fb) {
	const kind = LOADERS[radio?.flash.update_mode];
	if (!kind) return null;
	const file = (fb.c7000?.profiles || []).some((p) => p.board === radio.flash.board && p.stock_file);
	return { protocol: radio.flash.update_mode, stuck: kind.stuck, needs: file ? "file" : "backup" };
}

// Radios the page flashes this way
export const isC7000 = (radio, fb) => radio?.flash.backend === "c7000-stub" && !!fb.c7000?.boards[radio.flash.board];

// The universal stub image, loaded once (data/c7000-stub.json)
let images = null;
async function stubs() {
	if (!images) images = stubImages(await ctx.stubJson());
	return images;
}
// A board's status LED pins (its stub profile, from pins.h), else the stub's own
export const ledFor = (c, board) => c.boards[board]?.stub_board?.led || c.led;
// The stub image sent to a board's radio: its LED pins in the parameter block, so the stub never drives another pin,
// not even before CONFIG
export const stubFor = (c, board, image) => univForBoard(image, ledFor(c, board));
const boardLed = () => ledFor(C(), boardId());
const boardStub = async () => stubFor(C(), boardId(), (await stubs()).image);

// Keep the computer awake and warn before the page is closed while the radio is being read or written
let wake = null;
const leaving = (e) => { e.preventDefault(); e.returnValue = ""; };
async function busy(on) {
	if (on) {
		window.addEventListener("beforeunload", leaving);
		try { wake = await navigator.wakeLock?.request("screen"); } catch (e) { /* not offered */ }
	} else {
		window.removeEventListener("beforeunload", leaving);
		try { await wake?.release(); } catch (e) { /* gone */ }
		wake = null;
	}
}

function session() {
	return (S().c7 ||= { stream: null, stub: null, how: null, rfoundry: null, progmem: null, q128: null, slot: null, analysis: null,
		decision: null, fileCodec: null, backupSaved: false, rate: null, log: logBox() });
}

// The session forgets its cable and loader before the port closes, so a view drawn meanwhile already sees none
export async function dropC7() {
	const c = S().c7;
	if (!c) return;
	c.stub = null;
	c.artworkReserve = null;
	c.artworkReady = false;
	c.soundReady = false; c.soundPanel = null; c.soundAutoBackup = false;
	c.artworkBackupUid = null;
	c.artworkProgramUid = null;
	c.artworkBackupFile = null;
	c.keptFullBackup = null;
	c.localBackupFailed = false;
	c.autoArtworkBackup = false;
	c.resourcePlan = null;
	c.resourceSelection = null;
	c.resourceInstalled = false;
	c.resourceBackupDefaulted = false;
	c.resourceLayout = undefined;
	c.resourceNeedsUpdate = false;
	c.resourceCheck = null;
	c.resourceCheckError = null;
	c.resourceChanges = null;
	c.autoInstall = null;
	const stream = c.stream;
	if (!stream) return;
	c.stream = null;
	c.stopSizing = true;
	c.size = null;	// the next connection may be another radio
	if (!S().fakeC7) try { await stream.close(); } catch (e) { /* gone */ }
}

// The loader can't be used again: its cable's reading stopped (the device lost), or, with ask, it no longer answers a
// HELLO (the radio switched off or reset meanwhile). The session then drops it, so the next try starts at the connect
// step: asking a dead loader again only fails after seven tries (Sentry OPENDIGITALRADIO-M)
async function stale(c, { ask = false } = {}) {
	let dead = !c.stub || !!c.stream?.lost;
	if (!dead && ask) dead = !(await c.stub.attach().catch(() => null));
	if (dead) {
		await dropC7();
		c.dropped = true;	// the connect step says why it shows again
	}
	return dead;
}

async function openCable(any = false) {
	const c = session();
	if (c.stream) return c.stream;
	if (S().fakeC7) return (c.stream = S().fakeC7.stream);
	if (!serialSupported()) throw new Error(t("flash.err.no_serial"));
	// no chooser for a cable granted before: the one where this radio answers as RadioFoundry, else the only one plugged
	// in (the radio may be off or on its original firmware: the connect step finds out)
	const known = any ? null : await knownRadioPort(CABLES, (p) => S().board.debuglink_names.includes(p.board));
	const granted = any || known ? [] : await grantedPorts(CABLES);
	const port = known?.port || (granted.length === 1 ? granted[0] : await serialApi().requestPort(any ? {} : { filters: CABLES }));
	c.portInfo = port.getInfo();
	ctx.useAdapter?.(fromSerialInfo(c.portInfo));
	c.stream = known?.stream || await SerialStream.open(port);
	return c.stream;
}

// The update task's connection: the cable it opened and RadioFoundry's answer on it. The connect step goes on from there
// without asking for the port again
export function adoptCable(stream, portInfo, probe) {
	const c = session();
	c.stream = stream;
	c.portInfo = portInfo;
	c.rfoundry = probe;
	ctx.useAdapter?.(fromSerialInfo(portInfo));
}

// A CH340 cable (adapter.js): the warning on every step that works through it
export function cableBanner(a = S().adapter) {
	return isCh340(a) ? h("div", { class: "notice action cable-warning" }, h("p", {}, h("b", {}, t("flash.cable.ch340_title"))),
		h("p", {}, t("flash.cable.ch340_text"))) : null;
}

// replaceChildren() would print a null part as "null"
const fill = (el, ...parts) => el.replaceChildren(...parts.filter(Boolean));

// the chips a programming cable has: the boot ROM errors name the cable by it (never "radio USB")
const USB_SERIAL = new Set(["FTDI", "CH340", "CP210x", "PL2303", "AIOC"]);

// A loader for the next way in. The session holds it only once it answered (connectPanel ready()): a stub made for a
// boot ROM load that failed was taken for a running one, and the backup step then asked it seven times for every
// request (Sentry OPENDIGITALRADIO-M)
const mkStub = () => {
	const c = session();
	c.stub = null;
	const stub = new Stub(c.stream, { log: (l) => c.log.add(l), cable: USB_SERIAL.has(S().adapter?.chip) ? S().adapter.chip : "" });
	stub.size.progmem = progSize();
	stub.size[dataMem()] = c7.dataMemSize(S().radio, dataMem(), MEM[dataMem()].size);
	return stub;
};

// ---------------------------------------------------------------------------------------------------------------
// connect: the cable, then whatever answers; ends with the stub running and the radio identified

// onUpdateMode: what the task does with a radio reached through the vendor update mode (null: the task can't use it)
// restart: the Restart task, which ends the visit by leaving loader mode instead of going on
function connectPanel(onReady, { onUpdateMode = null, restart = false } = {}) {
	const c = session();
	const radio = S().radio;
	const top = radioTop(radio, { led: "off", screen: "any" });
	const body = h("div");
	const box = panel(t("flash.c7.connect.title", { name: radio.name }), h("div", { class: "c7-grid" }, body, top.el));
	let abort = null;
	// The user left this panel (Start over, Back) while a wait or a load still runs: when it ends, it must not draw
	// into the step that replaced it. Start over drops the session (S().forward goes with it); Back takes the panel off
	// the page.
	let attached = false;
	const gone = () => {
		if (box.isConnected) attached = true;
		const left = S().c7 !== c || typeof S().forward !== "function" || (attached && !box.isConnected);
		if (left) abort?.abort();
		return left;
	};
	// each state shows its parts and, through act(), its one action in the nav bar
	const show = (state, ...parts) => {
		if (gone()) return;
		top.set(state);
		fill(body, cableBanner(), ...parts);
		S().forward(null);
	};
	const act = (...all) => {
		if (gone()) return;
		const btns = all.filter(Boolean);
		S().forward(btns.length > 1 ? btns : btns[0] || null);
	};

	// err: an error's text (errorText: reported) or {text} for a message that is no error of the page's
	const cableStep = (err = null) => {
		show({ led: "off", screen: "any", note: t("flash.c7.visual.cable") },
			h("ol", { class: "steps c7-big" },
				h("li", {}, t("flash.c7.connect.step_cable")),
				h("li", {}, t("flash.c7.connect.step_choose"))),
			!err ? null : typeof err === "string" ? errorNotice(err) : notice(err.text, "bad"),
			h("p", { class: "small muted" }, t("flash.c7.connect.no_cable"), " ",
				h("a", { href: "#", onclick: (e) => { e.preventDefault(); start(true); } }, t("flash.c7.connect.all_ports"))),
			h("details", { class: "small" }, h("summary", {}, t("flash.c7.connect.which_port")), h("p", {}, t("flash.c7.connect.which_port_text"))));
		act(button(t("flash.c7.connect.choose"), () => start(false), { primary: true }));
	};

	const start = async (any) => {
		try {
			await openCable(any);
		} catch (e) {
			if (e?.name === "NotFoundError") return cableStep();
			// the send check found an adapter that takes no data (link.js sendsData), or the port never opened: the
			// cable's own fault, with what to do and Try Again
			if (e instanceof CableError) return cableFaulty({ code: e.code });
			return cableStep(ctx.errorText(e));
		}
		// Troubleshooting asked for update mode: nothing else is tried
		if (c.forceIap && toIap) {
			c.forceIap = false;
			// a radio already in update mode printed its banner at power-on: remember that, so the install doesn't wait for it.
			// A loader entered only with the keys held is listened for in the install's own step
			const um = stuckMode() && await iap(c).probe();
			c.iapReady = !!um && !um.stock;
			if (um) diag.note(um.stock ? "identify answered" : "update mode loader", { version: um.stock ? versionText(S().radio, um.stock) : um.version });
			return toIap();
		}
		await find();
	};

	// What is wrong with the cable itself, where a step found nothing or failed: it left the computer's USB, its
	// adapter stopped taking data, or (stub: the loader object that listened) data keeps coming that nothing asked
	// for. Null for a cable that is only silent, as one on a radio that is off is. A fourth fault shows only in the
	// boot ROM wait (listen): "oneway", the radio is heard and hears nothing
	const cableTrouble = (stub = null) => {
		const s = c.stream;
		if (s?.lost) return { code: "dropped" };
		if (s?.fault instanceof CableError) return { code: s.fault.code };
		if (stub?.noise) return { code: "noise", bytes: stub.noise.bytes, s: Math.max(1, Math.round(stub.noise.ms / 1000)) };
		return null;
	};
	// The cable's fault in words, and what to do about it. Try Again opens the cable afresh (one that was unplugged
	// and plugged back in is a new port). onAnyway: the search goes on with this cable (a line that only carries
	// data nobody asked for may still reach a radio)
	const cableFaulty = async (trouble, onAnyway = null) => {
		diag.note("cable fault", trouble);
		// a cable that left the USB or hung is of no more use: the session forgets it before the user's next click
		if (!onAnyway) await dropC7();
		show({ led: "off", screen: "any", note: t("flash.c7.visual.cable") },
			h("div", { class: "notice bad" }, h("p", {}, h("b", {}, t("flash.cable.fault_title"))), h("p", {}, t(`flash.cable.${trouble.code}`, trouble))),
			h("p", {}, t("flash.cable.fix")), reportLine());
		act(onAnyway ? button(t("flash.cable.anyway"), onAnyway, { quiet: true }) : null,
			button(t("flash.c7.connect.try_again"), async () => { await dropC7(); start(false); }, { primary: true }));
	};
	// A step failed: a cable fault is said as one, anything else as the step says it
	const failed = (otherwise) => {
		const trouble = cableTrouble();
		return trouble ? cableFaulty(trouble) : otherwise();
	};

	// a stub from an earlier run, then RadioFoundry, then the boot ROM
	const find = async () => {
		show({ led: "off", screen: "any", note: t("flash.c7.visual.cable") }, h("p", { class: "muted c7-big" }, t("flash.c7.connect.looking")));
		try {
			const stub = mkStub();
			if (await stub.attach()) {
				c.how = "attach";
				return ready(t("flash.c7.connect.found_stub"), stub);
			}
			const link = new Link(c.stream, { timeout: 1200 });
			const p = await probe(link);
			if (p) {
				c.rfoundry = p;
				if (!S().board.debuglink_names.includes(p.board))
					return cableStep({ text: t("flash.err.wrong_board", { board: p.board, name: S().board.name }) });
				const offer = await Stub.rfoundryOffer(link);
				if (offer) return fromRFoundry(offer);
				return await restartRFoundry();
			}
			// nothing answered. A cable fault is the reason then, not a radio that is off: asking for a power cycle
			// through such a cable only fails later, with less to go on
			const next = () => (stockRadio() || stuckMode() ? stockOrNothing() : powerCycle());
			const trouble = cableTrouble(stub);
			if (trouble) return await cableFaulty(trouble, trouble.code === "noise" ? next : null);
			return await next();
		} catch (e) {
			if (gone()) return;
			await failed(() => cableStep(ctx.errorText(e)));
		}
	};

	// A radio with a stock console or an update mode that is not RadioFoundry: the original firmware answers its debug console
	// (the stub goes in through it), or nothing answers (update mode, or the first stage's power-on window for a RadioFoundry
	// that does not answer)
	const toIap = onUpdateMode && updateMode() && (() => {
		c.how = "iap";
		onUpdateMode();
	});
	const stockOrNothing = async () => {
		const Console = CONSOLES[flash().stock_console];
		if (Console && await new Console(c.stream, { log: (l) => c.log.add(l) }).probe()) {
			return routes.stockFound({ show, act, onLoaded: fromStock, onAgain: () => find(), onUpdateMode: toIap });
		}
		// the loader's update mode answers a read-only probe: a radio whose application won't start stays in it
		c.iapReady = false;
		const um = stuckMode() && await iap(c).probe();
		// the stock application answered as it answers the vendor software: its console is silent or missing
		const version = um?.stock ? versionText(S().radio, um.stock) : null;
		if (um) diag.note(um.stock ? "identify answered" : "update mode loader", { version: um.stock ? version : um.version });
		if (version) return routes.stockIdentified({ show, act, onUpdateMode: toIap, onAgain: () => find() }, version);
		if (um && !um.stock) {
			c.iapReady = true;
			return routes.alreadyUpdateMode({ show, act, onUpdateMode: toIap, onAgain: () => find() }, um.version);
		}
		routes.nothing({ show, act, onAgain: () => find(), onPowerOn: () => powerCycle(), onUpdateMode: toIap });
	};

	// The console started the stub: meet it as RadioFoundry's hand-over does
	const fromStock = async () => {
		const stub = mkStub();
		try {
			await sleep(300);
			await stub.drain(300);
			await stub.helloWithin(3000, t("flash.usmart.no_answer"));
		} catch (e) {
			return routes.stubSilent({ show, act, onAgain: () => find(), onUpdateMode: toIap }, ctx.errorText(e));
		}
		c.how = "usmart";
		await ready(t("flash.usmart.found_stub"), stub);
	};

	const fromRFoundry = async (offer) => {
		const prog = progressBar();
		show({ led: "off", screen: "rfoundry" }, h("p", { class: "c7-big" }, h("b", {}, t("flash.c7.connect.rfoundry_found", { git: c.rfoundry.git }))),
			h("p", {}, t(noScreen() ? "flash.c7.connect.rfoundry_loading_noscreen" : "flash.c7.connect.rfoundry_loading")), prog.el);
		try {
			const stub = mkStub();
			await stub.enterFromRFoundry(await boardStub(), (d, n) => prog.set(d, n, t("flash.c7.connect.loader")));
			c.how = "rfoundry";
			await ready(t("flash.c7.connect.found_rfoundry_stub"), stub);
		} catch (e) {
			failed(() => {
				show({ led: "off", screen: "rfoundry" }, errorNotice(t("flash.c7.connect.rfoundry_failed", { error: ctx.errorText(e) })));
				act(button(t("flash.c7.connect.power_instead"), () => powerCycle(), { primary: true }));
			});
		}
	};

	// RadioFoundry without the stub hand-over: its CPS reboot (C 0, C 6 1) is a soft reset, and a soft reset runs the boot ROM,
	// so the page can meet the ROM without a power cycle. Falls back to the power cycle if the ROM doesn't show.
	const restartRFoundry = async () => {
		show({ led: "off", screen: "rfoundry" }, h("p", { class: "c7-big" }, h("b", {}, t("flash.c7.connect.rfoundry_found", { git: c.rfoundry.git }))),
			h("p", {}, t("flash.c7.connect.rfoundry_restart")));
		const stub = mkStub();
		await c.stream.write(new Uint8Array([0x43, 0x00]));
		await sleep(100);
		await c.stream.write(new Uint8Array([0x43, 0x06, 0x01]));
		try {
			// the answers go out from now on (powerCycle): the ROM greets 0.6 s or more after the reset at the earliest
			const { answered } = await stub.waitForRom(5000, { repeat: ROM_REPEAT });
			await load(stub, answered);
		} catch (e) {
			failed(() => powerCycle(t("flash.c7.connect.rfoundry_restart_failed")));
		}
	};

	// off: only the off switch (the step that waits for Radio Is Off)
	const simPower = ({ off = false } = {}) => S().fakeC7 ? h("div", { class: "actions" },
		button(t("flash.sim.c7_off"), () => S().fakeC7.powerOff()), off ? null : button(t("flash.sim.c7_on"), () => S().fakeC7.powerOn(), { primary: true })) : null;

	// Wait for the boot ROM while the user switches the radio off and on. The boot ROM waits only about 48 ms for the
	// answer to its greeting, and a slow cable or USB hub can take longer than that, so the page sends the answer every
	// ROM_REPEAT ms all along (stub.js waitForRom repeat). The firmware of a radio still on gets it too: RadioFoundry
	// ignores it (hardware-dm32.md 13.3), other firmware might not, so on any other radio the sending starts only once
	// the user says the radio is off
	const powerCycle = (why = null) => (c.rfoundry ? listen(why, true) : turnOff(why));
	const turnOff = (why) => {
		abort?.abort();
		show({ led: "off", screen: "off" }, why ? notice(why, "info") : null,
			h("ol", { class: "steps c7-big" }, h("li", {}, t("flash.c7.connect.step_off"))),
			notice(t("flash.c7.connect.why_off"), "info"), simPower({ off: true }), slowNote());
		act(button(t("flash.c7.connect.cancel"), () => cableStep(), { quiet: true }),
			button(t("flash.c7.connect.is_off"), () => listen(null, false), { primary: true }));
	};
	// Users knew the slow cable mode as a choice offered after a failed try; it is now how every try works
	const slowNote = () => h("details", { class: "small" }, h("summary", {}, t("flash.c7.connect.slow_title")), h("p", {}, t("flash.c7.connect.slow_text")));
	// on: the radio may still be on (the off step is listed here)
	const listen = async (why, on) => {
		abort?.abort();
		const ac = (abort = new AbortController());
		const t0 = Date.now();
		const hints = h("div");
		const clock = h("span", { class: "muted" });
		// what the cable carried since the wait began: a count that stays at zero through a power cycle shows a cable
		// that isn't connected to the radio, long before the wait ends
		const from = heardNow();
		const heard = () => heardSince(from);
		const tick = setInterval(() => {
			if (ac.signal.aborted) return clearInterval(tick);
			const s = Math.round((Date.now() - t0) / 1000);
			const got = heard();
			clock.textContent = [t("flash.c7.connect.listening", { s }), got && s >= 5 ? t("flash.cable.heard", got) : null].filter(Boolean).join(" ");
			// this early only a cable that carried nothing at all is named: line errors come with switching the radio
			// off, before it is on again
			if (s === 25) hints.replaceChildren(powerHints(got && !got.bytes && !got.errors ? got : null));
		}, 1000);
		show({ led: "off", screen: "off", knob: on ? "cycle" : "on" },
			why ? notice(why, "info") : null,
			h("ol", { class: "steps c7-big" },
				on ? h("li", {}, t("flash.c7.connect.step_off")) : null,
				h("li", {}, t("flash.c7.connect.step_on"))),
			h("p", {}, t(noScreen() ? "flash.c7.connect.no_keys_dark" : "flash.c7.connect.no_keys")), simPower(), h("p", { class: "small" }, clock), hints, slowNote());
		act(button(t("flash.c7.connect.cancel"), () => { ac.abort(); clearInterval(tick); cableStep(); }, { quiet: true }));
		const stub = mkStub();
		try {
			const { answered } = await stub.waitForRom(ROM_WAIT, { signal: ac.signal, repeat: ROM_REPEAT });
			clearInterval(tick);
			if (gone()) return;
			await load(stub, answered);
		} catch (e) {
			clearInterval(tick);
			if (ac.signal.aborted && e.message === "stopped") return;
			const got = heard();
			diag.note("boot ROM wait ended", { why: e?.code || String(e?.message || e).slice(0, 80), ...(got || {}) });
			// the ROM's greeting came through and it took none of the answers already on their way: no other try over
			// this cable can go better
			if (e?.code === "rom-deaf" && !cableTrouble()) return cableFaulty({ code: "oneway" });
			// its greeting and sign-off came in as other bytes: the cable reads the line wrong, and so a try again
			// with the cable as it is can't go better either
			if (e?.code === "rom-garbled" && !cableTrouble()) return cableFaulty({ code: "rom_garbled", bytes: got?.bytes ?? 0, errors: got?.errors ?? 0 });
			failed(() => romFailed(got, notice(t(e?.code === "rom-booted" ? "flash.c7.connect.rom_booted" : "flash.c7.connect.no_rom"), "bad"), reportLine()));
		}
	};
	// The bytes and line errors (breaks, framing errors) the cable's port counted, or null for a port that doesn't count
	const heardNow = () => (typeof c.stream?.received === "number" ? { bytes: c.stream.received, errors: c.stream.lineErrors || 0 } : null);
	const heardSince = (from) => {
		const now = from && heardNow();
		return now ? { bytes: now.bytes - from.bytes, errors: now.errors - from.errors } : null;
	};

	// The boot ROM load failed or never started: try again, or the radio's factory update mode where it has one.
	// got: what the cable carried during the wait (heardSince), or null
	const romFailed = (got, ...parts) => {
		show({ led: "off", screen: "off" }, ...parts, powerHints(got), factoryWay(), ctx.manualKitLine?.(), slowNote());
		const factory = factoryButton({ primary: true });
		// [alternative, main]: the factory update mode is the main action where there is one
		act(button(t("flash.c7.connect.try_again"), () => powerCycle(), { primary: !factory, quiet: !!factory }), factory);
	};

	// When the boot ROM load fails or never starts: the radio's own update mode, which needs no load over the cable.
	// Nothing is read from the radio that way, so the install says what it takes the codec from
	const factoryWay = () => {
		const route = toIap && factoryRoute(S().radio, S().data.fb);
		if (!route) return null;
		const text = S().task === "restore" ? "flash.factory.offer_restore" : `flash.factory.offer_${route.needs}`;
		return h("div", { class: "notice action" }, h("p", {}, h("b", {}, t("flash.factory.offer_title"))), h("p", {}, t(text)));
	};
	const factoryButton = (opts = {}) => toIap && button(t("flash.iap.none.update_mode"), toIap, opts);

	// got: what the cable carried while the page listened (heardSince). Nothing at all, not even the line errors a
	// radio's power switch makes: the cable isn't connected to the radio. Something, but never the greeting: the
	// cable reads the radio badly. Either is said first, since the other hints can't help then
	const powerHints = (got = null) => {
		const ch340 = c.portInfo?.usbVendorId === CH340;
		const cable = !got ? null : got.bytes || got.errors ? t("flash.cable.rom_garbled", got) : t("flash.cable.rom_silent");
		return h("div", { class: "notice info" }, h("p", {}, h("b", {}, t("flash.c7.connect.hints_title"))),
			h("ul", {}, cable ? h("li", {}, h("b", {}, cable)) : null,
				h("li", {}, t("flash.c7.connect.hint_order")), h("li", {}, t("flash.c7.connect.hint_plug")),
				h("li", {}, t("flash.c7.connect.hint_battery")), ch340 ? h("li", {}, t("flash.c7.connect.hint_ch340")) : null));
	};

	// answered: an answer sent ahead (waitForRom repeat) reached the boot ROM already
	const load = async (stub, answered = false) => {
		const prog = progressBar();
		show({ led: "off", screen: "off" }, h("p", { class: "c7-big" }, h("b", {}, t("flash.c7.connect.rom_found"))), prog.el);
		try {
			// one image for every radio, at the boot ROM's address (a first stage takes it there too)
			const st = await stubs();
			await stub.loadThroughRom(await boardStub(), st.load, (d, n) => prog.set(d, n, t("flash.c7.connect.loader")), { answered });
			c.how = answered ? "rom-slow" : "rom";
			await ready(t("flash.c7.connect.found_rom"), stub);
		} catch (e) {
			failed(() => romFailed(null, errorNotice(t("flash.c7.connect.load_failed", { error: ctx.errorText(e) }))));
		}
	};

	// The radio was reset out of loader mode: the visit ends here, not at the task's connect step again
	const restarted = () => {
		show({ led: "off", screen: c.rfoundry ? "rfoundry" : "any", knob: "cycle" }, notice(t("flash.c7.restart.done"), "ok"), h("p", {}, t(noScreen() ? "flash.c7.restart.wait_noscreen" : "flash.c7.restart.wait")));
		act(button(t("flash.nav.finish"), () => ctx.reset(), { primary: true }));
	};
	// the actions go first: a second click, or Continue, would reach a radio that is already restarting
	const restartNow = async () => {
		act();
		await restartRadio();
		restarted();
	};

	// The stub runs (st answered): the LED, both chips, which radio this is. From here the session holds it
	const ready = async (how, st) => {
		// a wait or a load from a panel the user left ends here (show() draws nothing then, and the session may have
		// dropped its cable)
		if (gone() || !st || !c.stream) return;
		c.stub = st;
		const screen = screenNow();
		show({ led: "wait", screen }, h("p", { class: "c7-big" }, h("b", {}, how)), h("p", { class: "muted" }, t("flash.c7.connect.checking")));
		try {
			const led = boardLed();
			// the radio's profile, checked before any write, and its protected regions, which every write checks
			await st.configure({ ...C().boards[boardId()].stub_board, protect: C().boards[boardId()].protect || [] }, led);
			await st.setupLed(led.red, led.green);
			c.jedec = { progmem: await st.checkId("progmem"), [dataMem()]: await st.checkId(dataMem()) };
			// RadioFoundry named the radio already; otherwise the bootloader's ID string does (48 KB, a few seconds). A radio
			// whose loader has no ID string is the one the page was told
			c.model = c.rfoundry || !C().boards[boardId()].bootloader_id ? boardId()
				: c7.bootloaderModel(C(), c.progmem || (await st.dump("progmem", 0, C().app_start)));
			if (c.model && c.model !== boardId()) {
				const other = Object.values(S().data.radios).find((r) => r.flash.board === c.model);
				show({ led: "wait", screen }, notice(t("flash.c7.connect.wrong_radio", { name: S().radio.name, other: other?.name || c.model }), "bad"));
				return act(restart ? button(t("flash.c7.leave"), restartNow, { primary: true }) : leaveLoaderButton());
			}
			show({ led: "wait", screen }, h("p", { class: "c7-big" }, h("b", {}, how)),
				h("dl", { class: "kv-list" },
					h("dt", {}, t("flash.c7.radio")), h("dd", {}, c.model ? S().radio.name : t("flash.c7.radio_unconfirmed"))),
				h("p", {}, t(noScreen() && c.how !== "usmart" ? "flash.c7.connect.led_rom_noscreen" : { rfoundry: "flash.c7.connect.led_rfoundry", usmart: "flash.usmart.led" }[c.how] || "flash.c7.connect.led_rom")));
			if (restart) {
				await sleep(S().fakeC7 ? 400 : 1500);
				if (gone()) return;
				return restartNow();
			}
			// a loader left running by an earlier visit (an interrupted backup, a closed tab): the user may only want the
			// radio back, so nothing goes on by itself
			if (c.how === "attach") {
				return act(button(t("flash.c7.connect.restart"), restartNow, { quiet: true }),
					button(t("flash.c7.connect.continue"), () => onReady(), { primary: true }));
			}
			await sleep(S().fakeC7 ? 400 : 1500);
			onReady();
		} catch (e) {
			c.stub = null;	// not checked: no later step may use it
			show({ led: "wait", screen }, errorNotice(ctx.errorText(e)));
			act(button(t("flash.c7.connect.try_again"), () => find(), { primary: true }));
		}
	};

	// a cable whose reading stopped (the device lost) is chosen again: the session forgets it before anything uses it
	if (c.stream?.lost) {
		dropC7();
		c.dropped = true;
	}
	if (c.stub && c.stream) {
		// already connected (back from a later step): check the stub still answers
		const st = c.stub;
		c.leaveRead?.abort();	// Back from the check step while it reads: that read stops first
		Promise.resolve(c.readDone).then(() => quiet(c)).then(() => st.attach()).then((ok) => (ok ? ready(t("flash.c7.connect.still"), st) : cableStep()), () => cableStep());
	} else if (c.stream) find();	// the update task opened the cable and met RadioFoundry already (adoptCable)
	else {
		cableStep(c.dropped ? { text: t("flash.c7.connect.lost") } : null);
		c.dropped = false;
	}
	return box;
}

// Leave loader mode: the chip restarts into whatever firmware is in flash. The session forgets its loader and cable
async function restartRadio() {
	try { await S().c7.stub.resetChip(); } catch (e) { /* the radio may be gone already */ }
	await dropC7();
}

// after: what the task records before the step is drawn again (the backup task's finished screen)
function leaveLoaderButton(label = t("flash.c7.leave"), after = null) {
	const b = button(label, async () => {
		b.disabled = true;	// one reset: a second click would reach a radio that is already restarting
		await restartRadio();
		after?.();
		ctx.render();
	}, { primary: true });
	return b;
}

// The Restart task: a radio left in loader mode goes back to normal operation, with no backup or install
export function restartView() {
	return connectPanel(() => {}, { restart: true });
}

export function connectView() {
	return connectPanel(() => ctx.next(), { onUpdateMode: () => {
		session().analysis = { firmware: "unknown", slot: null, codec: null };
		ctx.next();
	} });
}

// ---------------------------------------------------------------------------------------------------------------
// check: back up, find out what is installed, decide the codec

// The factory calibration, from what was read already where it can be, else read by itself. c.calCopies: the bundle
// parts it gives; c.calFound: whether a copy is the calibration. A data flash radio's is the page the stock codeplug area
// names (c.calArea keeps that area for a backup without the whole data memory); a NAND radio's are the two sectors its
// profile names, each a copy when it starts with the profile's magic.
async function readCalibration(c, prog) {
	const progress = (d, n) => prog.set(d, n, t("flash.c7.check.cal"));
	const lay = calLayout();
	if (!lay) {
		c.calFound = false;
		c.calCopies = [];
		return;
	}
	if (lay.area) {
		c.calArea = c.q128 ? c.q128.subarray(0, lay.area) : await c.stub.dump("q128", 0, lay.area, { progress });
		const at = c7.findCalibration(c.calArea, lay);
		c.calFound = at >= 0;
		c.calCopies = c.calFound ? [{ file: "calibration.bin", what: "c7000-calibration", addr: at, data: c.calArea.slice(at, at + 0x1000) }] : [];
		return;
	}
	const sector = async (mem, addr, whole) => (whole ? whole.slice(addr, addr + 0x1000) : await c.stub.dump(mem, addr, addr + 0x1000, { progress }));
	const inNand = await c7.findNandCalibration((a) => sector("nand", a, c.q128), lay);
	const copies = [
		{ where: "nand", file: "calibration.bin", what: "c7000-calibration-nand", ...inNand },
		{ where: "progmem", file: "calibration-program-memory.bin", what: "c7000-calibration-progmem", addr: C().progmem_base + lay.progmem,
			data: await sector("progmem", lay.progmem, c.progmem) }];
	const { found, missing, keep } = c7.calibrationCopies(copies, lay.magic);
	c.calFound = found;
	c.calMissing = missing;
	c.calCopies = keep.map(({ where, ...p }) => p);
}

// The notice for a calibration found in one copy only, or null
const calOneCopy = (c) => (c.calMissing ? notice(t("flash.c7.backup.cal_one_copy", { where: t(`flash.c7.cal_where_${c.calMissing}`) }), "info") : null);

// The backup choices, shared by the install's first step and the backup task: the program memory, the factory
// calibration and the whole data memory, each with its size from the board profile. The data memory holds the
// calibration (a NAND radio's main copy), so choosing that one includes it; a program memory that holds a calibration
// copy says so. Each says how long it takes; refresh() says it again once the radio has counted its blank sectors
// (sizeUp).
function backupOptions(want, { firstInstall = false, requireFull = false, text = (k) => t(`flash.c7.backup.${k}_text`) } = {}) {
	const box = {}, times = {};
	// restore writes back the program memory only (restoreView): without it the backup can't restore the radio's firmware
	const noProgmem = notice(t("flash.c7.backup.no_progmem"), "info");
	const showNote = () => { noProgmem.hidden = !!want.progmem; };
	const opt = (k, title, why, disabled = false) => h("label", { class: "toggle" },
		box[k] = h("input", { type: "checkbox", checked: want[k], disabled, onchange: (e) => {
			want[k] = e.target.checked;
			if (k === "q128" && box.cal) { box.cal.checked = want.cal || want.q128; box.cal.disabled = want.q128; }
			showNote();
		} }),
		h("span", {}, h("b", {}, title), h("span", { class: "why" }, why, " ", times[k] = h("span", { "data-time": k }))), h("span"));
	const mb = (n) => `${n / 0x100000} MB`;
	const calSpan = calLayout()?.area || 0x2000;	// the codeplug area, or the two copies
	const spans = { progmem: ["progmem", progSize()], cal: [dataMem(), calSpan], q128: [dataMem(), dataSize()] };
	const refresh = () => { for (const [k, el] of Object.entries(times)) el.textContent = readTime(...spans[k]); };
	const calInProgmem = calLayout()?.progmem !== undefined;
	const el = h("div", {},
		calInProgmem ? opt("progmem", t("flash.c7.check.opt_progmem_whole", { size: mb(progSize()) }), t("flash.c7.check.opt_progmem_whole_text"), firstInstall || requireFull)
			: opt("progmem", t("flash.c7.check.opt_progmem", { size: mb(progSize()) }), text("progmem"), firstInstall || requireFull),
		hasCal() ? opt("cal", t("flash.c7.check.opt_cal"), t(calInProgmem ? "flash.c7.check.opt_cal_copies_text" : "flash.c7.check.opt_cal_text"), want.q128) : null,
		opt("q128", t("flash.c7.check.opt_q128", { size: mb(dataSize()) }), text("q128"), requireFull), noProgmem);
	if (box.cal) box.cal.checked = want.cal || want.q128;
	showNote();
	refresh();
	el.refresh = refresh;
	return el;
}

// What the install's first step reads unless the user changes it: on a first install the program memory (required) and
// the calibration, on a RadioFoundry update only what it needs (the codec slot) and the calibration. All channels and
// settings only when asked: the whole data memory at 115200 baud can take many minutes.
export const backupChoices = (firstInstall, cal) => ({ progmem: firstInstall, cal, q128: false });

const dataSize = () => session().stub?.size?.[dataMem()] || c7.dataMemSize(S().radio, dataMem(), MEM[dataMem()].size);	// a whole data memory read (Stub.dump)

// How long reading bytes of a memory takes (c7.readSeconds): from the radio's own count of its blank sectors once
// there is one, the cable's rate measured on this radio once something was read, else the board's stated rate or the
// worst case (every sector used)
const estimateFor = (mem, bytes) => c7.readSeconds(bytes, { sizing: session().size?.[mem], rate: session().rate,
	plainRate: mem === "progmem" ? flash().read_rate : null });
const secondsFor = (mem, bytes) => estimateFor(mem, bytes).seconds;

// A range where packing makes a minute or more of difference: how much of a memory is used is counted, how well it
// packs is not (a full contacts list may take three times as long as the short end)
function readTime(mem, bytes) {
	const { seconds: s, least, upTo } = estimateFor(mem, bytes);
	if (upTo) return t("flash.c7.time_upto_min", { n: Math.max(1, Math.ceil(s / 60)) });
	const lo = Math.max(1, Math.round((least ?? s) / 60)), hi = Math.round(s / 60);
	if (s - (least ?? s) >= 60 && lo < hi) return t("flash.c7.time_range_min", { lo, hi });
	return s < 60 ? t("flash.c7.time_s", { n: Math.max(5, Math.round(s / 5) * 5) }) : t("flash.c7.time_min", { n: Math.round(s / 60) });
}

// Count the blank sectors of the memories the choices read, once per connection, so their times are this radio's
// (a few seconds; capped by c7.blankCount's deadline). Nothing else may use the stub meanwhile: quiet() ends it first.
function sizeUp(c) {
	if (!c.stub || viaIap()) return Promise.resolve();
	c.stopSizing = false;
	return (c.sizing ||= (async () => {
		c.size ||= {};
		const stop = () => c.stopSizing;
		try {
			c.size.progmem ||= await c7.blankCount(c.stub, "progmem", 0, progSize(), { stop });
			if (!stop()) c.size[dataMem()] ||= await c7.blankCount(c.stub, dataMem(), 0, dataSize(), { stop });
		} catch (e) {
			c.log.add(`counting blank sectors: ${e.message}`);	// the estimates stay the fixed ones
		} finally {
			c.sizing = null;
		}
	})());
}

// After sizeUp: whether the step that asked still has its radio. Start over during the count (a lost cable makes it
// slow) clears the radio and the session, and the late refresh threw on the radio's read rate (OPENDIGITALRADIO-39)
const sizedFor = (c) => S().c7 === c && !!S().radio;

// Before anything else talks to the stub: the count stops after the window it is on
async function quiet(c) {
	c.stopSizing = true;
	await c.sizing;
	// the connection may have dropped meanwhile (the cable pulled, the count failing on a lost device): said plainly
	if (!c.stub) throw new StubError(t("flash.c7.write.lost"));
}

function beginArtworkTransfer(c) {
	if (c.artworkBusy || c.reading) return null;
	c.artworkBusy = c.reading = true;
	let done;
	c.readDone = new Promise((resolve) => { done = resolve; });
	return () => { c.artworkBusy = c.reading = false; done(); };
}

async function readProgramBackup(c, stub, opts) {
	c.artworkProgramUid = null;
	const before = boardId() === "dm32" ? await artworkDataUid(stub).catch(() => null) : null;
	const data = await stub.dump("progmem", 0, progSize(), opts);
	const after = before ? await artworkDataUid(stub).catch(() => null) : null;
	if (before && before === after) c.artworkProgramUid = before;
	return data;
}

async function readDataBackup(c, stub, opts) {
	c.artworkBackupUid = null;
	const before = boardId() === "dm32" ? await artworkDataUid(stub).catch(() => null) : null;
	const data = await stub.dump(dataMem(), 0, dataSize(), opts);
	const after = before ? await artworkDataUid(stub).catch(() => null) : null;
	if (before && before === after) c.artworkBackupUid = before;
	return data;
}

export function resourceSteps(initial = {}, log) {
	const names = ["backup", "inspect", "firmware", "resources", "verify"];
	const rows = {};
	const summary = h("p", { class: "flash-progress-summary small muted", "aria-live": "polite" });
	const bar = progressBar({ stay: false, label: t("flash.resource.steps_title") });
	const activityLine = h("div", { class: "flash-progress-activity" }, bar.el);
	bar.el.hidden = true;
	let active, lastActivity;
	const list = h("ol", { class: "flash-progress-stages" }, names.map((name) => {
		const title = t(`flash.resource.step_${name}`);
		const status = h("span", { class: "small muted" });
		const row = h("li", {}, h("b", {}, title), status);
		rows[name] = { row, status, title };
		return row;
	}));
	const set = (name, state, logChange = true) => {
		const stage = rows[name];
		if (stage.row.dataset.state === state) return;
		stage.row.dataset.state = state;
		const label = t(`flash.resource.state_${state}`);
		stage.status.textContent = state === "skip" ? t("flash.resource.compact_skip") : label;
		if (state !== "run" && name === active) {
			bar.stop();
			bar.el.hidden = true;
			active = lastActivity = null;
		}
		const processed = names.filter((key) => ["ok", "skip"].includes(rows[key].row.dataset.state)).length;
		const count = t("flash.resource.progress_summary", { done: processed, total: names.length });
		if (summary.textContent !== count) summary.textContent = count;
		if (logChange && state !== "run") flashLogEvent(log, `${stage.title} · ${label}`);
	};
	for (const name of names) set(name, initial[name] || "wait", false);
	const work = (name, label) => {
		set(name, "run");
		const title = rows[name].title;
		if (active !== name || lastActivity !== label) flashLogEvent(log, title === label ? label : `${title} · ${label}`);
		active = name;
		lastActivity = label;
		bar.el.hidden = false;
		bar.start(label);
	};
	return { el: h("section", { class: "flash-transfer-progress" },
		h("header", {}, h("h3", {}, t("flash.resource.steps_title")), summary), list, activityLine), set, work,
		update(name, done, total, label, activity = label) {
			if (active !== name || lastActivity !== activity) work(name, activity);
			// A substep reaching its limit does not complete the stage.
			if (total && Math.round(100 * done / total) < 100) bar.set(done, total, label);
			else bar.start(label);
		},
	};
}

function flashLogEvent(log, message) {
	log?.add(`[${new Date().toLocaleTimeString()}] ${message}`);
}

function flashLog(log) {
	log.el.setAttribute("tabindex", "0");
	log.el.setAttribute("aria-label", t("flash.resource.log"));
	return h("section", { class: "flash-operation-log" }, h("h3", {}, t("flash.resource.log")), log.el);
}

// Read only the CRC table first. When the published image supplies unchanged bytes, reconstruct the compatible backup
// from it and the differing sectors read from the radio.
async function inspectResourceUpdate(io, expected, progress) {
	const checks = resourceChecksumTable(expected);
	let area, image, changes;
	if (checks) {
		const size = checks.length * SECTOR;
		const actual = await io.checksums(RESOURCE_BASE, size, (d, n) => progress(d, n, false));
		const different = checks.flatMap((crc, i) => crc === actual[i] ? [] : [i * SECTOR]);
		changes = resourceChanges(different);
		if (!different.length) return { valid: true, updateNeeded: false, changes };
		if (size === RESOURCE_AREA && different.length * 2 <= checks.length) {
			image = await loadPublishedResources(expected);
			area = paddedResourceImage(image);
			for (const off of different) {
				const bytes = await io.read(RESOURCE_BASE + off, SECTOR);
				if (crc32(bytes) !== actual[off / SECTOR]) throw new Error("a resource sector changed during inspection");
				area.set(bytes, off);
			}
		}
	}
	area ??= await io.read(RESOURCE_BASE, RESOURCE_AREA, progress);
	const baseSize = expected.size >= RESOURCE_IMAGE_SIZE ? RESOURCE_IMAGE_SIZE : RESOURCE_IMAGE_OLD_SIZE;
	try {
		validateResourceImage(area.subarray(0, RESOURCE_IMAGE_OLD_SIZE));
		if (baseSize === RESOURCE_IMAGE_SIZE)
			validateResourceImage(area.subarray(0, baseSize), { ignorePairChecks: true });
	} catch { return { valid: false, updateNeeded: false }; }
	const size = expected.size ?? RESOURCE_IMAGE_OLD_SIZE;
	let updateNeeded = true;
	try {
		const installed = area.subarray(0, size);
		validateResourceImage(installed);
		updateNeeded = await sha256(installed) !== expected.sha256;
	} catch { /* the current resource needs repair */ }
	return { valid: true, updateNeeded, area, image, changes };
}

export function checkView() {
	const c = session();
	const out = h("div", { class: "flasher" });
	const forward = S().forward;
	// through the factory update mode nothing of the stub runs: the radio is off until the install's own step
	const top = radioTop(S().radio, viaIap() ? { led: "off", screen: "any" } : { led: "wait", screen: screenNow() });
	const firstInstall = !c.rfoundry;
	if (boardId() === "dm32" && viaIap() && ["install", "update"].includes(S().task)) {
		forward(null);
		return panel(t("flash.c7.check.title"), notice(t("flash.c7.check.dm32_no_full_backup"), "bad"));
	}
	// A verified resource layout can be kept on a later update without another full data backup.
	const dm32Flow = boardId() === "dm32" && ["install", "update"].includes(S().task) && !viaIap();
	const start = S().dm32AutoStart;
	if (dm32Flow && start?.task === S().task && start.firmware === S().firmware?.image) {
		c.autoInstall = { ...start, step: S().step, write: false };
		S().dm32AutoStart = null;
	}
	const oldFeatures = new Set(String(c.rfoundry?.features || "").split(","));
	const checkingLayout = dm32Flow && S().task === "update" && c.resourceLayout === undefined && c.stub &&
		supportsResources(S().firmware?.image) && oldFeatures.has("CJK_RESOURCE") && oldFeatures.has("APRS_RESOURCE");
	const keepLayout = S().task === "update" && c.resourceLayout === true && supportsResources(S().firmware?.image);
	const requireFull = dm32Flow && (!keepLayout || S().updateBackup);
	const update = S().task === "update" && !S().updateBackup && !requireFull;
	const want = (S().c7want ||= update ? { progmem: false, cal: false, q128: false } : backupChoices(firstInstall, hasCal()));
	if (requireFull) {
		want.progmem = true;
		want.q128 = true;
		if (c.analysis && !(c.progmem && c.q128)) c.analysis = null;
	}
	if (viaIap() && !c.analysis) c.analysis = { firmware: "unknown", slot: null, codec: null };
	const items = {};
	const item = (key, title) => (items[key] = h("li", { "data-state": "" }, h("span", {}, h("b", {}, title), h("span", { class: "small muted" }))));
	const say = (key, state, text = "") => {
		items[key].dataset.state = state;
		items[key].querySelector(".small").textContent = text;
	};
	const checks = h("ul", { class: "c7-checks" }, item("progmem", t("flash.c7.check.progmem")), item("cal", t("flash.c7.check.cal")),
		item("q128", t("flash.c7.check.q128")), item("what", t("flash.c7.check.what")), item("codec", t("flash.c7.check.codec")), item("saved", t("flash.c7.check.saved")));
	const prog = progressBar({ stay: false });
	const status = h("div");
	const artworkStatus = h("div");
	const soundStatus = h("div");
	const artworkPrompt = h("div", { class: "flash-artwork-prompt", "aria-live": "polite" });
	const resourceStatus = h("div", { "aria-live": "polite" });
	const resourceConfirm = h("div", { "aria-live": "polite" });
	const flow = dm32Flow && supportsResources(S().firmware?.image) ? resourceSteps({
		backup: c.backupSaved || (!requireFull && c.resourceNeedsUpdate) ? "ok" : requireFull ? "wait" : "skip",
		inspect: c.artworkReady && ((keepLayout && !c.resourceNeedsUpdate) || c.resourcePlan) ? "ok" : "wait",
		resources: keepLayout && !c.resourceNeedsUpdate ? "skip" : "wait",
	}, c.log) : null;
	const track = (name, done, total, label) => flow ? flow.update(name, done, total, label) : prog.set(done, total, label);
	const backupProgress = { set: (done, total, label) => track("backup", done, total, label) };
	const options = backupOptions(want, { firstInstall, requireFull,
		text: (k) => t(k === "q128" ? "flash.c7.check.opt_q128_text" : firstInstall ? "flash.c7.check.opt_progmem_first" : "flash.c7.check.opt_progmem_text") });
	const oneClick = dm32Flow && S().task === "install" && supportsResources(S().firmware?.image);
	const resourceOverview = dm32Flow && !checkingLayout ? notice(t(!supportsResources(S().firmware?.image) ? "flash.resource.overview_unsupported" :
		oneClick ? "flash.resource.overview_install_auto" : c.resourceNeedsUpdate ? "flash.resource.overview_update" : keepLayout ? "flash.resource.overview_keep" : "flash.resource.overview_migration"), "info") : null;
	const installed = c.rfoundry?.version?.release || c.rfoundry?.git;
	const selected = S().firmware?.manifest?.version;
	const comparison = keepLayout && c.resourceChanges ? h("p", { class: "small muted" }, t("flash.resource.comparison", {
		current: installed || "—", selected: selected || "—",
		font: t(c.resourceChanges.font ? "flash.resource.change" : "flash.resource.keep"),
		icons: t(c.resourceChanges.icons ? "flash.resource.change" : "flash.resource.keep"),
	})) : null;
	const checkStep = S().step;
	const run = button(t(oneClick ? "flash.c7.check.install_all" : "flash.c7.check.run"), () => {
		if (oneClick) c.autoInstall = { task: "install", firmware: S().firmware.image, step: checkStep, write: false, storageConfirmed: true };
		go();
	}, { primary: true });
	// A first install may take the codec from the stock file instead of the program memory read: before the reading
	// starts, or by stopping it. The firmware in the radio is then not backed up; the stock file restores it.
	const canSkip = firstInstall && !viaIap() && !!c.stub && !requireFull;
	let reading = null;	// the program memory read's AbortController, while it runs
	const skipTitle = h("b");
	const skip = canSkip ? h("div", { class: "notice action" }, h("p", {}, skipTitle),
		h("p", {}, t("flash.c7.check.skip_text")), button(t("flash.c7.check.skip_button"), () => go({ skipFirmware: true }))) : null;
	// the time the way out saves: the program memory read, less the codec area it still reads
	const refreshSkip = () => {
		const lay = C().boards[boardId()];
		const saved = secondsFor("progmem", progSize()) - secondsFor("progmem", lay.slot[1] - lay.slot[0]);
		skipTitle.textContent = saved < 90 ? t("flash.c7.check.skip_title_s", { n: Math.max(10, Math.round(saved / 10) * 10) })
			: t("flash.c7.check.skip_title", { n: Math.round(saved / 60) });
	};
	if (skip) refreshSkip();
	const stopRead = canSkip ? button(t("flash.c7.check.skip_stop"), () => reading?.abort()) : null;
	if (stopRead) stopRead.hidden = true;
	const checkDetails = h("div", { class: flow ? "flash-transfer-main" : "" }, dm32Flow && requireFull && !keepLayout && !checkingLayout && supportsResources(S().firmware?.image) ?
			h("div", { class: "notice info" }, h("strong", {}, t("flash.resource.migration_time_title")),
				h("p", {}, t("flash.resource.migration_time_text"))) : null,
			flow ? null : prog.el, resourceConfirm, comparison,
			checkingLayout ? null : h("p", {}, t(viaIap() ? "flash.iap.check_lead" : requireFull ? "flash.c7.check.lead_dm32_full" : firstInstall ? "flash.c7.check.lead_first" : "flash.c7.check.lead_update")), resourceOverview,
			oneClick ? notice(t("flash.c7.check.install_all_text"), "warn") : null,
			firstInstall && !viaIap() && !S().radio.flash.stock_download ? h("div", { class: "notice action" }, h("p", {}, h("b", {}, t("flash.c7.check.only_copy"))), h("p", {}, t("flash.c7.check.only_copy_text"))) : null,
			skip, checkingLayout ? null : options,
			checks, stopRead, status, artworkStatus, soundStatus, resourceStatus, cableBanner());
	out.append(panel(t("flash.c7.check.title"), flow?.el, h("div", { class: flow ? "c7-grid flash-transfer-grid" : "c7-grid" },
		flow ? h("div", { class: "flash-transfer-checks" }, artworkPrompt, checkDetails) : checkDetails,
		flow ? flashLog(c.log) : null, top.el)));
	// before the reading the choices say what happens; once it starts the progress list takes their place
	checks.hidden = prog.el.hidden = true;
	const started = () => {
		checks.hidden = prog.el.hidden = false;
		options.hidden = true;
		if (skip) skip.hidden = true;
	};
	forward(run);
	// The running firmware selects the update route; the resource checks decide what can stay in place.
	if (checkingLayout) {
		run.disabled = true;
		if (c.resourceCheckError) {
			flow?.set("inspect", "bad");
			fill(status, errorNotice(t("flash.resource.failed", { error: c.resourceCheckError })));
			forward(button(t("flash.resource.retry"), () => { c.resourceCheckError = null; ctx.render(); }, { primary: true }));
			return out;
		}
		flow?.work("inspect", t("flash.resource.check_existing"));
		fill(status, notice(t("flash.resource.check_existing"), "info"));
		if (!c.resourceCheck) {
			const stub = c.stub;
			c.resourceCheck = (async () => {
				let result = { valid: false }, selection = null, error = null;
				const finish = beginArtworkTransfer(c);
				try {
					if (!finish) throw new Error("another operation is using the loader");
					await busy(true); await quiet(c);
					const expected = S().data.site?.dm32_resources;
					if (expected?.sha256) {
						const io = await resourceStubIO(stub), uid = await io.uid();
						if (!uid) throw new Error("the radio could not be identified");
						result = await inspectResourceUpdate(io, expected, (done, total, verify) =>
							track("inspect", verify ? 90 * total + 9 * done : done * 90, total * 100, t("flash.resource.check_existing")));
						if (await io.uid() !== uid) throw new Error("the radio changed during resource inspection");
						if (result.valid && result.updateNeeded) {
							flow?.work("inspect", t("flash.resource.saving_backup"));
							const meta = { radio: { board: "dm32", name: S().radio.name, chip: { uid } },
								resource_identity_verified: true, contents: "dm32-resource-area" };
							const data = await makeBundle(meta, [{ file: "resource-area.bin", what: "dm32-resource-area",
								addr: RESOURCE_BASE, data: result.area, complete: true }], { git: S().data.site.git, url: location.origin });
							const name = `DM32_Resource_Backup_${new Date().toISOString().slice(0, 10)}.zip`;
							const image = result.image ? { name: expected.path.split("/").at(-1), data: result.image, published: true } : null;
							if (S().c7 !== c || c.stub !== stub) return;
							download(name, data, "application/zip");
							selection = { backup: { name, data }, image, autoStarted: false };
						}
					} else result.valid = await resourceLayoutVerified(stub);
				} catch (e) { error = ctx.errorText(e); }
				finally { if (finish) { finish(); await busy(false); } }
				if (S().c7 === c && c.stub === stub) {
					c.resourceCheckError = error;
					if (error) {
						flow?.set("inspect", "bad");
						if (flow) flashLogEvent(c.log, error);
					} else if (result.valid && !result.updateNeeded) flow?.set("inspect", "ok");
					if (!error) {
						c.resourceLayout = result.valid;
						c.resourceNeedsUpdate = !!result.updateNeeded;
						c.resourceChanges = result.changes;
						if (selection) c.resourceSelection = selection;
						if (c.resourceLayout) S().c7want = null;
					}
					c.resourceCheck = null;
					ctx.render();
				}
			})();
		}
		return out;
	}
	// an update without a backup has nothing to choose: the codec slot is read at once, once per cable session (after a
	// failed read the button retries; go() refuses a second read while one runs)
	if (!c.analysis && (update || (dm32Flow && c.autoInstall))) {
		if (!c.autoRead) setTimeout(() => {
			if (!dm32Flow || (out.isConnected && S().c7 === c && S().step === checkStep)) go();
		}, 0);
		c.autoRead = true;
	}
	// this radio's own times for the choices, counted while the user reads them
	else if (!c.analysis) sizeUp(c).then(() => { if (!sizedFor(c)) return; options.refresh(); if (skip) refreshSkip(); });

	async function go({ skipFirmware = false } = {}) {
		if (c.reading) return;	// a read started from an earlier drawing of this step still runs on the cable
		// the loader went away (a failed try below dropped it): back to the connect step, which finds the radio again
		if (!viaIap() && await stale(c)) {
			S().step--;
			return ctx.render();
		}
		c.reading = true;
		// Back to the connect step while this read runs: that step stops it (leaveRead) and waits for it (readDone)
		// before it talks to the stub. Both on the cable at once broke each other's frames (Sentry OPENDIGITALRADIO-1F)
		const left = (c.leaveRead = new AbortController());
		let ended;
		c.readDone = new Promise((r) => { ended = r; });
		run.disabled = true;
		diag.note(...crumbs.c7Check(want, { skipFirmware, firstInstall, how: c.how || null, rate: c.rate ? Math.round(c.rate) : null }));
		started();
		if (requireFull) flow?.work("backup", t("flash.c7.check.reading"));
		await busy(true);
		top.set({ led: "busy", screen: screenNow() });
		const lay = C().boards[boardId()];
		// a read that keeps failing says so from the second try, in the progress line, until a sector comes through
		let last = [0, 1];
		const bar = (label) => (d, n) => { last = [d, n]; if (!flow || requireFull) backupProgress.set(d, n, label); };
		const retrying = (fails, max) => {
			const label = t("flash.c7.check.retrying", { n: fails, max });
			if (flow && requireFull) flow.work("backup", label);
			else if (!flow) prog.set(last[0], last[1], label);
		};
		try {
			await quiet(c);
			const st = c.stub;
			let t0 = performance.now();
			if (want.progmem && !skipFirmware) {
				say("progmem", "run", t("flash.c7.check.reading"));
				reading = canSkip ? new AbortController() : null;
				if (reading) left.signal.addEventListener("abort", () => reading?.abort(), { once: true });
				if (stopRead) stopRead.hidden = false;
				try {
					c.progmem = await readProgramBackup(c, st, { signal: reading?.signal || left.signal, onRetry: retrying, progress: (d, n, s) => {
						bar(t("flash.c7.check.progmem"))(d, n);
						c.rate = s.wire / Math.max(0.5, (performance.now() - t0) / 1000);
					} });
				} catch (e) {
					if (!reading?.signal.aborted || left.signal.aborted) throw e;
					skipFirmware = true;	// stopped by the user: on to the stock file
					diag.note("firmware read stopped for the stock file");
					c.progmem = null;
					await st.drain();
				} finally {
					reading = null;
					if (stopRead) stopRead.hidden = true;
				}
			}
			if (c.progmem) {
				c.slot = c.progmem.subarray(lay.slot[0], lay.slot[1]);
				await ctx.noteReadout(c.progmem);
				say("progmem", "ok", t("flash.c7.check.progmem_done", { sha: (await sha256(c.progmem)).slice(0, 12) }));
			} else {
				say("progmem", "run", t("flash.c7.check.reading_slot"));
				c.slot = await st.dump("progmem", lay.slot[0], lay.slot[1], { signal: left.signal, onRetry: retrying, progress: bar(t("flash.c7.check.slot")) });
				say("progmem", "skip", t(skipFirmware ? "flash.c7.check.progmem_stock" : "flash.c7.check.progmem_skipped"));
			}
			if (boardId() === "dm32") {
				const io = await artworkStubIO(st);
				c.artworkReserve = artworkBanksToReserve(classifyArtworkBanks(await io.read(ARTWORK_BASE, ARTWORK_AREA)));
				c.artworkReady = c.artworkReserve.length === 0;
			}
			if (want.q128) {
				say("q128", "run", t("flash.c7.check.reading"));
				t0 = performance.now();
				c.q128 = await readDataBackup(c, st, { signal: left.signal, onRetry: retrying, progress: bar(t("flash.c7.check.q128")) });
				c.nandEcc = st.ecc;
				say("q128", "ok", t("flash.c7.check.q128_done", { sha: (await sha256(c.q128)).slice(0, 12) }));
			} else say("q128", "skip", t("flash.c7.check.q128_skipped"));
			if (want.cal || want.q128) {
				say("cal", "run", t("flash.c7.check.reading"));
				await readCalibration(c, backupProgress);
				say("cal", c.calFound ? "ok" : "bad", !c.calFound ? t("flash.c7.check.cal_missing")
					: c.calMissing ? t("flash.c7.check.cal_one_copy", { where: t(`flash.c7.cal_where_${c.calMissing}`) }) : t("flash.c7.check.cal_done"));
			} else say("cal", "skip", t("flash.c7.check.q128_skipped"));
			if (requireFull) flow?.work("backup", t("flash.resource.saving_backup"));
			if (!flow) prog.set(1, 1, t("flash.c7.check.done"));
			top.set({ led: "wait", screen: screenNow() });

			// what runs on the radio, and its codec
			const slotInfo = await c7.parseSlot(C(), boardId(), c.slot);
			// without the program memory: RadioFoundry (an update), or a first install whose codec comes from the stock file
			c.analysis = c.progmem ? await c7.analyze(c.progmem, C(), boardId())
				: { firmware: c.rfoundry ? "rfoundry" : "unknown", notRead: !c.rfoundry, slot: slotInfo, codec: null };
			const fw = c.analysis.firmware;
			say("what", c.analysis.notRead ? "skip" : fw === "unknown" ? "bad" : "ok", c.rfoundry ? t("flash.c7.check.is_rfoundry", { git: c.rfoundry.git }) : fwName(c));
			if (slotInfo) {
				c.slotBytes = c.slot.slice(0, slotInfo.length);
				await putBlob(store("slot"), c.slotBytes);
			}
			// redundancy: before anything is written, this browser keeps the program memory and the codec
			if (c.progmem) {
				const kept = await putBlob(store(firstInstall ? "progmem-before-rfoundry" : "progmem"), c.progmem);
				if (c.analysis.codec) await putBlob(store("slot"), c7.slotBytes(C(), boardId(), c.analysis.codec));
				await saveBundle();
				say("saved", "ok", t(kept ? "flash.c7.check.saved_both" : "flash.c7.check.saved_download", { name: c.backupName }));
			} else if (c.q128 || (c.analysis.notRead && c.calCopies)) {
				// what was read is saved even without the program memory: the data memory chosen, or the calibration
				await saveBundle();
				say("saved", "ok", t("flash.c7.check.saved_as", { name: c.backupName }));
			} else say("saved", c.slotBytes ? "ok" : "skip", c.slotBytes ? t("flash.c7.check.saved_slot") : "");
			if (requireFull) flow?.set("backup", "ok");
			await decideView();
		} catch (e) {
			c.autoInstall = null;
			if (left.signal.aborted) return;	// the user left the step: nothing to say here, and the stub is the connect step's
			if (requireFull) flow?.set("backup", "bad");
			if (flow) flashLogEvent(c.log, ctx.errorText(e));
			say("progmem", items.progmem.dataset.state === "run" ? "bad" : items.progmem.dataset.state);
			fill(status, errorNotice(t("flash.c7.check.failed", { error: ctx.errorText(e) })), retryHelp());
			if (!viaIap()) await stale(c, { ask: true });	// Try Again then starts at the connect step
			run.disabled = false;
		} finally {
			c.reading = false;
			c.leaveRead = null;
			await busy(false);
			ended();
			if (c.autoInstall && S().c7 === c && S().step === c.autoInstall.step && c.resourceSelection && !c.resourcePlan) {
				c.resourceSelection.autoStarted = false;
				resourcePanel();
			}
		}
	}

	// The codec: kept, carried over from the stock firmware, taken from this browser or a file, or (if asked) none
	async function decideView() {
		const saved = await getBlob(store("slot"));
		const slotInFlash = c.slotBytes && (await c7.parseSlot(C(), boardId(), c.slotBytes)) ? c.slotBytes : null;
		// a version 1 slot from before the codec moved, on the radio or saved here, rebuilt (c7000v1.js, temporary)
		const movedSlot = slotInFlash ? null : (await upgradeSlot(C(), boardId(), c.slot)) || (saved ? await upgradeSlot(C(), boardId(), saved) : null);
		c.decision = await c7.decide(C(), boardId(), { slotInFlash, movedSlot, savedSlot: saved, flashCodec: c.analysis.codec, fileCodec: c.fileCodec,
			allowNone: S().c7none });
		const d = c.decision;
		diag.note(...crumbs.c7Decision(d, c.analysis, c.fileCodec));
		const text = !d ? t("flash.c7.codec.missing") : d.mode === "keep" ? t("flash.c7.codec.keep")
			: d.mode === "none" ? t("flash.c7.codec.none") : t(`flash.c7.codec.from_${d.source}`, { name: d.name || "", tag: String(d.tag ?? "").padStart(3, "0") });
		// a first install that skipped the program memory read expects the codec from the stock file: not a problem yet
		const waiting = !d && c.analysis.notRead;
		say("codec", d ? (d.mode === "none" ? "bad" : "ok") : waiting ? "skip" : "bad", waiting ? t("flash.c7.codec.from_stock_next") : text);
		// any vendor file: a .bin, a readout or the vendor's zip, opened as on every radio's page (vendorfile.js)
		// a file that gives no codec is explained (explain.js), with what each file in the pick is; what was picked goes into
		// error reports (S.vendorPick)
		// a file that fails leaves a fresh picker under its notice, so another file can be tried
		const makePick = () => filePicker(t("flash.c7.codec.pick"), ".bin,.zip", async (f) => {
			let opened = null;
			try {
				S().vendorPick = { picked: { name: f.name, size: f.data.length, sha256: await sha256(f.data) }, opened: null, problem: null };
				opened = await openVendorFile(f.name, f.data, ctx.fb(), boardId());
				S().vendorPick.opened = opened;
				// the file for a problem report and the trail, as on the other radios' codec step
				S().picked = { name: f.name, data: f.data };
				// a pick with no file for this radio logs why, not an empty record
				diag.note(...crumbs.filePicked(S().vendorPick.picked, opened.best || { problem: pickProblem(opened, boardId()), why: whyNot(opened) }));
				const got = opened.best?.match;
				if (got?.kind !== "codec") {
					const lines = describeVendorFile(opened, ctx.fb(), boardId());
					// the file picker and the install without the codec stay under the problem: another file is one click away
					fill(status, ctx.problemNotice(pickProblem(opened, boardId()), { offer: analysisCandidate(opened, ctx.fb(), boardId()) }),
						h("details", { class: "small" }, h("summary", {}, t("flash.codec.stock_report")), h("ul", {}, lines.map((l) => h("li", {}, l)))), action());
					return;
				}
				c.fileCodec = got.codec;
				S().vendorPick.decision = { mode: "write", source: "file" };
				await decideView();
			} catch (e) {
				// a codec the page identified but can't put in the slot (no map, a check failing): the file is offered
				c.fileCodec = null;
				const used = opened?.best;
				fill(status, ctx.failureNotice(e, used ? { name: used.path.split("/").pop(), data: used.data } : null), action());
			}
		});
		// the way to a codec: pick a file, or go on without one. Drawn again, with a fresh picker, under a pick that gave none
		const action = () => d ? null : h("div", { class: "notice action" }, h("strong", {}, t("flash.c7.codec.action")), h("p", {}, codecActionText()), makePick(),
			boardId() === "dm32" ? h("details", { class: "small" }, h("summary", {}, t("flash.stock_guide.title")),
				h("p", {}, t("flash.stock_guide.when")), h("p", {}, t("flash.stock_guide.how")),
				h("p", {}, h("a", { href: "https://baofeng.s3.amazonaws.com/Baofeng_DM-32UV_Firmware_v1.01.048.zip", target: "_blank", rel: "noopener" }, t("flash.stock_guide.download")),
					" · ", h("a", { href: "https://www.baofengradio.com/pages/download", target: "_blank", rel: "noopener" }, t("flash.stock_guide.source")))) : null,
			h("p", { class: "small" }, h("a", { href: "#", onclick: async (e) => { e.preventDefault(); S().c7none = true; await decideView(); } }, t("flash.c7.codec.without"))));
		fill(status, untriedOffer(c), action(),
			d && d.mode === "none" ? noCodecNotice(c.analysis?.notRead) : null,
			c.progmem ? h("p", { class: "small" }, h("a", { href: "#", onclick: (e) => { e.preventDefault(); saveBundle(); } }, t("flash.c7.check.download_again"))) : null,
			flow ? null : h("details", { class: "small" }, h("summary", {}, t("flash.c7.log")), c.log.el));
		const resourceRequired = dm32Flow && supportsResources(S().firmware?.image) && (!keepLayout || c.resourceNeedsUpdate);
		const resourceReady = c.resourcePlan?.firmware === S().firmware?.image;
		const imageReady = (!resourceRequired || resourceReady) && await artworkGate() && soundGate();
		if (imageReady) flow?.set("inspect", "ok");
		resourcePanel();
		forward(button(t("flash.nav.to_write"), () => { if (!c.reading) ctx.next(); },
			{ primary: true, disabled: !d || !imageReady || (resourceRequired && !resourceReady) }));
		// Continue only after the backup, identity checks and resource validation have all finished.
		const automatic = c.autoInstall;
		if (automatic && d && d.mode !== "none" && imageReady && (!resourceRequired || resourceReady) &&
		    (!requireFull || c.backupSaved) && !automatic.write) {
			automatic.write = true;
			automatic.needsFullBackup = requireFull;
			automatic.needsResourcePlan = resourceRequired;
			setTimeout(async () => {
				await c.readDone;
				if (!out.isConnected || S().c7 !== c || S().step !== automatic.step || c.autoInstall !== automatic ||
				    S().firmware?.image !== automatic.firmware || !c.stub ||
				    (automatic.needsFullBackup && !c.backupSaved) ||
				    (automatic.needsResourcePlan && c.resourcePlan?.firmware !== automatic.firmware)) {
					if (c.autoInstall === automatic) c.autoInstall = null;
					return;
				}
				ctx.next();
			}, 0);
		}
		// an update that keeps the codec has nothing to decide here: on to the write, once (Back still shows this step)
		if (update && !dm32Flow && d?.mode === "keep" && imageReady && !resourceRequired && !c.autoNext) {
			c.autoNext = true;
			ctx.next();
		}
	}

	function resourcePanel() {
		fill(resourceStatus);
		fill(resourceConfirm);
		const fw = S().firmware;
		if (boardId() !== "dm32" || !["install", "update"].includes(S().task) || viaIap() || !c.stub || !supportsResources(fw?.image) ||
		    (keepLayout && !c.resourceNeedsUpdate)) {
			c.resourcePlan = null;
			return;
		}
		const selection = (c.resourceSelection ||= { backup: null, image: null, autoStarted: false });
		if (!selection.backup && S().lastBackup?.data)
			selection.backup = { name: S().lastBackup.name, data: S().lastBackup.data };
		const result = h("div");
		const meta = S().data.site?.dm32_resources;
		if (!selection.image && !selection.loading && !selection.loadError && meta) {
			selection.loading = true;
			flow?.work("inspect", t("flash.resource.downloading"));
			loadPublishedResources(meta).then((image) => {
				if (c.resourceSelection === selection && S().firmware?.image === fw.image && !selection.image)
					selection.image = { name: meta.path.split("/").at(-1), data: image, published: true };
			}).catch((e) => { selection.loadError = ctx.errorText(e); }).finally(() => {
				selection.loading = false;
				if (selection.loadError) {
					flow?.set("inspect", "bad");
					if (flow) flashLogEvent(c.log, selection.loadError);
				} else if (!selection.backup) flow?.set("inspect", "wait");
				if (S().c7 === c && c.resourceSelection === selection && S().firmware?.image === fw.image) resourcePanel();
			});
		}
		const backupPick = filePicker(t("flash.resource.pick_backup"), ".zip", (file) => {
			selection.backup = file;
			selection.autoStarted = false;
			c.resourcePlan = null;
			void decideView();
		});
		const imagePick = filePicker(t("flash.resource.pick_image"), ".img,.bin", (file) => {
			selection.image = file;
			selection.autoStarted = false;
			c.resourcePlan = null;
			void decideView();
		});
		const check = button(t("flash.resource.check"), async () => {
			const backup = selection.backup, image = selection.image;
			const finish = beginArtworkTransfer(c);
			if (!finish) return;
			check.disabled = true;
			flow?.work("inspect", t("flash.resource.check"));
			await busy(true);
			try {
				validateResourceImage(image.data);
				await quiet(c);
				const stub = c.stub, io = await resourceStubIO(stub);
				const uid = await io.uid(), updating = keepLayout && c.resourceNeedsUpdate;
				const plan = updating ? await planResourceUpdate(backup.data, image.data, uid) :
					await planFromResourceBackup(backup.data, await io.read(RESOURCE_BASE, RESOURCE_AREA,
						(done, total, verify) => track("inspect", verify ? 90 * total + 9 * done : done * 90, total * 100, t("flash.resource.check"))), uid);
				if (S().c7 !== c || c.stub !== stub || selection.backup !== backup || selection.image !== image || S().firmware?.image !== fw.image) return;
				const resourcePlan = { backup: backup.data, image: image.data, firmware: fw.image,
					backupName: backup.name, imageName: image.name, update: updating ? plan : null };
				const accept = button(t("flash.resource.accept"), () => {
					if (S().c7 !== c || c.stub !== stub || selection.backup !== backup || selection.image !== image || S().firmware?.image !== fw.image) return;
					c.resourcePlan = resourcePlan;
					void decideView();
				}, { primary: true });
				const expanding = image.data.length >= RESOURCE_IMAGE_SIZE && c.resourceLayout !== true;
				const automatic = c.autoInstall;
				const approvedExpansion = storageApproved(c) && image.published && c.keptFullBackup?.data === backup.data;
				if (automatic && (!expanding || approvedExpansion) && S().step === automatic.step && fw.image === automatic.firmware) {
					c.resourcePlan = resourcePlan;
				} else {
					flow?.set("inspect", "confirm");
					fill(resourceConfirm, notice(t(updating ? "flash.resource.confirm_update" : "flash.resource.confirm",
						{ n: updating ? plan.sectors.length : plan.reserve.length }), "warn"),
						c.localBackupFailed ? notice(t("flash.resource.local_backup_unavailable"), "warn") : null);
					forward([accept, button(t("flash.nav.to_write"), () => {}, { primary: true, disabled: true })]);
				}
			} catch (e) {
				flow?.set("inspect", "bad");
				if (flow) flashLogEvent(c.log, ctx.errorText(e));
				fill(result, errorNotice(t("flash.resource.failed", { error: ctx.errorText(e) })));
			} finally {
				finish(); check.disabled = false; await busy(false);
				if (c.autoInstall && c.resourcePlan?.firmware === fw.image) void decideView();
			}
		}, { disabled: !selection.backup || !selection.image });
		fill(resourceStatus, h("section", {}, h("h3", {}, t("flash.resource.title")), h("p", {}, t(c.autoInstall ? "flash.resource.lead_auto" : c.resourceNeedsUpdate ? "flash.resource.lead_update" : "flash.resource.lead")),
			notice(t("flash.resource.test_icons"), "info"), backupPick,
			selection.backup ? h("p", { class: "small" }, t("flash.resource.loaded_backup", { name: selection.backup.name })) : null, imagePick,
			selection.loading ? notice(t("flash.resource.downloading"), "info") : null,
			!meta && !selection.image ? notice(t("flash.resource.unavailable"), "bad") : null,
			selection.loadError ? [errorNotice(t("flash.resource.failed", { error: selection.loadError })),
				button(t("flash.resource.retry"), () => { selection.loadError = null; resourcePanel(); })] : null,
			selection.image ? h("p", { class: "small" }, t("flash.resource.loaded_image", { name: selection.image.name })) : null, check,
			c.resourcePlan?.firmware === fw.image ? notice(t("flash.resource.ready"), "ok") : result));
		if (selection.backup && selection.image && !selection.autoStarted && !c.resourcePlan) {
			selection.autoStarted = true;
			queueMicrotask(() => check.click());
		}
	}



	function soundGate() {
		if (boardId() !== "dm32" || !supportsSounds(S().firmware?.image) || c.soundReady) return true;
		if (!c.stub) { fill(soundStatus, errorNotice(t("flash.artwork_reserve.no_loader"))); return false; }
		if (!c.soundPanel) {
			let phase;
			c.soundPanel = soundPreparationPanel(c, {
				target: S().firmware.image,
				after: () => ctx.render(),
				track: (kind, d, n, label) => {
					if (phase !== kind) { flow?.work(kind, label); phase = kind; }
					track(kind, d, n, label);
				},
			});
		}
		fill(soundStatus, c.soundPanel);
		return false;
	}

	async function artworkGate() {
		fill(artworkStatus);
		fill(artworkPrompt);
		if (boardId() !== "dm32") return true;
		if (!c.stub) {
			fill(artworkStatus, notice(t("flash.artwork_reserve.no_loader"), "bad"));
			return !!(S().recovering && viaIap());
		}
		const stub = c.stub, image = S().firmware?.image;
		const current = () => S().c7 === c && c.stub === stub && S().step === checkStep && S().firmware?.image === image;
		const autoArtwork = () => storageApproved(c) && !!c.decision && c.decision.mode !== "none";
		const afterRead = (action) => {
			if (c.reading) void c.readDone?.then(() => { if (current()) action(); });
			else if (current()) action();
		};
		if (!Array.isArray(c.artworkReserve)) {
			try {
				flow?.work("inspect", t("flash.artwork_reserve.checking"));
				await quiet(c);
				const io = await artworkStubIO(stub);
				c.artworkReserve = artworkBanksToReserve(classifyArtworkBanks(await io.read(ARTWORK_BASE, ARTWORK_AREA)));
				c.artworkReady = c.artworkReserve.length === 0;
			} catch (e) {
				flow?.set("inspect", "bad");
				fill(artworkStatus, errorNotice(t("flash.artwork_reserve.failed", { error: ctx.errorText(e) })));
				return false;
			}
		}
		if (c.artworkReady) {
			fill(artworkStatus, notice(t("flash.artwork_reserve.ready"), "ok"));
			return true;
		}
		const detail = h("div");
		const warning = h("p", {}, t("flash.artwork_reserve.needed", { n: c.artworkReserve.length }));
		fill(flow ? artworkPrompt : artworkStatus, h("section", { class: "notice action" },
			h("p", {}, h("strong", {}, t("flash.artwork_reserve.waiting_title"))), warning, detail));
		const full = c.artworkBackupFile;
		if (!full && (!c.q128 || !c.progmem || !c.artworkBackupUid || c.artworkBackupUid !== c.artworkProgramUid || !c.backupName)) {
			const backUp = button(t("flash.artwork_reserve.backup"), async () => {
				const finish = beginArtworkTransfer(c);
				if (!finish) return;
				backUp.disabled = true;
				flow?.work("backup", t("flash.c7.check.reading"));
				await busy(true);
				let saved = false;
				try {
					await quiet(c);
					c.progmem = await readProgramBackup(c, stub, { progress: (d, n) => track("backup", d, n, t("flash.c7.check.progmem")) });
					c.q128 = await readDataBackup(c, stub, { progress: (d, n) => track("backup", d, n, t("flash.c7.check.q128")) });
					if (!current() || !c.artworkBackupUid || c.artworkBackupUid !== c.artworkProgramUid) throw new Error(t("flash.artwork_reserve.uid"));
					flow?.work("backup", t("flash.resource.saving_backup"));
					await saveBundle();
					flow?.set("backup", "ok");
					saved = true;
				} catch (e) {
					flow?.set("backup", "bad");
					if (flow) flashLogEvent(c.log, ctx.errorText(e));
					fill(detail, errorNotice(t("flash.artwork_reserve.failed", { error: ctx.errorText(e) })), backUp);
					backUp.disabled = false;
				} finally { finish(); await busy(false); }
				if (saved && current()) await decideView();
			}, { primary: true });
			fill(detail, h("p", {}, t("flash.artwork_reserve.backup_first")), backUp);
			if (autoArtwork() && !c.autoArtworkBackup) {
				c.autoArtworkBackup = true;
				afterRead(() => { if (autoArtwork()) backUp.click(); });
			} else flow?.set("inspect", "confirm");
			return false;
		}
		const selected = h("div");
		const picker = filePicker(t("flash.artwork_reserve.pick"), ".zip", review);
		const guide = h("p", {}, t(full ? "flash.artwork_reserve.use_saved" : "flash.artwork_reserve.select_backup"));
		fill(detail, guide, c.localBackupFailed ? h("p", {}, t("flash.resource.local_backup_unavailable")) : null, picker, selected);
		if (full) afterRead(() => { void review(full); });
		else flow?.set("inspect", "confirm");
		return false;

		async function review(file) {
			if (!current()) return;
			const finish = beginArtworkTransfer(c);
			if (!finish) return;
			const label = t("flash.artwork_reserve.checking");
			flow?.work("inspect", label);
			picker.hidden = true;
			fill(selected, h("p", {}, label));
			await busy(true);
			let checked = false, approvedBanks = null;
			try {
				await quiet(c);
				const io = await artworkStubIO(stub);
				const plan = await planFromArtworkBackup(file.data, await io.read(ARTWORK_BASE, ARTWORK_AREA), await io.uid());
				if (!current()) return;
				checked = true;
				if (!plan.reserve.length) c.artworkReady = true;
				else if (autoArtwork() && file === c.keptFullBackup) approvedBanks = plan.reserve;
				else {
					flow?.set("inspect", "confirm");
					guide.hidden = !full;
					warning.textContent = t("flash.artwork_reserve.confirm_text", { n: plan.reserve.length });
					fill(selected, button(t("flash.artwork_reserve.confirm"), () => release(file, plan.reserve), { danger: true }));
				}
			} catch (e) {
				if (!current()) return;
				flow?.set("inspect", "bad");
				if (flow) flashLogEvent(c.log, ctx.errorText(e));
				fill(selected, errorNotice(t("flash.artwork_reserve.invalid", { error: ctx.errorText(e) })));
			} finally { picker.hidden = checked; finish(); await busy(false); }
			if (approvedBanks && current()) await release(file, approvedBanks, true);
			else if (c.artworkReady && current()) await decideView();
		}

		async function release(file, expectedBanks, automatic = false) {
			if (!current()) return;
			const finish = beginArtworkTransfer(c);
			if (!finish) return;
			const label = t("flash.artwork_reserve.freeing");
			flow?.work("inspect", label);
			picker.hidden = true;
			fill(selected, h("p", {}, label));
			await busy(true);
			try {
				await quiet(c);
				const io = await artworkStubIO(stub);
				const result = await reserveArtworkBanks(io, file.data, (banks) =>
					current() && (!automatic || (autoArtwork() && file === c.keptFullBackup)) &&
					banks.length === expectedBanks.length && banks.every((bank, i) => bank === expectedBanks[i]),
				(d, n) => {
					const counts = t("flash.artwork_reserve.freeing_count", { d, n });
					if (flow) flow.update("inspect", d, n, counts, label);
					else track("inspect", d, n, counts);
				});
				if (!current()) return;
				if (result.cancelled || artworkBanksToReserve(classifyArtworkBanks(await io.read(ARTWORK_BASE, ARTWORK_AREA))).length)
					throw new Error(t("flash.artwork_reserve.not_ready"));
				c.artworkReady = true;
			} catch (e) {
				if (!current()) return;
				flow?.set("inspect", "bad");
				if (flow) flashLogEvent(c.log, ctx.errorText(e));
				fill(selected, errorNotice(t("flash.artwork_reserve.failed", { error: ctx.errorText(e) })),
					h("p", {}, t("flash.artwork_reserve.recovery")));
				picker.hidden = false;
			} finally { finish(); await busy(false); }
			if (c.artworkReady && current()) await decideView();
		}
	}


	// Why no codec was found, and what to select instead. A stock radio whose codec is a build without a recipe is
	// named, so the message says that the backup is fine and only the codec needs a file
	function codecActionText() {
		if (viaIap()) return t(`flash.factory.codec_${factoryRoute(S().radio, S().data.fb).needs}`);
		if (c.analysis?.notRead) return t("flash.c7.codec.action_stock");
		if (!stockRadio()) return t("flash.c7.codec.action_text");
		const file = { model: S().radio.model, codec_version: flash().codec_version || "" };
		if (!c.analysis?.otherCodec) return t("flash.usmart.codec.action_text", file);
		// named as flash.stock_versions name it (iapui.js too); the image's own string carries another batch code
		// as the radio reported it (the variant filled in), else the image's own string by the build's number
		const v = c.progmem && stockVersion(c.progmem);
		const version = S().variant?.version || (v ? stockName(flash(), v.slice(-3)) : t("flash.usmart.codec.version_unknown"));
		return t("flash.usmart.codec.action_other", { ...file, version });
	}

	// Coming back to this step: what was read is still here
	if (c.analysis) {
		say("progmem", c.progmem ? "ok" : "skip");
		say("q128", c.q128 ? "ok" : "skip");
		say("cal", c.calCopies ? (c.calFound ? "ok" : "bad") : "skip");
		say("what", "ok", c.rfoundry ? t("flash.c7.check.is_rfoundry", { git: c.rfoundry.git }) : fwName(c));
		if (c.backupName) say("saved", "ok", t("flash.c7.check.saved_as", { name: c.backupName }));
		run.disabled = true;
		started();
		prog.el.hidden = true;
		decideView();
	}
	return out;
}

// A pinned test resource image is checked before it is offered to the migration flow.
export async function loadPublishedResources(meta, fetcher = globalThis.fetch) {
	if (meta?.path !== "downloads/dm32-test-resources.img" || ![RESOURCE_IMAGE_OLD_SIZE, RESOURCE_IMAGE_SIZE, CHECKED_RESOURCE_IMAGE_SIZE].includes(meta.size) || !/^[0-9a-f]{64}$/.test(meta.sha256 || ""))
		throw new Error("invalid resource manifest");
	const response = await fetcher(ROOT + meta.path + "?sha=" + meta.sha256);
	if (!response.ok) throw new Error(`HTTP ${response.status}`);
	const image = new Uint8Array(await response.arrayBuffer());
	if (image.length !== meta.size || await sha256(image) !== meta.sha256) throw new Error("resource SHA-256 mismatch");
	validateResourceImage(image);
	if (meta.sector_crc32 !== undefined) {
		const checks = resourceChecksumTable(meta), padded = paddedResourceImage(image);
		if (!checks || checks.some((crc, i) => crc !== crc32(padded.subarray(i * SECTOR, (i + 1) * SECTOR))))
			throw new Error("resource sector CRC table does not match the published image");
	}
	return image;
}

// Check the loader identity and both complete, checksummed resource packs before retaining this layout.
export async function resourceLayoutVerified(stub) {
	const io = await resourceStubIO(stub);
	const uid = await io.uid();
	if (!uid) return false;
	const padded = await io.read(RESOURCE_BASE, 0x49000);
	if (await io.uid() !== uid) return false;
	try { return validateResourceImage(padded.subarray(0, RESOURCE_IMAGE_OLD_SIZE)); } catch { return false; }
}

// The VERSION feature list is embedded in the exact image chosen for this install.
export function supportsResources(image) {
	if (!(image instanceof Uint8Array)) return false;
	return new TextDecoder("latin1").decode(image).includes("CJK_RESOURCE,APRS_RESOURCE,");
}

export function supportsSounds(image) {
	return image instanceof Uint8Array && new TextDecoder("latin1").decode(image).includes("CUSTOM_SOUNDS,");
}

function storageApproved(c) {
	const { autoInstall: run } = c;
	return S().c7 === c && run?.storageConfirmed === true && run.task === S().task &&
		run.step === S().step && run.firmware === S().firmware?.image;
}

async function saveBundle() {
	const c = session();
	const parts = [];
	if (c.progmem) parts.push({ file: "program-memory.bin", what: "c7000-progmem", addr: C().progmem_base, data: c.progmem, complete: true });
	if (c.q128) parts.push(dataMem() === "nand" ? { file: "nand.bin", what: "c7000-nand", addr: 0, data: c.q128, complete: true }
		: { file: "data-memory.bin", what: "c7000-data", addr: 0, data: c.q128, complete: true });
	else if (c.calArea) parts.push({ file: "original-channels.bin", what: "c7000-data-start", addr: 0, data: c.calArea, complete: true });
	for (const p of c.calCopies || []) parts.push({ ...p, complete: true });
	if (!parts.length) return;
	const fwNow = c.rfoundry ? { kind: "rfoundry", git: c.rfoundry.git, codec: c.rfoundry.codec, features: c.rfoundry.features } : { kind: c.analysis?.firmware === "stock" ? "stock" : "unknown",
		version: c.analysis?.codec ? `with the ${String(c.analysis.codec.profile.tag).padStart(3, "0")} codec` : null };
	const meta = { radio: { board: S().radio.id, name: S().radio.name, model: S().radio.model, chip: c.artworkBackupUid ? { uid: c.artworkBackupUid } : c.rfoundry?.chip || null, jedec: c.jedec }, firmware_now: fwNow, artwork_identity_verified: !!(c.q128 && c.progmem && c.artworkBackupUid && c.artworkBackupUid === c.artworkProgramUid), contents: parts.map((p) => p.what).join("+"),
		notes: [t(dataMem() === "nand" ? "flash.c7.bundle_note_nand" : "flash.c7.bundle_note", { progmem: `${progSize() / 0x100000} MB`, data: `${dataSize() / 0x100000} MB` })],
		// the NAND sectors whose ECC failed: nand.bin holds them as the chip does, uncorrected (Stub.dump)
		...(c.q128 && c.nandEcc?.length ? { nand_ecc: c.nandEcc.map((a) => `0x${a.toString(16)}`) } : {}) };
	const bytes = await makeBundle(meta, parts, { git: S().data.site.git, url: location.origin });
	c.backupName = bundleName(meta);
	download(c.backupName, bytes, "application/zip");
	const backup = { name: c.backupName, data: bytes };
	S().lastBackup = backup;
	c.artworkBackupFile = meta.artwork_identity_verified ? backup : null;
	c.keptFullBackup = null;
	c.localBackupFailed = false;
	if ((storageApproved(c) || S().prepareSounds) && meta.artwork_identity_verified) {
		if (await keepFullBackup(meta.radio.chip.uid, bytes)) c.keptFullBackup = backup;
		else {
			c.localBackupFailed = true;
			flashLogEvent(c.log, t("flash.resource.local_backup_unavailable"));
		}
	}
	c.backupSaved = true;
}

// What the check step calls the firmware found. A radio read through its debug console may run a stock version this
// page has no codec recipe for, and one reached only through update mode was not read at all.
function fwName(c) {
	if (c.analysis?.notRead) return t("flash.c7.check.is_not_read");
	if (c.how === "iap" && !c.progmem) return t("flash.iap.check_is");
	if (stockRadio() && c.analysis.firmware === "unknown") return t("flash.usmart.check_is_other");
	return t(`flash.c7.check.is_${c.analysis.firmware}`);
}

function retryHelp() {
	return h("div", { class: "notice info" }, h("p", {}, t(romEntry(C(), boardId()) === null ? "flash.c7.retry_safe" : "flash.c7.retry_safe_rom")),
		h("p", { class: "small" }, t("flash.c7.retry_how")));
}

// ---------------------------------------------------------------------------------------------------------------
// write

// What a sector's square shows before the write. Below the application: the bootloader, never written; on a board
// the boot ROM starts directly there is none, so the flag sector is to write (last) and the rest is unused space
export const startState = (c, board, addr) => addr >= c.app_start ? "" : addr === 0 && romEntry(c, board) !== null ? "todo" : "boot";

// The program memory as a grid of 4 KB sectors: not written, unchanged, to write, written
function sectorMap(c) {
	const n = c.progmem_size / c.sector;
	const cells = Array.from({ length: n }, (_, i) => h("span", { "data-s": startState(c, boardId(), i * c.sector) }));
	const slot0 = c.boards[boardId()].slot[0] / c.sector;
	for (let i = slot0; i < n; i++) cells[i].classList.add("slot");
	const legend = (s, label) => h("li", {}, h("span", { class: "c7-map" }, h("span", { "data-s": s })), label);
	return {
		el: h("div", {}, h("div", { class: "c7-map", role: "img", "aria-label": t("flash.c7.write.map_label") }, cells),
			h("ul", { class: "c7-legend" }, legend("boot", t(romEntry(c, boardId()) === null ? "flash.c7.write.map_boot" : "flash.c7.write.map_unused")), legend("same", t("flash.c7.write.map_same")),
				legend("todo", t("flash.c7.write.map_todo")), legend("written", t("flash.c7.write.map_written")), legend("", t("flash.c7.write.map_untouched")),
				h("li", {}, t("flash.c7.write.map_slot", { addr: hex(C().progmem_base + c.boards[boardId()].slot[0]) })))),
		set(addr, state) { cells[addr / c.sector].dataset.s = state; },
	};
}

// A board the boot ROM starts directly, with no vendor loader (board.toml [flash.stub] rom_entry): the entry address its
// flag sector at program flash 0 must name for the installed application to run, else null
export const romEntry = (c, board) => c.boards[board]?.rom_entry ?? null;

// The SHA-256 of the bootloader's area (the program flash below app_start), or null when it can't be read (the write
// goes on: this is a check, not a gate). On a board the boot ROM starts directly the area's first sector, the boot
// ROM's flag, is left out: the install and the restore write that one sector (Stub.writeRomFlag), nothing else there
async function bootloaderHash(stub, c, board) {
	try {
		return await sha256(await stub.dump("progmem", romEntry(c, board) === null ? 0 : c.sector, c.app_start));
	} catch (e) {
		return null;
	}
}

// A program flash write (install or restore) framed by the bootloader check: the stub refuses writes there (protect),
// and the bootloader's bytes read before and after show it held. The trail's "write range" line says which flash was
// written, for a report of a radio that stopped working: also when the write fails part way (bootloader "not checked").
// write(onWritten) runs the write and calls onWritten(addr) for each sector written
async function guardedWrite(stub, c, board, write) {
	const sectors = [];
	const range = (bootloader) => diag.note("write range", { sectors: sectors.length, first: sectors.length ? hex(Math.min(...sectors)) : null,
		last: sectors.length ? hex(Math.max(...sectors)) : null, bootloader });
	const before = await bootloaderHash(stub, c, board);
	let res;
	try {
		res = await write((a) => sectors.push(a));
	} catch (e) {
		range("not checked");
		throw e;
	}
	const after = before ? await bootloaderHash(stub, c, board) : null;
	range(!before ? "not checked" : after === before ? "unchanged" : "changed");
	if (before && after !== before) throw new StubError(t("flash.c7.boot.changed"));
	return res;
}

// The flag sector last, on a board the boot ROM starts directly: entry, or a restore's sector. Reported to onSector
// as any other sector written (0 todo, then written)
async function romFlagLast(stub, c, board, res, written, onSector, opts) {
	const entry = romEntry(c, board);
	if (entry === null) return res;
	if (!(await stub.writeRomFlag(entry, opts))) {
		onSector(0, "same");
		return res;
	}
	written(0);
	onSector(0, "todo");
	onSector(0, "written");
	return { ...res, written: res.written + 1 };
}

// An install's program flash write: the application (and the codec slot) in the application area, each sector
// verified (Stub.writeProgram), then on a board the boot ROM starts directly its flag sector, made to name the
// application's entry. Last, so the flag never names a half-written application; an interrupted install still
// leaves the application area changed (recover through the boot ROM).
// onSector(addr, state) as writeProgram's. Resolves {written, same}
export function installWrite(stub, c, board, start, data, onSector = () => {}, onVerify = () => {}) {
	return guardedWrite(stub, c, board, async (written) => {
		const each = (a, st) => {
			if (st === "written") written(a);
			onSector(a, st);
		};
		const res = await stub.writeProgram(data, start, { appStart: c.app_start, appEnd: c.app_end, onSector: each, onVerify });
		return romFlagLast(stub, c, board, res, written, onSector);
	});
}

// A restore's program flash write: a whole program memory backup's application area exactly (carve: a protected
// sector keeps what the radio has). On a board the boot ROM starts directly the original firmware starts below the
// application, where nothing is written but the flag sector: the backup must start with the boot ROM's flag, the
// rest of that area on the radio must already be the backup's (checked by CRC before anything is written), and the
// backup's flag sector goes back last, so the radio starts its original firmware again
export async function restoreWrite(stub, c, board, pm, onSector = () => {}) {
	const [start, data] = c7.restoreTarget(c, pm);
	if (romEntry(c, board) !== null) {
		if (!hasRomFlag(pm)) throw new StubError(t("flash.c7.restore.no_rom_flag"));
		const below = pm.subarray(c.sector, c.app_start);
		if ((await stub.verify("progmem", below, c.sector)).length) throw new StubError(t("flash.c7.restore.boot_differs"));
	}
	return guardedWrite(stub, c, board, async (written) => {
		const each = (a, st) => {
			if (st === "written") written(a);
			onSector(a, st);
		};
		const res = await stub.writeProgram(data, start, { appStart: c.app_start, appEnd: c.app_end, carve: true, onSector: each });
		return romFlagLast(stub, c, board, res, written, onSector, { sector: pm.slice(0, c.sector) });
	});
}

export function writeView() {
	if (viaIap()) return routes.iapWriteView();
	const c = session();
	const fw = S().firmware;
	const d = c.decision;
	const top = radioTop(S().radio, { led: "wait", screen: screenNow() });
	const map = sectorMap(C());
	const prog = progressBar({ stay: false });
	const status = h("div");
	const resources = c.resourcePlan?.firmware === fw.image && supportsResources(fw.image) ? c.resourcePlan : null;
	const flow = boardId() === "dm32" && supportsResources(fw.image) ? resourceSteps({
		backup: c.backupSaved || resources ? "ok" : "skip", inspect: "ok",
		resources: resources ? "wait" : "skip",
	}, c.log) : null;
	// a variant read on the way here (the stock console) that the chosen image doesn't run: nothing is written (one in
	// development: app.js shows its notice above the step)
	const vd = variantVerdict(S(), boardId());
	if (vd && !writable(vd)) return panel(t("flash.write.title"), routes.variantStop(vd));
	let start, data;
	try {
		// an image that starts with a first stage: the application alone would be written over it
		if (flash().first_stage) checkInstallImage(fw.image, flash().first_stage);
		[start, data] = c7.target(C(), boardId(), fw.image, d.mode === "write" ? d.slot : null);
	} catch (e) {
		return panel(t("flash.write.title"), errorNotice(ctx.errorText(e)));
	}
	const what = d.mode === "keep" ? t("flash.c7.codec.keep") : d.mode === "none" ? t("flash.c7.codec.none") : t(`flash.c7.codec.from_${d.source}`, { name: d.name || "", tag: String(d.tag ?? "").padStart(3, "0") });
	// no codec: asked once more where the click is, with the way back to the check step's file picker (which shows only
	// while "install without the codec" isn't chosen)
	const go = button(t("flash.c7.write.go"), async () => {
		if (c.reading) return;
		if (d.mode === "none" && !(await confirmNoCodec(() => { S().c7none = false; S().step--; ctx.render(); }))) return;
		write();
	}, { primary: true });
	const files = h("dl", { class: "kv-list" },
		h("dt", {}, t("flash.c7.write.firmware")), h("dd", {}, `${fw.source} (${Math.round(fw.image.length / 1024)} KB)`),
		h("dt", {}, t("flash.c7.write.codec")), h("dd", {}, what),
		resources ? [h("dt", {}, t("flash.resource.image")), h("dd", {}, resources.imageName),
			h("dt", {}, t("flash.resource.backup")), h("dd", {}, resources.backupName)] : null);
	const box = panel(t("flash.c7.write.title"), flow?.el, h("div", { class: flow ? "c7-grid flash-transfer-grid" : "c7-grid" },
		h("div", { class: flow ? "flash-transfer-main" : "" }, flow ? null : prog.el, map.el,
			flow ? h("details", { class: "small flash-transfer-files" }, h("summary", {}, t("flash.resource.install_details")),
				files, h("p", {}, t("flash.c7.write.careful_text"))) : files,
			resources ? notice(t(c.resourceNeedsUpdate ? "flash.resource.after_update" : "flash.resource.after_firmware"), "warn") : null,
			d.mode === "none" ? noCodecNotice(c.analysis?.notRead) : null,
			h("div", { class: "notice" }, h("b", {}, t("flash.c7.write.careful")),
				flow ? null : h("p", {}, t("flash.c7.write.careful_text"))),
			romEntry(C(), boardId()) !== null ? h("p", { class: "small muted" }, t("flash.c7.write.rom_flag")) : null,
			status, cableBanner()),
		flow ? flashLog(c.log) : null, top.el),
		flow ? null : h("details", { class: "small" }, h("summary", {}, t("flash.c7.log")), c.log.el));

	S().forward(go);
	const automatic = c.autoInstall;
	if (automatic?.write && S().task === automatic.task && boardId() === "dm32" && fw.image === automatic.firmware &&
	    S().step === automatic.step + 1 && (!automatic.needsResourcePlan || resources) &&
	    (!automatic.needsFullBackup || c.backupSaved) && d.mode !== "none") {
		c.autoInstall = null;
		S().forward(null);
		setTimeout(() => {
			if (box.isConnected && S().c7 === c && S().step === automatic.step + 1 && S().firmware?.image === fw.image && c.stub) go.click();
		}, 0);
	}
	// an update was asked for with its button: it writes at once, once per cable session (a failed write retries by hand)
	if (S().task === "update" && boardId() !== "dm32" && d.mode === "keep" && !c.autoWrite) {
		c.autoWrite = true;
		setTimeout(() => write(), 0);
	}

	async function write() {
		go.disabled = true;
		const checking = t("flash.c7.write.checking");
		if (flow) flow.work("firmware", checking);
		else prog.set(0, 1, checking);
		fill(status, );
		await busy(true);
		top.set({ led: "busy", screen: screenNow() });
		const started = ctx.flashStarted({ task: "install", source: fw.origin || "", radio: boardId(), firmware: String(fw.manifest.version || ""),
			variant: fw.variant || fw.manifest.variant || (fw.manifest.dev_build ? "dev" : ""), features: fw.manifest.features || "", build: fw.build || null });
		let todo = 0, done = 0;
		let stage = "firmware";
		try {
			await quiet(c);	// a size count still running (backupView) ends before the write uses the stub
			if (!(await c.stub.attach())) throw new StubError(t("flash.c7.write.lost"));
			const res = await installWrite(c.stub, C(), boardId(), start, data, (a, st) => {
				map.set(a, st);
				if (st === "todo") todo++;
				if (st === "written") { done++; ctx.flashMark(started, "first_byte"); }
				const writing = t("flash.c7.write.writing", { done, todo });
				if (!flow) prog.set(done, todo, writing);
				else if (["writing", "retry", "written"].includes(st))
					flow.update("firmware", done, todo, writing, t("flash.resource.step_firmware"));
			}, (done, total, post) => {
				const label = post ? t("flash.resource.verify_firmware") : checking;
				if (flow) flow.update("firmware", done, total, label);
				else prog.set(done, total, label);
			});
			ctx.flashMark(started, "last_byte");
			flow?.set("firmware", "ok");
			if (resources) {
				stage = "resources";
				flow?.work(stage, t("flash.resource.transfer_prepare"));
				const io = await resourceStubIO(c.stub);
				const progress = (done, total) => {
					if (done < total) flow?.update(stage, done, total, t("flash.resource.installing"));
				};
				const phase = (key) => flow?.work(stage, t(`flash.resource.transfer_${key}`));
				if (resources.update) await writeResourceUpdate(io, resources.update, progress, phase);
				else await installResourceImage(io, resources.backup, resources.image, async () => true, progress, phase);
				c.resourceInstalled = true;
				flow?.set(stage, "ok");
			}
			stage = "verify";
			if (!flow) prog.set(1, 1, t("flash.c7.write.verified"));
			c.log.add(`written ${res.written} sectors, ${res.same} unchanged, all verified by CRC`);
			ctx.flashFinished(started);
			flow?.work(stage, t("flash.c7.done.restarting"));
			c.result = res;
			await c.stub.ledSequence(DONE_LED);
			top.set({ led: "done", screen: screenNow() });
			fill(status, notice(t("flash.c7.write.ok", { written: res.written, same: res.same }), "ok"));
			await sleep(1200);
			await c.stub.resetChip();
			c.resetAt = Date.now();
			await busy(false);
			ctx.next();
		} catch (e) {
			flow?.set(stage, "bad");
			if (flow) flashLogEvent(c.log, ctx.errorText(e));
			ctx.flashFinished(started, e);
			await busy(false);
			top.set({ led: "wait", screen: "off" });
			if (stage === "resources") {
				fill(status, errorNotice(t(c.resourceNeedsUpdate ? "flash.resource.update_failed" : "flash.resource.install_failed", { error: ctx.errorText(e) })), ctx.helpLink());
				S().forward(null);
				return;
			}
			fill(status, errorNotice(t("flash.c7.write.failed", { error: ctx.errorText(e) })), retryHelp(), ctx.helpLink());
			if (flow && stage === "verify") {
				S().forward(button(t("flash.c7.done.check"), () => ctx.next(), { primary: true }));
				return;
			}
			S().forward(button(t("flash.c7.write.again"), async () => {
					if (!c.stub || !(await c.stub.attach().catch(() => false))) {
						await dropC7();
						S().step--;	// back to connect: the radio has to be found again
						S().step--;
						ctx.render();
						return;
					}
					write();
				}, { primary: true }));
			go.disabled = false;
		}
	}
	return box;
}

// ---------------------------------------------------------------------------------------------------------------
// done: the radio restarts; RadioFoundry on it says what it runs

export function doneView() {
	const c = session();
	const top = radioTop(S().radio, { led: "off", screen: "off" });
	const status = h("div", {}, h("p", { class: "muted c7-big" }, t("flash.c7.done.restarting")));
	const quiet = h("p", { class: "small muted" }, t("report.something_wrong"), " ", reportButton());
	const flow = !viaIap() && boardId() === "dm32" && supportsResources(S().firmware?.image) ? resourceSteps({
		backup: c.backupSaved || c.resourcePlan ? "ok" : "skip", inspect: "ok", firmware: "ok",
		resources: c.resourceInstalled ? "ok" : "skip",
	}, c.log) : null;
	const box = panel(t("flash.done.title"), flow?.el, h("div", { class: flow ? "c7-grid flash-transfer-grid" : "c7-grid" },
		h("div", { class: flow ? "flash-transfer-main" : "" }, h("p", {}, t("flash.c7.done.lead")), status, quiet),
		flow ? flashLog(c.log) : null, top.el));
	let tries = 0;
	// The user left this step (Start over, Back) while a check still runs: it must not draw into the step that replaced
	// it (as connectPanel's gone())
	let attached = false;
	const left = () => {
		if (box.isConnected) attached = true;
		return S().c7 !== c || typeof S().forward !== "function" || (attached && !box.isConnected);
	};
	const check = async () => {
		if (left()) return;
		S().forward(null);
		flow?.work("verify", t("flash.c7.done.restarting"));
		top.set({ led: "off", screen: "off" });
		fill(status, h("p", { class: "muted c7-big" }, t("flash.c7.done.restarting")));
		// After the stub's reset RadioFoundry boots, but its host link often stays silent until a power cycle (DM-32UV every
		// time, DM-1801 Pro most times; dm32-bringup.md open items). So the first check waits only a little past the
		// boot and then asks for the power cycle; a check after one allows for the boot it starts. After the Baofeng
		// updater's end of transfer the radio starts RadioFoundry by itself with its link up (DM-32UV, hardware-dm32.md
		// 13.2), so the first check there waits as long, and the power cycle is only the fallback.
		await sleep(Math.max(0, (c.resetAt || 0) + (S().fakeC7 ? 1500 : BOOT_MS) - Date.now()));
		const restartsItself = viaIap() && flash().update_mode === "baofeng";
		const until = Date.now() + (tries++ || restartsItself ? 20000 : 6000);
		let p = null;
		while (!p && Date.now() < until) {
			if (!c.stream) break;
			p = await probe(new Link(c.stream, { timeout: 1000 }));
		}
		if (left()) return;
		if (!p) {
			flow?.set("verify", "confirm");
			if (flow) flashLogEvent(c.log, t("flash.c7.done.no_answer"));
			diag.note("verify: no answer", { tries });
			top.set({ led: "off", screen: "rfoundry", knob: "cycle" });
			fill(status, notice(t(noScreen() ? "flash.c7.done.no_answer_noscreen" : "flash.c7.done.no_answer"), tries > 1 ? "bad" : ""),
				S().fakeC7 ? h("div", { class: "actions" }, button(t("flash.sim.c7_off"), () => S().fakeC7.powerOff()),
					button(t("flash.sim.c7_on"), () => S().fakeC7.powerOn())) : null,
				tries > 1 ? ctx.helpLink() : null, tries > 1 ? reportLine() : null);
			return S().forward(button(t("flash.c7.done.check"), check, { primary: true }));
		}
		const release = p.version?.release;
		const expected = boardId() === "dm32" && !S().fakeC7 && S().firmware?.prepared ? S().firmware.manifest.version : null;
		if (expected && release !== expected) {
			flow?.set("verify", "bad");
			if (flow) flashLogEvent(c.log, t("flash.c7.done.release_mismatch", { actual: release || p.git || "—", expected }));
			S().reportResult = "failed";
			fill(status, errorNotice(t("flash.c7.done.release_mismatch", { actual: release || p.git || "—", expected })), ctx.helpLink());
			S().forward(button(t("flash.c7.done.check"), check, { primary: true }));
			return;
		}
		const wantCodec = c.decision?.mode !== "none";
		const good = !wantCodec || (p.codec && !["absent", "none"].includes(p.codec));
		flow?.set("verify", good ? "ok" : "bad");
		diag.note(...crumbs.verify(p, good));
		S().reportResult = good ? "problem" : "failed";
		top.set({ led: "off", screen: "rfoundry" });
		fill(status, 
			h("dl", { class: "kv-list" }, h("dt", {}, t("flash.now.firmware")), h("dd", {}, release || p.git)),
			notice(good ? t("flash.c7.done.ready") : t("flash.c7.done.no_codec"), good ? "ok" : "bad"), good ? null : ctx.helpLink(), good ? null : reportLine(),
			// a backup taken from a radio that ran RadioFoundry holds that RadioFoundry build, not the original firmware
			c.backupSaved ? h("p", { class: "small muted" }, t(c.rfoundry ? "flash.c7.done.backup_kept_rfoundry" : "flash.c7.done.backup_kept")) : null,
			// not asked of the radio: any STUB command parks RadioFoundry's codec until the next restart (platform stub_region, core/stubentry)
			h("p", { class: "small muted" }, t(hasStubEntry() ? "flash.c7.done.next_time" : "flash.c7.done.next_time_power")));
		if (c.resourceInstalled)
			status.append(notice(t("flash.resource.installed"), "ok"));
		if (["install", "update"].includes(S().task) && !S().fakeC7) {
			const features = new Set([...String(p.features || "").split(","), ...String(S().firmware?.manifest?.features || "").split(",")]);
			if (features.has("SATELLITE_TLE"))
				status.append(h("div", { class: "notice info" }, h("p", {}, t("flash.done.satellite_tle_offer")),
					h("div", { class: "actions" }, button(t("flash.done.satellite_tle_load"), async () => {
						await dropC7();
						location.assign(`${HOME}tools/satellite/index.html`);
					}, { primary: true }))));
		}
		if (good) await bringChannels(c, status, left);
		if (left()) return;
		S().forward(button(t("flash.nav.finish"), () => ctx.reset(), { primary: true }));
		await dropC7();
	};
	check();
	return box;
}

// After an install over the stock firmware, its channels (migrate.js convertPagedStock, writeConverted): the stock
// codeplug from the area this visit's check step read, else read from the radio now (RadioFoundry never writes there),
// converted and written through the codeplug interface. A radio whose codeplug has channels already is asked first.
// A failure leaves RadioFoundry running as it was, and the stock codeplug where it is
async function bringChannels(c, status, left) {
	const lay = calLayout();
	if (S().task !== "install" || c.rfoundry || !lay?.area || !S().radio.codeplug || !c.stream) return;
	const box = h("div");
	status.append(box);
	const prog = progressBar();
	let m, tr, conv;
	const from = c.calArea ? "backup" : "radio";
	try {
		m = await import("./migrate.js");
		const { CpsSerial } = await import("../codeplug/transport.js");
		tr = new CpsSerial(c.stream, { cable: true });
		let stock = c.calArea;
		if (!stock) {
			box.append(prog.el);
			const r = await tr.link.cpsDump(1, 0, lay.area, { chunk: tr.chunk, progress: (d, n) => prog.set(d, n, t("flash.channels.reading")) });
			if (!r.complete) throw new Error(`stock area read stopped at ${r.data.length}`);
			stock = r.data;
		}
		conv = m.convertPagedStock(stock);
	} catch (e) {
		diag.error("flash/c7 channels read", e);
		prog.el.remove();
		box.append(notice(t("flash.channels.read_failed"), "bad"), reportLine());
		return;
	}
	prog.el.remove();
	diag.note("channels", { from, ...(conv ? conv.counts : { layout: null }) });
	if (!conv || left()) return;
	if (!conv.counts.channels) {
		box.append(notice(t("flash.channels.none"), "info"));
		return;
	}
	const counts = (x) => t("flash.channels.counts", x);
	const notes = conv.notes.length ? h("ul", { class: "small" }, conv.notes.map((x) => h("li", {}, t(`editor.qdmr.note.${x.code}`, { n: x.n })))) : null;
	// the user decides when the radio's own codeplug would be replaced
	const ask = (now) => new Promise((done) => {
		box.append(h("p", {}, t("flash.c7.channels.replace", { have: counts(now), want: counts(conv.counts) })));
		S().forward([button(t("flash.c7.channels.keep"), () => done(false), { quiet: true }),
			button(t("flash.c7.channels.go"), () => done(true), { primary: true })]);
	});
	try {
		box.append(prog.el);
		const r = await m.writeConverted(tr, Object.values(S().data.radios), conv, {
			ask: async (now) => {
				prog.el.remove();
				const yes = await ask(now);
				S().forward(null);
				if (yes) box.append(prog.el);
				return yes;
			},
			progress: (what, d, n) => prog.set(d, n, t(`flash.channels.${what}`)) });
		prog.el.remove();
		diag.note("channels written", { written: r.written, ok: r.ok, have: r.have });
		if (!r.written) return;
		if (!r.ok) {
			S().reportResult = "problem";
			box.append(notice(t("flash.c7.channels.check_failed", { want: counts(conv.counts), have: r.have ? counts(r.have) : "?" }), "bad"), reportLine());
		} else box.append(notice(t("flash.channels.done", { counts: counts(conv.counts) }), "ok"), notes);
	} catch (e) {
		diag.error("flash/c7 channels write", e);
		prog.el.remove();
		S().reportResult = "problem";
		box.append(notice(t("flash.c7.channels.failed"), "bad"), reportLine());
	}
}

// Whether the installed build hands over to the loader by itself (CONFIG_STUB_ENTRY), from its manifest or selection
function hasStubEntry() {
	const f = S().firmware;
	const list = String(f?.manifest?.features || "").split(/[ ,]+/);
	return list.includes("STUB_ENTRY") || !!S().selection?.on.has("STUB_ENTRY");
}

// ---------------------------------------------------------------------------------------------------------------
// backup task: both memories, any firmware, then back to normal

// A backup through a stock build whose stub load was not proven before (install's check step, the backup task): the
// project wants that firmware. The program memory read goes with a problem report (report.js attaches S.stockRead);
// the backup stays the user's
function untriedOffer(c) {
	if (!c.stockUntried || !c.progmem) return null;
	const v = c.stockUntried.version || stockVersion(c.progmem) || "unknown";
	S().stockRead = { name: `program-memory-${S().radio.id}-${v.replace(/[^\w.-]/g, "_")}.bin`, data: c.progmem };
	return h("div", { class: "notice report-offer" }, h("strong", {}, t("flash.variant.send_title")), h("p", {}, t("flash.variant.send", { version: v })),
		reportButton({ quiet: false }));
}

// The backup is saved and the radio restarted: the task ends here, with the ways on (Update only for a radio that runs
// RadioFoundry). The next task starts with a new session, as from the start page: its check step reads the radio again.
// The backup's reads can't stand in for that one: they set no codec slot and keep no copy in this browser before a write
function soundPreparationPanel(c, { target = null, after, track = null }) {
	const stub = c.stub, step = S().step, task = S().task;
	const current = () => S().c7 === c && c.stub === stub && S().step === step && S().task === task &&
		(!target || S().firmware?.image === target);
	const supported = () => target ? supportsSounds(target) :
		String(c.rfoundry?.features || "").split(",").includes("CUSTOM_SOUNDS") || supportsSounds(c.progmem);
	const box = h("section", { class: "notice action", "data-sound-migration": "" });
	const state = h("p", { role: "status" }), actions = h("div", { class: "actions" }), prog = progressBar();
	let file = c.soundBackupFile || c.artworkBackupFile, banks = [], working = false, checked = false;
	const saved = h("input", { type: "checkbox", onchange: () => refresh() });
	const ack = h("label", {}, saved, " ", t("flash.sound.saved"));
	const update = (kind, d, n, label) => track ? track(kind, d, n, label) : prog.set(d, n, label);
	const soundConsent = () => storageApproved(c) && t("flash.dm32.auto_start_notice").includes("0xEC0000");
	const textReady = () => t("flash.sound.saved") !== "flash.sound.saved" && t("flash.sound.confirm_text") !== "flash.sound.confirm_text";
	const automatic = () => soundConsent() && textReady() && file && file === c.keptFullBackup;
	function refresh() {
		backup.disabled = recheck.disabled = working; picker.querySelector("input").disabled = working;
		prepare.disabled = working || !checked || !supported() || !textReady() || (!saved.checked && !automatic());
		restore.disabled = working || !file || !saved.checked;
		saved.disabled = working;
	}
	async function run(fn) {
		if (!current() || working) return;
		const finish = beginArtworkTransfer(c);
		if (!finish) { if (!c.readDone) return; await c.readDone; if (current()) return run(fn); return; }
		working = true; refresh(); await busy(true);
		try { await quiet(c); await fn(); }
		catch (e) {
			checked = false;
			state.textContent = t("flash.sound.failed", { error: ctx.errorText(e) });
			flashLogEvent(c.log, state.textContent);
			restore.hidden = !file;
		} finally { finish(); working = false; refresh(); await busy(false); }
	}
	async function inspect() {
		let ready = false;
		await run(async () => {
			state.textContent = t("flash.sound.checking");
			const io = await soundStubIO(stub), uid = await io.uid();
			const kinds = await inspectSoundBanks(io);
			if (!current() || !uid || await io.uid() !== uid) throw new Error("radio identity changed");
			banks = kinds.flatMap((kind, i) => kind === "unknown" ? [SOUND_BASE + i * SOUND_BANK] : []);
			if (!supported() && (c.progmem || c.rfoundry)) throw new Error(t("flash.sound.unsupported"));
			if (!banks.length && supported()) { ready = true; return; }
			state.textContent = t("flash.sound.needed", { n: banks.length });
			if (file) {
				const bytes = await io.read(SOUND_BASE, SOUND_AREA, (d, n) => update("inspect", d, n, t("flash.sound.checking")));
				const plan = await planFromSoundBackup(file.data, bytes, uid);
				banks = plan.reserve; checked = true; c.soundBackupFile = file;
				state.textContent = t("flash.sound.confirm_text", { ranges: banks.map(a =>
					`0x${a.toString(16).toUpperCase()}–0x${(a + SOUND_BANK - 1).toString(16).toUpperCase()}`).join(", ") });
			}
		});
		if (!current()) return;
		if (ready) { c.soundReady = true; after(); }
		else if (checked && automatic()) await prepare.click();
		else if (!file && soundConsent() && !c.soundAutoBackup) { c.soundAutoBackup = true; backup.click(); }
	}
	const backup = button(t("flash.sound.backup"), async () => {
		let done = false;
		await run(async () => {
			state.textContent = t("flash.sound.backing");
			c.progmem = await readProgramBackup(c, stub, { progress: (d, n) => update("backup", d, n, t("flash.c7.check.progmem")) });
			c.q128 = await readDataBackup(c, stub, { progress: (d, n) => update("backup", d, n, t("flash.c7.check.q128")) });
			if (!current() || !c.artworkBackupUid || c.artworkBackupUid !== c.artworkProgramUid)
				throw new Error("backup radio identity is not verified");
			await readCalibration(c, prog);
			c.analysis = await c7.analyze(c.progmem, C(), boardId());
			await saveBundle(); file = c.artworkBackupFile;
			if (!file) throw new Error("full backup was not saved");
			done = true;
		});
		if (done && current()) await inspect();
	}, { quiet: true });
	const recheck = button(t("flash.c7.done.check"), inspect, { quiet: true });
	const picker = filePicker(t("flash.artwork_reserve.pick"), ".zip", async f => { if (working || !current()) return; file = f; saved.checked = false; checked = false; await inspect(); });
	const prepare = button(t("flash.sound.confirm"), async () => {
		let done = false;
		await run(async () => {
			if (!file || !checked || !supported() || !textReady() || (!saved.checked && !automatic())) throw new Error("verified backup and consent required");
			state.textContent = t("flash.sound.preparing");
			const io = await soundStubIO(stub), expected = [...banks];
			const result = await reserveSoundBanks(io, file.data, list => current() &&
				(saved.checked || automatic()) && list.length === expected.length && list.every((a, i) => a === expected[i]),
				(d, n) => update("inspect", d, n, t("flash.sound.preparing")), current);
			if (result.cancelled || soundBanksToReserve(await io.read(SOUND_BASE, SOUND_AREA)).length)
				throw new Error("sound preparation did not complete");
			done = true;
		});
		if (done && current()) { c.soundReady = true; after(); }
	}, { danger: true, disabled: true });
	const restore = button(t("flash.sound.restore"), () => run(async () => {
		if (!file || !saved.checked) throw new Error("verified backup and consent required");
		await restoreSoundBanks(await soundStubIO(stub), file.data, banks => current() && saved.checked &&
			globalThis.confirm(t("flash.sound.restore_confirm", { ranges: banks.map(a => `0x${a.toString(16).toUpperCase()}–0x${(a + SOUND_BANK - 1).toString(16).toUpperCase()}`).join(", ") })),
			(d, n) => update("inspect", d, n, t("flash.sound.restore")), current);
		state.textContent = t("flash.sound.restored"); checked = false;
	}), { danger: true });
	restore.hidden = true;
	actions.append(backup, recheck, prepare, restore);
	box.append(h("h3", {}, t("flash.sound.title")), state, prog.el,
		h("p", { class: "small" }, t("flash.sound.recovery")), picker, ack, actions);
	if (track) prog.el.hidden = true;
	queueMicrotask(inspect);
	return box;
}

function backupDoneView() {
	const c = session();
	const out = h("div", { class: "flasher" });
	const go = (task) => () => {
		S().c7 = null;
		S().task = task;
		S().step = 0;
		ctx.render();
	};
	out.append(panel(t("flash.backup.task_title", { name: S().radio.name }),
		notice(t("flash.c7.backup.done", { name: c.backupName }), "ok"), notice(t("flash.c7.backup.restarted"), "info"),
		h("p", {}, t("flash.c7.backup.next"))));
	const rfoundry = c.rfoundry || c.analysis?.firmware === "rfoundry";
	S().forward([button(t("flash.task.install"), go("install"), { quiet: true }), rfoundry ? button(t("flash.task.update"), go("update"), { quiet: true }) : null,
		button(t("flash.nav.finish"), () => ctx.reset(), { primary: true })].filter(Boolean));
	return out;
}

export function backupView() {
	const c = session();
	// backupDone: the radio whose backup ended with Restart Radio (another radio picked meanwhile starts its own)
	if (c.backupDone === S().radio.id) return backupDoneView();
	const out = h("div", { class: "flasher" });
	if (!c.stub || c.stream?.lost) {
		out.append(connectPanel(() => ctx.render()));
		return out;
	}
	if (S().prepareSounds && boardId() === "dm32") {
		if (c.soundReady) {
			out.append(panel(t("flash.sound.title"), notice(t("flash.sound.ready"), "ok")));
			S().forward(leaveLoaderButton(t("flash.sound.return"), () => { location.href = HOME + "sounds/index.html"; }));
		} else {
			if (!c.soundPanel) c.soundPanel = soundPreparationPanel(c, { after: () => ctx.render() });
			out.append(panel(t("flash.sound.title"), c.soundPanel));
			S().forward(leaveLoaderButton(t("flash.c7.leave")));
		}
		return out;
	}
	const top = radioTop(S().radio, { led: "wait", screen: screenNow() });
	const prog = progressBar();
	const status = h("div");
	const want = { progmem: true, cal: hasCal(), q128: true };
	const options = backupOptions(want);
	const go = button(t("flash.backup.run"), async () => {
		// the loader went away after the step was drawn (a failed try below dropped it): the connect step finds it again
		if (await stale(c)) return ctx.render();
		go.disabled = true;
		await busy(true);
		top.set({ led: "busy", screen: screenNow() });
		S().readout = null;	// this use's own readout, not an earlier one's
		const started = ctx.flashStarted({ task: "backup", source: Object.keys(want).filter((k) => want[k]).join("+"), radio: boardId(), firmware: c.rfoundry?.git || "", features: c.rfoundry?.features || "" });
		try {
			await quiet(c);
			if (want.progmem) c.progmem = await readProgramBackup(c, c.stub, { progress: (d, n) => prog.set(d, n, t("flash.c7.check.progmem")) });
			if (want.progmem) await ctx.noteReadout(c.progmem);
			if (want.q128) {
				c.q128 = await readDataBackup(c, c.stub, { progress: (d, n) => prog.set(d, n, t("flash.c7.check.q128")) });
				c.nandEcc = c.stub.ecc;
			}
			if (want.cal || want.q128) await readCalibration(c, prog);
			if (c.progmem) c.analysis = await c7.analyze(c.progmem, C(), boardId());
			await saveBundle();
			ctx.flashFinished(started);
			await c.stub.ledSequence(DONE_LED);
			top.set({ led: "done", screen: screenNow() });
			fill(status, notice(t("flash.c7.backup.done", { name: c.backupName }), "ok"),
				c.calCopies && !c.calFound ? notice(t("flash.c7.backup.cal_missing"), "bad") : calOneCopy(c), untriedOffer(c));
			S().forward(leaveLoaderButton(t("flash.c7.backup.leave"), () => { c.backupDone = S().radio.id; }));
		} catch (e) {
			ctx.flashFinished(started, e);
			fill(status, errorNotice(ctx.errorText(e)), retryHelp());
			// Try Again with a loader that no longer answers goes to the connect step instead
			await stale(c, { ask: true });
			go.disabled = false;
		} finally {
			await busy(false);
		}
	}, { primary: true });
	out.append(panel(t("flash.backup.task_title", { name: S().radio.name }), h("div", { class: "c7-grid" },
		h("div", {}, cableBanner(), h("p", {}, t("flash.c7.backup.lead")), options, prog.el, status), top.el)));
	S().forward(go);
	sizeUp(c).then(() => { if (sizedFor(c)) options.refresh(); });
	return out;
}

// ---------------------------------------------------------------------------------------------------------------
// restore task: the program memory from a backup (the application area and the codec slot; never the bootloader)

export function hasC7Backup(bundle) {
	return !!(bundle?.parts.get("c7000-progmem") || (bundle?.meta?.radio?.board === "dm32" && bundle?.parts.get("dm32-resource-area")));
}

// The radio's original firmware file (one the page identified for it: vendorfile.js kind "codec"), or a program
// memory backup, as a restore bundle: the restore puts it back as it puts back a backup's program memory, so a radio
// returns to its original firmware without the backup from before the first installation (c7.progmemFromFile)
export function vendorBundle(radio, file, c) {
	const name = file.path.split("/").pop();
	// only a file a profile of this radio names (a C-SKY codec signature alone tells no radio), or a whole program memory
	// dump whose bootloader names this radio (vendorfile.js kind "progmem"): it goes back as it is, like a backup's
	const dump = file.match.kind === "progmem";
	if ((file.match.kind !== "codec" && !dump) || file.match.board !== radio.flash.board)
		throw new c7.CodecError(`${name} is not identified as the ${radio.name}'s original firmware`, "unmapped");
	const data = c7.progmemFromFile(c, radio.flash.board, file.data, file.match.codec?.profile?.stock_header);
	return { meta: { radio: { board: radio.id, name: radio.name }, created: new Date().toISOString(), vendor_file: name,
		firmware_now: dump ? { kind: "unknown" } : { kind: "stock", version: file.match.known || null } },
	parts: new Map([["c7000-progmem", { what: "c7000-progmem", file: name, complete: true, addr: 0, data }]]) };
}

export function restoreView() {
	const c = session();
	const out = h("div", { class: "flasher" });
	const meta = S().bundle.meta;
	// what the file holds, before and while connecting
	const vendor = meta.vendor_file || null;	// the original firmware from its file (vendorBundle), not a backup
	out.append(panel(t("flash.restore.what"), h("dl", { class: "kv-list" },
		h("dt", {}, t("flash.now.board")), h("dd", {}, meta.radio.name),
		vendor ? [h("dt", {}, t("flash.restore.vendor_file")), h("dd", {}, vendor)] : [h("dt", {}, t("flash.restore.taken")), h("dd", {}, localTime(meta.created))],
		h("dt", {}, t("flash.restore.fw_now")), h("dd", {}, describeFirmware(meta.firmware_now)),
		h("dt", {}, t("flash.restore.parts")), h("dd", {}, partNames(S().bundle.parts)))));
	// what the page writes back is the program memory: a backup of the calibration or the data memory alone is kept,
	// not written (restore.data_note)
	const pm = S().bundle.parts.get("c7000-progmem")?.data;
	const resourceOnly = boardId() === "dm32" && !!S().bundle.parts.get("dm32-resource-area");
	if (!pm && !resourceOnly) {
		diag.note("restore bundle", { progmem: false, parts: [...S().bundle.parts.keys()].join(",") });
		out.append(notice(t("flash.c7.restore.no_progmem", { radio: S().radio.name }), "bad"));
		S().forward(button(t("flash.c7.restore.pick_file"), () => ctx.reset(), { primary: true }));
		return out;
	}
	diag.note("restore bundle", { progmem: true, vendor: !!vendor, parts: [...S().bundle.parts.keys()].join(",") });
	// a radio that answers nothing else gets the backup through the vendor update mode
	if (c.how === "iap" && c.stream && pm) {
		const after = h("div");
		out.append(routes.iapRestoreView(pm, vendor, async () => {
			await dropC7();
			c.how = null;
			fill(after, notice(t("flash.iap.restored_text"), "ok"));
			S().forward(button(t("flash.nav.finish"), () => ctx.reset(), { primary: true }));
		}), after);
		return out;
	}
	if (!c.stub || c.stream?.lost) {
		out.append(connectPanel(() => ctx.render(), { onUpdateMode: () => ctx.render() }));
		return out;
	}
	let go = null;
	const fullDm32 = boardId() === "dm32" && S().bundleFile && meta.artwork_identity_verified === true && S().bundle.parts.get("c7000-data");
	if (fullDm32) {
		const result = h("div");
		const confirm = button(t("flash.artwork_reserve.restore_confirm"), async () => {
			const finish = beginArtworkTransfer(c);
			if (!finish) return;
			confirm.disabled = true;
			if (go) go.disabled = true;
			await busy(true);
			try {
				await quiet(c);
				const io = await artworkStubIO(c.stub);
				const restored = await restoreArtworkBanks(io, S().bundleFile, async () => true);
				fill(result, notice(t("flash.artwork_reserve.restored", { n: restored.restored.length }), "ok"));
			} catch (e) {
				fill(result, errorNotice(t("flash.artwork_reserve.failed", { error: ctx.errorText(e) })), confirm);
				confirm.disabled = false;
			} finally { finish(); if (go) go.disabled = false; await busy(false); }
		}, { danger: true });
		out.append(panel(t("flash.artwork_reserve.restore_title"), h("p", {}, t("flash.artwork_reserve.restore_warning")), confirm, result));
	}
	if (fullDm32 || resourceOnly) {
		const resourceResult = h("div", { "aria-live": "polite" });
		const restore = button(t("flash.resource.restore_confirm"), async () => {
			const finish = beginArtworkTransfer(c);
			if (!finish) return;
			restore.disabled = true;
			if (go) go.disabled = true;
			await busy(true);
			try {
				await quiet(c);
				const io = await resourceStubIO(c.stub);
				const restored = await restoreResourceSectors(io, S().bundleFile, async () => true,
					(done, total) => resourceProgress.set(done, total, t("flash.resource.restoring")));
				fill(resourceResult, notice(t("flash.resource.restored", { n: restored.restored.length }), "ok"));
			} catch (e) {
				fill(resourceResult, errorNotice(t("flash.resource.failed", { error: ctx.errorText(e) })));
				restore.disabled = false;
			} finally { finish(); if (go) go.disabled = false; await busy(false); }
		}, { danger: true });
		const resourceProgress = progressBar();
		out.append(panel(t("flash.resource.restore_title"), h("p", {}, t("flash.resource.restore_warning")),
			restore, resourceProgress.el, resourceResult));
	}
	if (!pm) {
		S().forward(button(t("flash.nav.finish"), () => ctx.reset(), { primary: true }));
		return out;
	}
	const top = radioTop(S().radio, { led: "wait", screen: screenNow() });
	const map = sectorMap(C());
	const prog = progressBar();
	const status = h("div");
	go = button(t("flash.c7.restore.go"), async () => {
		if (c.artworkBusy) return;
		if (await stale(c)) return ctx.render();	// as the backup's
		go.disabled = true;
		c.artworkBusy = true;
		await busy(true);
		top.set({ led: "busy", screen: "off" });
		const started = ctx.flashStarted({ task: "restore", source: vendor ? "stock" : "c7000-progmem", radio: boardId(), firmware: S().bundle.meta.firmware_now?.kind || "" });
		try {
			await quiet(c);	// a size count still running (backupView) ends before the restore uses the stub
			const model = c7.bootloaderModel(C(), pm);
			if (model && model !== boardId()) throw new Error(t("flash.c7.restore.other_radio"));
			let todo = 0, done = 0;
			// the codec's space, which a restore right after an install finds as the backup has it: the result says so
			const [slot0, slot1] = C().boards[boardId()].slot;
			const slotState = { todo: 0, same: 0 };
			// a protected sector keeps what the radio has, whatever the backup holds
			const res = await restoreWrite(c.stub, C(), boardId(), pm, (a, st) => {
				map.set(a, st === "kept" ? "boot" : st);
				if (a >= slot0 && a < slot1 && st in slotState) slotState[st]++;
				if (st === "todo") todo++;
				if (st === "written") { done++; ctx.flashMark(started, "first_byte"); }
				prog.set(done, todo, t("flash.c7.write.writing", { done, todo }));
			});
			ctx.flashMark(started, "last_byte");
			prog.set(1, 1, t("flash.c7.write.verified"));
			ctx.flashFinished(started);
			await c.stub.ledSequence(DONE_LED);
			top.set({ led: "done", screen: "off" });
			await sleep(1200);
			await c.stub.resetChip();
			await dropC7();
			// what was written and what was not, in words: a square left "unchanged" on the map alone reads as skipped
			const slotKept = slotState.same > 0 && !slotState.todo && pm.subarray(slot0, slot1).some((b) => b !== 0xFF);
			fill(status, h("div", { class: "notice ok" }, h("p", {}, t("flash.c7.restore.done")),
					h("p", { class: "small" }, t("flash.c7.restore.counts", { written: res.written, same: res.same })),
					slotKept ? h("p", { class: "small" }, t("flash.c7.restore.slot_same")) : null),
				S().bundle.parts.get("c7000-data") ? notice(t("flash.c7.restore.data_note"), "info") : null);
		} catch (e) {
			ctx.flashFinished(started, e);
			fill(status, errorNotice(ctx.errorText(e)), retryHelp());
			// Try Again with a loader that no longer answers goes to the connect step instead
			await stale(c, { ask: true });
			go.disabled = false;
		} finally {
			c.artworkBusy = false;
			await busy(false);
		}
	}, { primary: true });
	out.append(panel(t("flash.c7.restore.title"), h("div", { class: "c7-grid" },
		h("div", {}, cableBanner(), h("p", {}, romEntry(C(), boardId()) !== null ? t("flash.c7.restore.lead_rom")
			: vendor ? t("flash.c7.restore.lead_vendor", { file: vendor }) : t("flash.c7.restore.lead")), prog.el, status, map.el), top.el)));
	S().forward(go);
	return out;
}

// A merged image (application + codec slot, tools/hrc7000_codec.py output) split into the two, so the page can treat
// the slot like any other codec source. Returns {image, slot} (slot null when the file has none).
export async function splitOwnImage(c, board, data) {
	const off = c.boards[board].slot[0] - c.app_start;
	if (data.length <= off) return { image: data, slot: null };
	const slot = data.subarray(off);
	const info = await c7.parseSlot(c, board, slot);
	let end = off;
	while (end > 0 && data[end - 1] === 0xFF) end--;
	return { image: data.slice(0, Math.ceil(end / 4) * 4), slot: info ? slot.slice(0, info.length) : null };
}

// The backend (backends.js): connect and check take the place of "now" and "codec"; a reinstall from the help task
// skips the radio step. Stock firmware comes back through the restore task: from a backup, or from the radio's
// original firmware file (vendorBundle).
const INSTALL = ["radio", "build", "connect", "check", "write", "done"], RECOVER = ["build", "connect", "check", "write", "done"];
const UPDATE = ["update", "connect", "check", "write", "done"];
register({
	id: "c7000-stub",
	available: (radio, fb) => isC7000(radio, fb),		// install and backup, stock firmware or RadioFoundry
	steps: (task, { recovering }) => (task === "install" ? (recovering ? RECOVER : INSTALL) : task === "update" ? UPDATE : null),
	stepLabel: (step, task) => (task !== "backup" && step === "done" ? "c7_done" : step),
	views: { restart: restartView, connect: connectView, check: checkView, write: writeView, done: doneView, backup: backupView, restore: restoreView },
	recovery: { first: "fix", stock: "restore", reach: "flash.help.c7_reach", stockText: "flash.help.fix.stock_c7",
		// the factory update mode: a reinstall that needs nothing to answer on the cable but the radio's own loader. stuck:
		// a radio without a complete application stays in it (white screen, red LED), a symptom of its own
		extra: (radio, fb) => {
			const route = factoryRoute(radio, fb);
			return route ? [{ id: "updatemode", title: "flash.help.fix.iap", stuck: route.stuck,
				text: route.stuck ? "flash.help.fix.iap_text" : `flash.help.fix.factory_text_${route.needs}`, prepare: () => { session().forceIap = true; } }] : [];
		} },
	ownsBundle: hasC7Backup,
	vendorRestore: (radio, file, fb) => vendorBundle(radio, file, fb.c7000),
	ownImage: async (fb, board, data) => {
		const { image, slot } = await splitOwnImage(fb.c7000, board, data);
		if (slot) session().fileCodec = slot;
		return image;
	},
	release: dropC7,
});
