import type { Terminal } from "@xterm/xterm";

export const TERMINAL_SCROLL_OPTIONS = {
	scrollSensitivity: 1,
	fastScrollSensitivity: 5,
	smoothScrollDuration: 0,
} as const;

type WheelTerminal = Pick<Terminal, "rows" | "options" | "scrollLines"> & {
	modes: Pick<Terminal["modes"], "mouseTrackingMode">;
	buffer: { active: Pick<Terminal["buffer"]["active"], "type" | "baseY" | "viewportY"> };
};

// Normal scrollback pixels stay with xterm, including legacy wheel fields.
// This helper only converts standard LINE/PAGE scrollback units.
export function normalizeWheelToRows(
	deltaY: number,
	unit: number,
	rows: number,
	alt: boolean,
	residue: number
) {
	const page = Math.max(1, rows - 1);
	const raw = deltaY * (unit === 2 ? page : 1) * (alt ? 5 : 1);
	let total = residue + Math.max(-page, Math.min(page, raw));
	// Decimal wheel fractions (e.g. ten 0.1 rows) can land just below an
	// integer in IEEE-754. Correct rounding error without a minimum step.
	const nearest = Math.round(total);
	if (Math.abs(total - nearest) <= Number.EPSILON * Math.max(1, Math.abs(total)) * 4)
		total = nearest;
	const lines = Math.trunc(total);
	return { lines, residue: total - lines };
}

export function createTerminalWheelHandler(
	term: WheelTerminal,
	ownsEvent: (event: WheelEvent) => boolean,
	isMac: boolean,
	forwardApplicationWheel?: (event: WheelEvent, lines?: number) => void,
	cellHeight?: () => number
) {
	let residue = 0;
	let direction = 0;
	let unit = -1;
	let buffer: WheelTerminal["buffer"]["active"] | undefined;
	let rows = 0;
	let alt = false;
	let pixelHeight = 0;
	let mouseMode = "none";
	let lastWheelTime = 0;
	let sensitivity = 0;
	const reset = () => {
		residue = 0;
		direction = 0;
		buffer = undefined;
	};
	const handle = (event: WheelEvent) => {
		const active = term.buffer.active;
		const legacy = event as WheelEvent & { wheelDeltaY?: number; wheelDeltaX?: number };
		const height = cellHeight?.() ?? 0;
		const wheelY = legacy.wheelDeltaY;
		const wheelX = legacy.wheelDeltaX;
		// Chromium exposes rounded -3 * delta for precise Mac scrolling.
		// Discrete wheel ticks instead use multiples of 120, independent of pixels.
		const precise =
			isMac &&
			Number.isFinite(height) &&
			height > 0 &&
			typeof wheelY === "number" &&
			typeof wheelX === "number" &&
			Math.abs(wheelY + 3 * event.deltaY) <= 1 &&
			Math.abs(wheelX + 3 * event.deltaX) <= 1 &&
			Math.abs(wheelY) >= Math.abs(wheelX);
		const discrete =
			typeof wheelY === "number" &&
			wheelY % 120 === 0 &&
			Math.abs(wheelY + 3 * event.deltaY) > 1 &&
			Math.abs(event.deltaY) < 50 &&
			wheelX === 0 &&
			event.deltaX === 0;
		if (
			forwardApplicationWheel &&
			(precise || discrete) &&
			active.type === "alternate" &&
			term.modes.mouseTrackingMode !== "none" &&
			term.modes.mouseTrackingMode !== "x10" &&
			event.deltaMode === 0 &&
			Number.isFinite(event.deltaY) &&
			event.deltaY !== 0 &&
			typeof wheelY === "number" &&
			Math.sign(wheelY) === -Math.sign(event.deltaY) &&
			event.deltaZ === 0 &&
			!event.shiftKey &&
			!event.metaKey &&
			!(precise && event.ctrlKey) &&
			!(isMac && event.altKey && term.options.macOptionClickForcesSelection) &&
			!event.defaultPrevented &&
			event.cancelable &&
			ownsEvent(event)
		) {
			event.preventDefault();
			event.stopImmediatePropagation();
			if (discrete) {
				reset();
				forwardApplicationWheel(event);
				return;
			}
			const sign = Math.sign(event.deltaY);
			const scale =
				(term.options.scrollSensitivity ?? 1) *
				(event.altKey ? (term.options.fastScrollSensitivity ?? 5) : 1);
			if (
				direction !== sign ||
				unit !== 0 ||
				buffer !== active ||
				rows !== term.rows ||
				alt !== event.altKey ||
				pixelHeight !== height ||
				mouseMode !== term.modes.mouseTrackingMode ||
				sensitivity !== scale ||
				event.timeStamp - lastWheelTime > 250 ||
				event.timeStamp < lastWheelTime
			)
				residue = 0;
			direction = sign;
			unit = 0;
			buffer = active;
			rows = term.rows;
			alt = event.altKey;
			pixelHeight = height;
			mouseMode = term.modes.mouseTrackingMode;
			sensitivity = scale;
			lastWheelTime = event.timeStamp;
			// Match xterm 6's normal viewport: StandardWheelEvent divides the legacy
			// delta by 120; ScrollableElement applies 50px and rounds outward; the
			// viewport rounds accumulated pixels to rows. Do not apply 0.3 damping.
			const pixels = Math.ceil((Math.abs(wheelY) / 120) * 50 * scale);
			const total = residue + pixels / height;
			const lines = Math.min(8, Math.round(total));
			// Discard excess at the cap: no backlog, timers or inertia synthesized
			// after the physical gesture. The cap is independent of pane height.
			residue = total > 8 ? 0 : total - lines;
			if (lines > 0) forwardApplicationWheel(event, sign * lines);
			return;
		}
		if (
			(event.deltaMode !== 1 && event.deltaMode !== 2) ||
			!Number.isFinite(event.deltaY) ||
			event.deltaY === 0 ||
			event.deltaX !== 0 ||
			event.deltaZ !== 0 ||
			event.ctrlKey ||
			event.metaKey ||
			event.shiftKey ||
			(isMac && event.altKey && term.options.macOptionClickForcesSelection) ||
			event.defaultPrevented ||
			!event.cancelable ||
			!Number.isInteger(term.rows) ||
			term.rows < 1 ||
			term.modes.mouseTrackingMode !== "none" ||
			active.type !== "normal" ||
			!ownsEvent(event)
		) {
			reset();
			return;
		}

		const sign = Math.sign(event.deltaY);
		if (
			direction !== sign ||
			unit !== event.deltaMode ||
			buffer !== active ||
			rows !== term.rows ||
			alt !== event.altKey
		)
			residue = 0;
		direction = sign;
		unit = event.deltaMode;
		buffer = active;
		rows = term.rows;
		alt = event.altKey;

		// Owned vertical input stays inside this pane, even at a boundary.
		event.preventDefault();
		event.stopImmediatePropagation();
		if (
			active.type === "normal" &&
			(active.baseY === 0 ||
				(sign < 0 && active.viewportY === 0) ||
				(sign > 0 && active.viewportY >= active.baseY))
		) {
			reset();
			return;
		}
		const result = normalizeWheelToRows(event.deltaY, unit, rows, alt, residue);
		residue = result.residue;
		if (!result.lines) return;
		term.scrollLines(result.lines);
	};
	return { handle, reset };
}

// One capture listener precedes xterm 6's descendant viewport listener.
// Application detents are forwarded through xterm, which owns mouse encoding.
// Returning a custom-wheel callback alone would be too late for the viewport.
const installed = new WeakMap<HTMLElement, () => void>();
export function installTerminalWheelHandler(
	container: HTMLElement,
	term: Terminal,
	isVisible: () => boolean
): () => void {
	installed.get(container)?.();
	const surface = term.element?.querySelector(".xterm-screen");
	if (!surface) return () => {};
	let sized = false;
	let screenHeight = 0;
	const measure = (width: number, height: number) => {
		sized = width > 0 && height > 0;
		screenHeight = height;
	};
	const rect = surface.getBoundingClientRect();
	measure(rect.width, rect.height);
	const observer = new ResizeObserver((entries) => {
		for (const entry of entries) measure(entry.contentRect.width, entry.contentRect.height);
		if (!sized) handler.reset();
	});
	const forwarded = new WeakSet<WheelEvent>();
	const handler = createTerminalWheelHandler(
		term,
		(event) => {
			if (
				!sized ||
				!isVisible() ||
				!surface.checkVisibility({ checkVisibilityCSS: true, checkOpacity: true })
			)
				return false;
			const target = event.target;
			if (!(target instanceof Element)) return false;
			if (target === container) return true; // padding belongs to this terminal
			if (!term.element?.contains(target)) return false;
			return !target.closest(
				'button, a, input, select, textarea:not(.xterm-helper-textarea), [contenteditable="true"], [role="dialog"], [data-terminal-wheel-ignore]'
			);
		},
		/Mac/.test(navigator.platform),
		(event, lines = Math.sign(event.deltaY)) => {
			// Forward bounded row movement through xterm, never hand-encode reports. The
			// line unit avoids xterm's pixel damping; xterm still handles protocol,
			// coordinates, modifiers and the normal onData/onBinary replay gates.
			// Dispatch on its screen so owned container padding works as well.
			for (let i = 0; i < Math.abs(lines); i++) {
				const replacement = new WheelEvent("wheel", {
					bubbles: true,
					cancelable: true,
					deltaMode: WheelEvent.DOM_DELTA_LINE,
					deltaY: Math.sign(lines),
					clientX: event.clientX,
					clientY: event.clientY,
					ctrlKey: event.ctrlKey,
					altKey: event.altKey,
					shiftKey: event.shiftKey,
					metaKey: event.metaKey,
				});
				forwarded.add(replacement);
				surface.dispatchEvent(replacement);
			}
		},
		() => screenHeight / term.rows
	);
	observer.observe(surface);
	const bufferChange = term.buffer.onBufferChange(handler.reset);
	const resize = term.onResize(handler.reset);
	// Observe mode transitions without taking over parsing or mouse encoding.
	const resetModes = new Set([9, 47, 1000, 1002, 1003, 1006, 1016, 1047, 1049]);
	const modeChanges = ["h", "l"].map((final) =>
		term.parser.registerCsiHandler({ prefix: "?", final }, (params) => {
			if (params.some((p) => typeof p === "number" && resetModes.has(p))) handler.reset();
			return false;
		})
	);
	const terminalReset = term.parser.registerEscHandler({ final: "c" }, () => {
		handler.reset();
		return false;
	});
	const handle = (event: WheelEvent) => {
		// Our replacement must reach xterm without resetting the source gesture's
		// fractional distance when it traverses this capture listener again.
		if (!forwarded.has(event)) handler.handle(event);
	};
	container.addEventListener("wheel", handle, { capture: true, passive: false });
	const dispose = () => {
		container.removeEventListener("wheel", handle, true);
		observer.disconnect();
		bufferChange.dispose();
		resize.dispose();
		for (const mode of modeChanges) mode.dispose();
		terminalReset.dispose();
		handler.reset();
		if (installed.get(container) === dispose) installed.delete(container);
	};
	installed.set(container, dispose);
	return dispose;
}
