# Keep-awake authorized-launch validation

Validated on macOS 26.5.2 with Bun 1.3.9, starting at `17a316bf`.
Requirements came from the task: administrator approval must start the guardian,
the readiness handshake must return while it remains alive, and releasing the
lease or losing the app PID must restore sleep. Unexpected launch diagnostics
must not reach the settings UI.

## Cause and change

[Apple's nohup implementation](https://github.com/apple-oss-distributions/shell_cmds/blob/main/nohup/nohup.c)
calls `_vprocmgr_detach_from_console` before `execvp`. Failure exits before the
guardian can start or emit `SUPERIORSWARM_KEEP_AWAKE_READY`. The reported
administrator-authorized launch received that failure on stdout because stderr
was redirected there. A plain detached shell did not reproduce the OS failure on
this machine; the regression injects the observed failure at that boundary.

The launcher now backgrounds `(trap '' HUP; exec /bin/sh ...)`. Ignoring HUP
before exec preserves hangup immunity from the guardian's first instruction
without invoking console detachment. Stdin remains disconnected; stdout remains
open until readiness and is then closed by the existing guardian redirection.
Lock ownership, lease/app PID checks, pre-write rollback marking, restoration
retry, and quit integration are unchanged. The authorization boundary allows
only the exact readiness token or either known actionable guardian error; other
output becomes a fixed message without commands or local paths.

## RED evidence

Before changing production code:

```sh
bun test apps/desktop/tests/keep-awake-guard.test.ts -t 'detached authorized-launch'
```

```text
Expected: "SUPERIORSWARM_KEEP_AWAKE_READY"
Received: "nohup: can't detach from console: No such process"
0 pass, 1 fail, 9 filtered out
```

The original test used `execFile` with a detached option; TypeScript subsequently
identified that `execFile` does not support that option. The final test uses
`spawn({ detached: true })` and waits for stdout pipe closure. RED was recaptured
against the original `17a316bf` guardian with that corrected harness:

```sh
bun --no-env-file test apps/desktop/tests/keep-awake-guard.test.ts -t 'detached authorized-launch'
```

Same exact expected/received mismatch: **0 pass, 1 fail, 9 filtered out**, exit 1.
The fixed source was restored immediately afterward.

The authorization tests initially failed to load the not-yet-exported injection
boundary. After exposing the existing logic without changing its behavior,
`bun test apps/desktop/tests/keep-awake-authorization.test.ts` produced **5 pass,
5 fail**. For example, the expected safe helper-start message was replaced by
the raw `nohup: can't detach from console: No such process` diagnostic. After
sanitization, all ten authorization cases passed.

## Verification commands and results

Run from the worktree root unless specified otherwise. No real `pmset`, privileged
AppleScript, Keychain, credentials, or signing tooling was used. Guardian tests
replace every absolute `pmset` path and the `/var/run` lock before execution and
assert that neither real path remains. Fixtures live inside the worktree and are
removed after tests. The AppleScript pipe test strips administrator privileges.

```sh
bun --no-env-file test --coverage apps/desktop/tests/keep-awake-authorization.test.ts apps/desktop/tests/keep-awake-guard.test.ts apps/desktop/tests/keep-awake.test.ts
```

**31 pass, 0 fail, 98 assertions.** Aggregate coverage: **96.85% lines, 83.33%
functions**. Guardian builder: 100% lines/functions. Service: 93.70% lines;
the real OS execution/read/remove callbacks remain intentionally unexecuted.

| Guarantee | Test coverage |
| --- | --- |
| Launch works when console detachment is unavailable | Detached shell with an injected failing nohup executable |
| Guardian survives launcher hangup and releases the readiness pipe | Real background shell, SIGHUP to its recorded PID, live lock and fake power state |
| Disable and normal quit restore sleep | Real guardian lease removal plus service dispose/idempotence tests |
| Abrupt app exit restores sleep independently | SIGKILL to a disposable owner process with the lease still present |
| Late approval cannot enable after quit | Missing lease before guardian startup and pending service authorization tests |
| Failed enable restores sleep; restoration retries retain ownership | Fake pmset failure controls and observed `disablesleep 1`/`0` calls |
| Existing overrides and concurrent instances are preserved | Fake power state and shared isolated lock tests |
| Only exact readiness succeeds; diagnostics stay out of UI | Injected AppleScript output/rejection, known errors, cancellation, malformed output |

```sh
bun --no-env-file test apps/desktop/tests/process-watchdog.test.ts apps/desktop/tests/single-instance.test.ts apps/desktop/tests/pane-lifecycle.test.ts apps/desktop/tests/update-store.test.ts apps/desktop/tests/installing-overlay-state.test.ts apps/desktop/tests/with-timeout.test.ts
```

**27 pass, 3 fail.** All three failures are in `installing-overlay-state.test.ts`:
`setInstalling is not a function`. The test, `update-store.ts`, and `shared/updater.ts`
were extracted with `git show 17a316bf:<path>` to a temporary directory inside the
worktree, with the same installed dependencies. Running that baseline test with
`bun --no-env-file test ./apps/desktop/tests/installing-overlay-state.test.ts`
reproduced **0 pass, 3 fail**, exit 1. Those unrelated files were not changed.

```sh
bun --no-env-file test --preload ./apps/desktop/tests/preload-electron-mock.ts apps/desktop/tests/ipc-safety.test.ts
```

**29 pass, 0 fail**, with Electron/logging mocked.

```sh
node_modules/.bin/biome check apps/desktop/src/main/services/keep-awake.ts apps/desktop/src/main/services/keep-awake-guard.ts apps/desktop/tests/keep-awake-authorization.test.ts apps/desktop/tests/keep-awake-guard.test.ts apps/desktop/tests/keep-awake.test.ts
git diff --check
```

Both passed. Biome's initial quote-format finding was fixed with `biome check --write`.

From `apps/desktop`:

```sh
../../node_modules/.bin/tsc --noEmit --target ES2022 --module ESNext --moduleResolution bundler --types bun --strict --esModuleInterop --skipLibCheck --isolatedModules --moduleDetection force --noUncheckedIndexedAccess --noUnusedLocals --noUnusedParameters --noFallthroughCasesInSwitch --noPropertyAccessFromIndexSignature src/main/services/keep-awake.ts src/main/services/keep-awake-guard.ts tests/keep-awake-authorization.test.ts tests/keep-awake-guard.test.ts tests/keep-awake.test.ts
```

Passed. Running the same command from the root initially failed to resolve
workspace-local Bun types; using the desktop working directory resolved it.
The unsupported detached option found by this check was corrected as described above.

Production build: `bun --no-env-file run build` from `apps/desktop`, invoked with
a clean environment containing only `PATH`, a worktree-local `TMPDIR`, and `CI=1`.
The worktree's `.env` symlink was temporarily renamed to
`.env.keep-awake-build-held` and restored in a Python `finally` block, without
reading its target. **Exit 0**, main/preload/renderer bundles and native helpers
built. Vite reported mixed static/dynamic imports and outdated Browserslist data.
No packaging, signing, or app launch was performed.

Dependencies were installed using `bun install --frozen-lockfile --ignore-scripts`
with `--cache-dir` and `TMPDIR` inside this worktree. The lockfile did not change.
The full monolithic suite was not run: repository guidance identifies its local
timeout/fd-exhaustion failures; scoped desktop tests were used instead.

## Commits and remaining gate

- `fcefe26b`: initial launcher RED regression.
- `51302dc2`: minimal launcher fix; 21 guardian/service tests GREEN.
- `3fc8151a`: authorization response specification.
- `03dd3ef3`: sanitization; 21 authorization/service tests GREEN.
- `ffe83636`: supported detached spawn harness; original-source RED recaptured,
  31 focused tests GREEN, TypeScript/Biome passed.

Commit signing was disabled to avoid signing-identity access. The existing
graphify hook ran but reported `No module named 'graphify'`; no explicit graph
rebuild was run because graphify-out links outside the worktree.

**Manual gate remains:** on a separately authorized real-device run, approve
the administrator prompt, verify readiness and continued work with the lid
closed, then confirm restoration to `pmset disablesleep 0` after disable,
normal quit, abrupt app exit, and an enable/quit race. Check cancellation and
safe failure messaging in the settings UI. The tests model the failing OS
boundary and actual shell lifecycle; they do not validate privileged bootstrap
behavior or the physical power transition on hardware.
