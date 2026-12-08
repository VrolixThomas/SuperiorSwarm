# Mac trackpad follow-up — candidate, browser acceptance pending

The user confirmed the December 8 recordings used a **Mac trackpad**. The first
fix deliberately excluded precise trackpad events, so its successful discrete
wheel checks did not cover the affected device. See the recording review in
[codex-low-delta-wheel.md](codex-low-delta-wheel.md). Whether the recordings used
the dev window or installed app has not been confirmed.

## Mechanism and candidate

Pinned xterm 6.0.0 uses different paths for normal scrollback and application
mouse reporting. Its normal viewport converts legacy wheel deltas through
`StandardWheelEvent` (divide by 120) and `ScrollableElement` (50 pixels, rounding
outward), then rounds accumulated pixels to text rows. Application reporting
instead damps small pixel deltas by 0.3 and emits only one report when its computed
line count is nonzero, discarding the magnitude. Codex's default one-row response
to a mouse report therefore cannot preserve the normal viewport's distance curve.

The candidate recognizes Chromium's rounded precise Mac signal and applies the
normal viewport's distance conversion only in alternate-screen, wheel-capable
mouse mode. It preserves fractional rows, forwards through xterm's encoder, and
caps each source event at **eight reports** independently of pane height. Excess
at the cap is discarded; there is no timer, synthesized momentum, or queued flush.
The cap is conservative and still needs physical-device feel/performance review.

Direction, a gap over 250ms, geometry, sensitivity, buffer, mouse-mode, encoding,
RIS and disposal boundaries clear residual distance. Forwarded DOM events are
identified so they cannot erase their source gesture's fractional distance.
Normal scrollback, non-Mac precise input, pinch/Shift/Meta gestures and the existing
discrete-wheel handling retain their paths. The row-distance contract assumes an
application consuming one row per report, as default Codex does; other TUIs may
interpret reports differently.

## TDD evidence

- `fda042fa`: six new precise-gesture unit tests RED on the previous adapter.
  -1×10, -4×10 and -40×10 forwarded 0 rows versus expected 1, 3 and 28 at 18px cells.
  Equivalent-distance gesture and bounded burst tests failed too.
- `c831394b`: DOM propagation regression. An intermediate implementation forwarded
  five reports for -4×10 instead of three because each replacement event reset
  fractional state. After correcting the DOM test's incomplete happy-dom
  WheelEvent implementation, the same count mismatch remained RED.
- `33e86a6d`: unit/DOM GREEN. 20 wheel tests, 311 assertions. A 240px gesture split
  into 30×8px or 6×40px produces 17 rows in both cases. Slow gestures, acceleration,
  deceleration, reversal, bounded large events, coordinates and cleanup pass.

## Verification actually run

- `bun test apps/desktop/tests/terminal-wheel.test.ts apps/desktop/tests/terminal-wheel-trackpad.test.ts apps/desktop/tests/terminal-wheel-trackpad-dom.test.ts` — 20 pass.
- The above plus terminal modes, input-routing, view-sessions, paste, injection,
  exit-message, daemon replay-buffer and output-framer suites — **80 pass**, 558 assertions.
- `bun test --coverage` on the three wheel files — **98.42% lines, 82.35% functions** for terminal-wheel.ts.
- `bunx --no-install tsc --noEmit -p apps/desktop/tests/tsconfig.terminal-wheel.json` — pass.
- `bunx --no-install tsc --noEmit -p apps/desktop/tests/tsconfig.terminal-replay.json` — pass.
- `bun run --cwd apps/desktop build` — pass (existing Vite chunk warnings).
- Biome check on all eight touched source/test/config files — pass.
- `git diff --check` — pass.

Logs and the prepared local comparison server are in ignored
`out/trackpad-validation/`. The server binds to loopback only and does not launch
a browser. The browser fixture checks real xterm normal viewport distance against
SGR-driven visible numbered transcript movement, reversal and stopping. Its
baseline bundle uses `fab42e51`'s wheel code; its candidate bundle uses this fix.

## Outstanding validation

The browser/native suites were updated but **not run this turn**. The user's
AGENTS.md instructions require the already-running Chrome profile and prohibit
an isolated browser fallback. Inventory confirmed Google Chrome is running but
reported `The browser access host is unavailable`. No Chrome/Chromium/Electron
browser instance was launched as a workaround. The user was asked to connect the
existing Chrome session. The happy-dom tests are DOM unit tests, not browser or
physical-device evidence.

After connection: execute baseline then candidate gesture fixtures, inspect
visible movement, run encoding/lifecycle comparisons, and capture real trackpad
input if response still differs. Finally compare actual fullscreen Codex and
Claude with the user's device, including stopping, reversal and inertia. Do not
claim physical acceptance from unit arithmetic. The existing unrelated bun.lock
change was preserved. No push, PR, merge, deployment or release was performed.
