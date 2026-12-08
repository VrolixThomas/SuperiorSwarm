import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Terminal } from "@xterm/xterm";
import { Window } from "happy-dom";
import { installTerminalWheelHandler } from "../src/renderer/components/terminal-wheel";

// DOM event propagation unit test, not a launched/headless browser.
const dom = new Window();
// happy-dom's WheelEvent omits MouseEvent fields; use its MouseEvent base.
class TestWheelEvent extends dom.MouseEvent {
	static DOM_DELTA_LINE = 1;
	readonly deltaY: number;
	readonly deltaX: number;
	readonly deltaZ: number;
	readonly deltaMode: number;
	constructor(
		type: string,
		init: {
			bubbles?: boolean;
			cancelable?: boolean;
			clientX?: number;
			clientY?: number;
			altKey?: boolean;
			ctrlKey?: boolean;
			shiftKey?: boolean;
			metaKey?: boolean;
			deltaY?: number;
			deltaX?: number;
			deltaZ?: number;
			deltaMode?: number;
		} = {}
	) {
		super(type, init);
		this.deltaY = init.deltaY ?? 0;
		this.deltaX = init.deltaX ?? 0;
		this.deltaZ = init.deltaZ ?? 0;
		this.deltaMode = init.deltaMode ?? 0;
	}
}
const original = new Map<string, PropertyDescriptor | undefined>();
beforeAll(() => {
	for (const [key, value] of Object.entries({
		Element: dom.Element,
		WheelEvent: TestWheelEvent,
		ResizeObserver: dom.ResizeObserver,
		navigator: { platform: "MacIntel" },
	})) {
		original.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
		Object.defineProperty(globalThis, key, { value, configurable: true });
	}
});
afterAll(() => {
	for (const [key, descriptor] of original) {
		if (descriptor) Object.defineProperty(globalThis, key, descriptor);
		else Reflect.deleteProperty(globalThis, key);
	}
	dom.close();
});

function fixture() {
	const container = dom.document.createElement("div");
	const root = dom.document.createElement("div");
	const screen = dom.document.createElement("div");
	screen.className = "xterm-screen";
	screen.checkVisibility = () => true;
	screen.getBoundingClientRect = () => new dom.DOMRect(0, 0, 800, 432);
	root.append(screen);
	container.append(root);
	dom.document.body.append(container);
	const modeHandlers: Array<(params: number[]) => boolean> = [];
	let subscriptions = 0;
	const subscribe = () => {
		subscriptions++;
		return {
			dispose: () => {
				subscriptions--;
			},
		};
	};
	const term = {
		element: root,
		rows: 24,
		options: { scrollSensitivity: 1, fastScrollSensitivity: 5 },
		buffer: { active: { type: "alternate", baseY: 0, viewportY: 0 }, onBufferChange: subscribe },
		modes: { mouseTrackingMode: "any" },
		onResize: subscribe,
		parser: {
			registerCsiHandler: (_id: unknown, handler: (params: number[]) => boolean) => {
				modeHandlers.push(handler);
				return subscribe();
			},
			registerEscHandler: subscribe,
		},
	};
	const forwarded: Array<{ dy: number; x: number; y: number; alt: boolean }> = [];
	root.addEventListener("wheel", (event) => {
		if (event instanceof TestWheelEvent && event.deltaMode === 1)
			forwarded.push({ dy: event.deltaY, x: event.clientX, y: event.clientY, alt: event.altKey });
	});
	const dispose = installTerminalWheelHandler(
		container as unknown as HTMLElement,
		term as unknown as Terminal,
		() => true
	);
	const wheel = (dy: number, altKey = false) => {
		const event = new TestWheelEvent("wheel", {
			deltaY: dy,
			bubbles: true,
			cancelable: true,
			clientX: 45,
			clientY: 72,
			altKey,
		});
		Object.defineProperties(event, { wheelDeltaY: { value: -3 * dy }, wheelDeltaX: { value: 0 } });
		screen.dispatchEvent(event);
	};
	return { forwarded, wheel, modeHandlers, dispose, container, subscriptions: () => subscriptions };
}

test("forwarding through DOM propagation preserves precise fractions and coordinates", () => {
	const f = fixture();
	try {
		for (let i = 0; i < 10; i++) f.wheel(-4);
		expect(f.forwarded).toEqual(
			Array.from({ length: 3 }, () => ({ dy: -1, x: 45, y: 72, alt: false }))
		);
	} finally {
		f.dispose();
		f.container.remove();
	}
});

test("mouse mode boundaries discard fractions even with no wheel between disable and enable", () => {
	const f = fixture();
	try {
		f.wheel(-4);
		for (const handler of f.modeHandlers) expect(handler([1003])).toBe(false);
		f.wheel(-4);
		expect(f.forwarded).toEqual([]);
		f.wheel(-4);
		expect(f.forwarded).toHaveLength(1);
	} finally {
		f.dispose();
		f.container.remove();
	}
	expect(f.subscriptions()).toBe(0);
	f.wheel(-120);
	expect(f.forwarded).toHaveLength(1);
});
