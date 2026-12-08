import { describe, expect, test } from "bun:test";
import { createTerminalWheelHandler } from "../src/renderer/components/terminal-wheel";

function fixture() {
	const normal = { type: "normal" as const, baseY: 400, viewportY: 200 };
	const alternate = { type: "alternate" as const, baseY: 0, viewportY: 0 };
	const reports: number[] = [];
	const scrolls: number[] = [];
	const term = {
		rows: 24,
		buffer: { active: alternate as typeof normal | typeof alternate },
		modes: { mouseTrackingMode: "any" as "any" | "none" | "x10" | "vt200" },
		options: {
			scrollSensitivity: 1,
			fastScrollSensitivity: 5,
			macOptionClickForcesSelection: false,
		},
		scrollLines: (n: number) => scrolls.push(n),
	};
	let visible = true;
	let height = 18;
	let now = 0;
	const handler = createTerminalWheelHandler(
		term,
		() => visible,
		true,
		(_event, lines = 1) => reports.push(lines),
		() => height
	);
	const wheel = (dy: number, extra: Partial<WheelEvent> = {}) => {
		now += 16;
		const event = {
			deltaY: dy,
			deltaX: 0,
			deltaZ: 0,
			deltaMode: 0,
			wheelDeltaY: Math.round(-3 * dy),
			wheelDeltaX: 0,
			timeStamp: now,
			altKey: false,
			ctrlKey: false,
			shiftKey: false,
			metaKey: false,
			defaultPrevented: false,
			cancelable: true,
			stopped: false,
			preventDefault(this: { defaultPrevented: boolean }) {
				this.defaultPrevented = true;
			},
			stopImmediatePropagation(this: { stopped: boolean }) {
				this.stopped = true;
			},
			...extra,
		} as unknown as WheelEvent;
		handler.handle(event);
		return event;
	};
	return {
		term,
		normal,
		alternate,
		reports,
		scrolls,
		wheel,
		handler,
		hide: () => {
			visible = false;
		},
		resize: () => {
			height = 24;
		},
		idle: () => {
			now += 1000;
		},
	};
}

const distance = (reports: number[]) => reports.reduce((sum, n) => sum + n, 0);

describe("Mac precise application gestures", () => {
	// Independent expected scrollback outcomes at 18px cells: xterm's native
	// viewport receives 2px per -1 event, 5px per -4 and 50px per -40 event.
	for (const [dy, count, rows] of [
		[-1, 10, -1],
		[-4, 10, -3],
		[-40, 10, -28],
	] as const) {
		test(`${dy} x ${count} moves ${-rows} rows instead of accepting zero reports`, () => {
			const f = fixture();
			for (let i = 0; i < count; i++) f.wheel(dy);
			expect(distance(f.reports)).toBe(rows);
			expect(f.scrolls).toEqual([]);
		});
	}

	test("a gesture's distance does not depend on how many events it uses", () => {
		const slow = fixture();
		const fast = fixture();
		for (let i = 0; i < 30; i++) slow.wheel(-8);
		for (let i = 0; i < 6; i++) fast.wheel(-40);
		expect(distance(slow.reports)).toBe(-17);
		expect(distance(fast.reports)).toBe(-17);
	});

	test("acceleration and deceleration preserve gesture distance and stop synchronously", () => {
		const f = fixture();
		for (const dy of [-1, -2, -4, -8, -16, -32, -48, -32, -16, -8, -4, -2, -1]) f.wheel(dy);
		expect(distance(f.reports)).toBe(-12);
		f.idle();
		expect(distance(f.reports)).toBe(-12);
		f.wheel(4);
		expect(distance(f.reports)).toBe(-12);
		f.wheel(4);
		expect(distance(f.reports)).toBe(-11);
	});

	test("large and Alt gestures are bounded to eight reports per event without a backlog", () => {
		const f = fixture();
		f.wheel(-1200);
		expect(f.reports).toEqual([-8]);
		f.wheel(-4);
		expect(f.reports).toEqual([-8]);
		f.wheel(1200, { altKey: true });
		expect(f.reports).toEqual([-8, 8]);
	});

	test("direction, idle, geometry, reset and mouse-mode changes clear fractional movement", () => {
		for (const change of [
			(f: ReturnType<typeof fixture>) => f.handler.reset(),
			(f: ReturnType<typeof fixture>) => f.idle(),
			(f: ReturnType<typeof fixture>) => f.resize(),
			(f: ReturnType<typeof fixture>) => {
				f.term.modes.mouseTrackingMode = "vt200";
			},
		]) {
			const f = fixture();
			f.wheel(-4);
			change(f);
			f.wheel(-4);
			expect(f.reports).toEqual([]);
			f.wheel(4);
			expect(f.reports).toEqual([]);
		}
	});

	test("normal scrollback, pinch, horizontal gestures and unowned input remain native", () => {
		const f = fixture();
		for (const extra of [
			{ ctrlKey: true },
			{ shiftKey: true },
			{ metaKey: true },
			{ deltaX: 20 },
			{ cancelable: false },
		])
			expect(f.wheel(-4, extra).defaultPrevented).toBe(false);
		f.term.buffer.active = f.normal;
		expect(f.wheel(-40).defaultPrevented).toBe(false);
		f.term.buffer.active = f.alternate;
		f.term.modes.mouseTrackingMode = "none";
		expect(f.wheel(-40).defaultPrevented).toBe(false);
		f.term.modes.mouseTrackingMode = "x10";
		expect(f.wheel(-40).defaultPrevented).toBe(false);
		f.term.modes.mouseTrackingMode = "any";
		f.hide();
		expect(f.wheel(-40).defaultPrevented).toBe(false);
		expect(f.reports).toEqual([]);
	});
});
