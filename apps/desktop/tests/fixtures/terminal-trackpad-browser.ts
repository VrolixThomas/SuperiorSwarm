import { Terminal } from "@xterm/xterm";
import {
	TERMINAL_SCROLL_OPTIONS,
	installTerminalWheelHandler,
} from "../../src/renderer/components/terminal-wheel";

const tick = () =>
	new Promise<void>((resolve) =>
		requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
	);
const assert = (value: unknown, label: string) => {
	if (!value) throw Error(label);
};
const label = (n: number) => `transcript row ${String(n).padStart(4, "0")}`;

async function pane(application: boolean) {
	const host = document.createElement("div");
	host.style.cssText = "width:800px;height:450px;position:relative";
	document.body.append(host);
	const term = new Terminal({
		allowProposedApi: true,
		rows: 24,
		cols: 80,
		fontSize: 13,
		lineHeight: 1.2,
		scrollback: 1000,
		...TERMINAL_SCROLL_OPTIONS,
	});
	term.open(host);
	const write = (s: string) => new Promise<void>((resolve) => term.write(s, resolve));
	await write(Array.from({ length: 500 }, (_, i) => label(i)).join("\r\n"));
	let row = 200;
	const reports: string[] = [];
	const paint = () =>
		term.write(
			`\x1b[H${Array.from({ length: 24 }, (_, i) => `${label(row + i)}\x1b[K`).join("\r\n")}`
		);
	if (application) {
		await write("\x1b[?1049h\x1b[?1003h\x1b[?1006h");
		paint();
	} else term.scrollToLine(200);
	const cleanup = application ? installTerminalWheelHandler(host, term, () => true) : () => {};
	term.onData((data) => {
		reports.push(data);
		assert(
			data.startsWith("\x1b[<64;") || data.startsWith("\x1b[<65;"),
			"correct SGR wheel encoding"
		);
		row += data.startsWith("\x1b[<64;") ? -1 : 1;
		paint();
	});
	await tick();
	return {
		term,
		reports,
		write,
		wheel(dy: number) {
			const screen = host.querySelector(".xterm-screen");
			if (!screen) throw Error("Missing screen");
			const rect = screen.getBoundingClientRect();
			const event = new WheelEvent("wheel", {
				deltaY: dy,
				bubbles: true,
				cancelable: true,
				clientX: rect.left + 100,
				clientY: rect.top + 100,
			});
			Object.defineProperties(event, {
				wheelDeltaY: { value: Math.round(-3 * dy) },
				wheelDeltaX: { value: 0 },
			});
			screen.dispatchEvent(event);
		},
		position: () => (application ? row : term.buffer.active.viewportY),
		visible: () =>
			term.buffer.active.getLine(term.buffer.active.viewportY)?.translateToString(true),
		dispose() {
			cleanup();
			term.dispose();
			host.remove();
		},
	};
}

// Runs in the user's existing Chrome, or the explicitly authorized native test
// runner. It never creates a browser process and needs no external services.
export async function runTrackpadBrowserTests() {
	const evidence: Array<{
		gesture: string;
		normalRows: number;
		applicationRows: number;
		visible: string | undefined;
	}> = [];
	for (const [gesture, deltas] of [
		["slow 1px", Array(10).fill(-1)],
		["slow 4px", Array(10).fill(-4)],
		["30 small events", Array(30).fill(-8)],
		["6 larger events", Array(6).fill(-40)],
		["rounded precise", Array(10).fill(-40.1)],
		[
			"momentum and reversal",
			[-1, -2, -4, -8, -16, -32, -48, -32, -16, -8, -4, -2, -1, 4, 8, 16, 32, 16, 8, 4],
		],
	] as Array<[string, number[]]>) {
		const normal = await pane(false);
		const application = await pane(true);
		try {
			for (const dy of deltas) {
				const before = application.reports.length;
				normal.wheel(dy);
				application.wheel(dy);
				assert(application.reports.length - before <= 8, "bounded per-event reports");
				await tick();
			}
			await application.write("");
			const normalRows = normal.position() - 200;
			const applicationRows = application.position() - 200;
			assert(normalRows !== 0, `${gesture}: normal scrollback must actually move`);
			assert(applicationRows !== 0, `${gesture}: application transcript must actually move`);
			assert(
				Math.abs(normalRows - applicationRows) <= 1,
				`${gesture}: normal=${normalRows}, application=${applicationRows}`
			);
			assert(
				application.visible() === label(application.position()),
				"SGR input visibly repaints transcript"
			);
			const stopped = application.position();
			await tick();
			assert(application.position() === stopped, "no movement after input stops");
			evidence.push({ gesture, normalRows, applicationRows, visible: application.visible() });
		} finally {
			normal.dispose();
			application.dispose();
		}
	}
	return evidence;
}
