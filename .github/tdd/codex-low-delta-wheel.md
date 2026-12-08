# Codex alternate-screen low-delta wheel regression

User-requested strict TDD, derived from the reported fullscreen Codex failure.
Baseline: `17a316bf`. xterm 6.0.0, Electron 40.8.5, Chromium 144.0.7559.236,
Bun 1.3.9 on macOS. No physical device or live Codex session was driven.

The user subsequently confirmed a Mac trackpad. See the
[trackpad candidate and outstanding validation](mac-trackpad-scroll.md); the
discrete-wheel behavior documented below is historical.

## December 8 recording review — scroll-feel acceptance still open

The user reported that Codex scrolling still feels uneven and less intuitive
than Claude, and supplied two Desktop recordings: `Screen Recording 2026-12-08
at 22.48.33.mov` (Codex 0.174.0) and `Screen Recording 2026-12-08 at
22.49.37.mov` (Claude). Both were inspected as frame sequences. This feedback
does not satisfy the physical-device acceptance gate; the earlier GREEN results
prove the narrow report-delivery fix, not equivalent scrolling feel.

An approximate image-translation analysis found 134 trackable Codex movements:
126 at 30 recorded pixels (one text row), eight at 60. Of 124 trackable Claude
movements, 70 were 30 pixels, with the others ranging from 60 to 270. These are
selected visible frame transitions, not wheel events, latency measurements, or
an equal-input benchmark. Both views move in text-row increments. Codex's much
less variable distance response warrants investigation before adding smoothing
or changing report counts.

The recordings contain no wheel delta/timestamp stream, so they cannot identify
whether the remaining mismatch is input classification, lost wheel distance,
event pacing, or application processing. Device type and whether the recorded
window is the worktree development build were requested from the user. A dev
process from this worktree was running, but that alone does not identify the
recorded window. Next evidence must correlate physical gestures, emitted reports
and visible transcript movement. No additional scrolling code was changed on
the basis of these videos. Local analysis artifacts are in ignored
`out/scroll-recording-review/`; recordings were read without modification.

## Cause and bounded behavior

`CoreMouseService.consumeWheelEvent` divides pixel input by cell height, applies
0.3 damping below 50px, and truncates accumulated fractions. With 18px cells,
ten discrete -1px or -4px events produce no application reports. The old native
test accepted equality with stock xterm even when both emitted zero.

The adapter now forwards exactly one LINE event to xterm for an owned vertical
pixel event below 50px in the alternate buffer with wheel-capable mouse tracking,
when Chromium's legacy fields indicate discrete ticks. It requires a nonzero,
correctly signed multiple of 120 and excludes the rounded precise-scrolling
signal `wheelDeltaY ≈ -3 * deltaY`. Ambiguous/missing signals remain native.

xterm still owns coordinates, modifiers, protocol encoding, replay-gated input,
and binary delivery. No manual SGR encoding, repeated reports, timers, extra
application residue, sensitivity changes, or delayed flushes were added. Larger
pixels, precise trackpad events, normal scrollback, and alternate arrow fallback
remain native. Normal scrollback LINE/PAGE normalization is unchanged.

## RED / GREEN checkpoints

- `77c284a5` — RED tests. The trusted native -1×10 and -4×10 gestures each
  yielded `text: []`, `movement: 0`, `wheelDeltaY: 120`, alternate buffer and
  `mouse: any`. Assertion: `Expected: > 0; Received: 0`. The browser byte test
  failed with `discrete -1x10 preserves bytes/modifiers`; unit ownership failed
  with `Expected: true; Received: false`.
- `6f287f8c` — GREEN: 12 tests passed, 541 assertions. Both gestures emitted ten
  reports, each `ESC[<64;41;13M`, matching the native line-event encoding oracle.
- `2f17318c` — additional RED for rounded precise input. Native precise
  -40.1×10 emitted ten reports instead of stock xterm's six. Unit tests also
  detected accidental ownership near ±40px.
- `4b6afe12` — GREEN with integer-rounding tolerance. 12 tests passed, 618
  assertions, including 77 native cases. Precise -39.9/-40/-40.1×10 all retain
  six reports; discrete -1/-4×10 retain ten. Native -120 and -1200 single events
  each retain one report. Every application case is bounded by source-event count.

## Commands and results

Commands run from the worktree root. Test scratch was kept inside the worktree
using `TMPDIR="$PWD/.tmp"`; the socket-only test used `TMPDIR=.tmp` to stay below
macOS's Unix-socket pathname limit. Logs were retained in ignored
`out/terminal-wheel-validation/`.

```sh
bun test apps/desktop/tests/terminal-wheel.test.ts \
  apps/desktop/tests/terminal-wheel-electron.test.ts \
  apps/desktop/tests/terminal-wheel-native.test.ts
# Final: 12 pass, 0 fail, 618 assertions; 77 trusted native cases.

bun test apps/desktop/tests/terminal-modes.test.ts \
  apps/desktop/tests/terminal-input-routing.test.ts \
  apps/desktop/tests/terminal-view-sessions.test.ts \
  apps/desktop/tests/terminal-paste.test.ts \
  apps/desktop/tests/terminal-injection.test.ts \
  apps/desktop/tests/terminal-exit-message.test.ts \
  apps/desktop/tests/daemon/terminal-replay-buffer.test.ts \
  apps/desktop/tests/daemon/terminal-output-framer.test.ts
# 60 pass, 0 fail, 247 assertions.

bun test apps/desktop/tests/terminal-output-recovery.test.ts
# 2 pass (real zsh PTY recovery included).
TMPDIR=.tmp bun test apps/desktop/tests/terminal-input-transport.test.ts
# 1 pass, 7 assertions: renderer/preload/main/socket/PtyManager bytes.
bun test apps/desktop/tests/terminal-replay-pty.test.ts
# 1 pass: real PTY replay and final output.

bun run --cwd apps/desktop build
# PASS: main, preload and renderer production output; existing Vite chunk warnings.
bunx --no-install tsc --noEmit -p apps/desktop/tests/tsconfig.terminal-wheel.json
bunx --no-install tsc --noEmit -p apps/desktop/tests/tsconfig.terminal-replay.json
# Both PASS, including all touched TypeScript files.

bunx --no-install biome check \
  apps/desktop/src/renderer/components/terminal-wheel.ts \
  apps/desktop/tests/terminal-wheel.test.ts \
  apps/desktop/tests/terminal-wheel-native.test.ts \
  apps/desktop/tests/terminal-wheel-electron.test.ts \
  apps/desktop/tests/fixtures/terminal-wheel-browser.ts \
  apps/desktop/tests/fixtures/terminal-wheel-native-browser.ts \
  apps/desktop/tests/fixtures/terminal-wheel-native-electron.cjs \
  apps/desktop/tests/tsconfig.terminal-wheel.json
# PASS: 8 files, no fixes needed after formatting.
git diff --check
# PASS.
```

| Guarantee | Evidence |
| --- | --- |
| Meaningful discrete low deltas are nonzero | Native -1×10/-4×10; explicit nonzero assertion, not baseline equality |
| Coordinates and modifiers preserved | Browser SGR/SGR-pixel byte oracle; both directions, Alt/Ctrl; native exact coordinates |
| No report multiplication | At most one report per original event; -120/-1200 stay at one |
| Trackpad behavior preserved | Trusted precise events at -1/-4/-39.9/-40/-40.1/-120/-1200 match stock |
| Shell/Claude scrollback preserved | Native normal-buffer comparisons; browser full scrollback, redraw and replay checks |
| Lifecycle and direction changes | Reversal, buffer/mouse toggles, RIS, replacement/disposal, replay suppression |
| Existing binary input remains valid | Browser high-bit binary encoding and neighboring input transport tests |

## Environment limitations and manual QA

The first neighboring batch had 61 passes and seven failures: missing SQLite
binding, non-executable PTY helper, overly long socket path, and a Bun bundler
`EISDIR` failure. Dependencies were installed locally with frozen lockfile and
scripts disabled; executable Electron and SQLite artifacts were copied into this
worktree, and the local PTY helper was made executable. Recovery, transport and
replay reruns pass. Four unchanged `daemon/scrollback-store.test.ts` tests still
fail because Bun reports `'better-sqlite3' is not yet supported in Bun`; this is
an explicit validation limitation, not a wheel regression or a passing suite.

`bun test --coverage apps/desktop/tests/terminal-wheel.test.ts` passes: 80% functions,
63.64% lines. Bun does not instrument the Electron process; its uncovered range
is the DOM installation/dispatch/lifecycle path exercised by the browser suite.
A separate Chromium `Profiler.startPreciseCoverage` run of that browser fixture,
mapped through Bun's source map, covered 169/174 mapped source lines (97.13%).
Command: `TMPDIR="$PWD/.tmp" bun .tmp/browser-coverage.ts`; the diagnostic runner
and output are retained with the local validation logs. This is mapped V8 line
coverage, not a merged Bun coverage percentage. The first profiler attempt
started before navigation and timed out; the successful run started profiling
after loading the empty fixture document and before evaluating its bundle.

Git hooks ran and reported `No module named 'graphify'`. The graph directory is a
symlink outside this worktree, so no separate graph rebuild was attempted.

Remaining human QA: use the affected physical mouse and a trackpad in actual
fullscreen Codex, with the same pane/font/OS settings. Check slow ticks, repeated
ticks, fast bursts, reversal, stopping, inertia, modifiers, leaving/re-entering
mouse/alternate modes and switching chats. Confirm visible transcript movement
and comfortable speed, then compare normal Claude/shell scrollback. Chromium
legacy fields are a bounded compatibility signal, not universal device identity;
devices/drivers without that signal are intentionally left on xterm's native path.
No 30-minute lifecycle soak, fresh install, or release/distribution QA was run.
No push, PR, merge, deploy or release was performed.
