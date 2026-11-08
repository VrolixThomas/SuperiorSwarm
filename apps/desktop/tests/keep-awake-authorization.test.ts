import { describe, expect, mock, test } from "bun:test";
import { authorizeKeepAwake } from "../src/main/services/keep-awake";

describe("keep-awake authorization boundary", () => {
	test("requires the exact readiness handshake and retains administrator authorization", async () => {
		const run = mock(async (_script: string) => "SUPERIORSWARM_KEEP_AWAKE_READY\n");
		await authorizeKeepAwake("/test/lease", run);
		expect(run).toHaveBeenCalledTimes(1);
		expect(run.mock.calls[0]?.[0]).toContain("with administrator privileges");
	});

	test.each([
		"nohup: can't detach from console: No such process",
		"/private/test/lease: shell error\nsecret diagnostic",
		"SUPERIORSWARM_KEEP_AWAKE_READY\nextra output",
		"",
	])("sanitizes unexpected launch output: %s", async (output) => {
		await expect(authorizeKeepAwake("/test/lease", async () => output)).rejects.toThrow(
			"macOS could not start the keep-awake helper. Try enabling keep awake again."
		);
	});

	test.each([
		"Another SuperiorSwarm keep-awake session is active or still restoring sleep.",
		"Sleep is already disabled by another app or system setting. Turn that off first.",
	])("preserves the known actionable guardian response: %s", async (message) => {
		await expect(authorizeKeepAwake("/test/lease", async () => `${message}\n`)).rejects.toThrow(
			message
		);
	});

	test("does not allow a known message to smuggle additional diagnostics", async () => {
		await expect(
			authorizeKeepAwake(
				"/test/lease",
				async () =>
					"Another SuperiorSwarm keep-awake session is active or still restoring sleep.\n/private/test"
			)
		).rejects.toThrow(
			"macOS could not start the keep-awake helper. Try enabling keep awake again."
		);
	});

	test("sanitizes osascript rejection without exposing the command or paths", async () => {
		await expect(
			authorizeKeepAwake("/test/lease", async () => {
				throw new Error("Command failed: osascript -e /private/test\nraw shell command");
			})
		).rejects.toThrow(
			"macOS could not authorize keep awake. Try again and approve the administrator prompt."
		);
	});

	test("preserves a useful cancellation message", async () => {
		await expect(
			authorizeKeepAwake("/test/lease", async () => {
				throw new Error("execution error: User canceled. (-128)");
			})
		).rejects.toThrow("Administrator approval was canceled. Keep awake is still off.");
	});
});
