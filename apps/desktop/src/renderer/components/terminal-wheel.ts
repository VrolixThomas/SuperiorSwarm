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

// Pixel deltas intentionally stay with xterm, including legacy wheel fields.
// This helper only converts standard LINE/PAGE units; no device inference.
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
	forwardApplicationWheel?: (event: WheelEvent) => void
) {
	let residue = 0;
	let direction = 0;
	let unit = -1;
	let buffer: WheelTerminal["buffer"]["active"] | undefined;
	let rows = 0;
	let alt = false;
	const reset = () => {
		residue = 0;
		direction = 0;
		buffer = undefined;
	};
	const handle = (event: WheelEvent) => {
		const active = term.buffer.active;
		const legacy = event as WheelEvent & { wheelDeltaY?: number; wheelDeltaX?: number };
		// Chromium's discrete wheel ticks are multiples of 120. Precise scrolling
		// instead exposes -3 * deltaY (including 40px -> 120); don't promote it.
		// xterm 6 damps all <50px events as trackpad input, losing small detents.
		if (
			forwardApplicationWheel &&
			active.type === "alternate" &&
			term.modes.mouseTrackingMode !== "none" &&
			term.modes.mouseTrackingMode !== "x10" &&
			event.deltaMode === 0 &&
			Number.isFinite(event.deltaY) &&
			event.deltaY !== 0 &&
			Math.abs(event.deltaY) < 50 &&
			typeof legacy.wheelDeltaY === "number" &&
			legacy.wheelDeltaY % 120 === 0 &&
			Math.sign(legacy.wheelDeltaY) === -Math.sign(event.deltaY) &&
			legacy.wheelDeltaY !== -3 * event.deltaY &&
			legacy.wheelDeltaX === 0 &&
			event.deltaX === 0 &&
			event.deltaZ === 0 &&
			!event.shiftKey &&
			!event.metaKey &&
			!(isMac && event.altKey && term.options.macOptionClickForcesSelection) &&
			!event.defaultPrevented &&
			event.cancelable &&
			ownsEvent(event)
		) {
			reset();
			event.preventDefault();
			event.stopImmediatePropagation();
			forwardApplicationWheel(event);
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
	const measure = (width: number, height: number) => {
		sized = width > 0 && height > 0;
	};
	const rect = surface.getBoundingClientRect();
	measure(rect.width, rect.height);
	const observer = new ResizeObserver((entries) => {
		for (const entry of entries) measure(entry.contentRect.width, entry.contentRect.height);
		if (!sized) handler.reset();
	});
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
		(event) => {
			// One replacement event, never repeated reports or queued input. The
			// line unit avoids xterm's pixel damping; xterm still handles protocol,
			// coordinates, modifiers and the normal onData/onBinary replay gates.
			// Dispatch on its screen so owned container padding works as well.
			surface.dispatchEvent(
				new WheelEvent("wheel", {
					bubbles: true,
					cancelable: true,
					deltaMode: WheelEvent.DOM_DELTA_LINE,
					deltaY: Math.sign(event.deltaY),
					clientX: event.clientX,
					clientY: event.clientY,
					ctrlKey: event.ctrlKey,
					altKey: event.altKey,
					shiftKey: event.shiftKey,
					metaKey: event.metaKey,
				})
			);
		}
	);
	observer.observe(surface);
	const bufferChange = term.buffer.onBufferChange(handler.reset);
	container.addEventListener("wheel", handler.handle, { capture: true, passive: false });
	const dispose = () => {
		container.removeEventListener("wheel", handler.handle, true);
		observer.disconnect();
		bufferChange.dispose();
		handler.reset();
		if (installed.get(container) === dispose) installed.delete(container);
	};
	installed.set(container, dispose);
	return dispose;
}
