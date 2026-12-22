# Development

[English](development.md) | [简体中文](zh-CN/development.md)

## Requirements

- **macOS or Linux** (x64 and arm64)
- **Bun 1.4.2** (runtime, SQLite, test runner, and binary compiler; pinned in `packageManager` and CI, with matching `bun-types`)
- **tmux** (helper session management)

`jq` is useful for shell examples but is not required by the runtime itself.

Skill installation also requires Node.js >=22.20.0 and working `npx`, matching the [skills CLI requirement](https://github.com/vercel-labs/skills/blob/v1.7.0/package.json). Both installation entry points check these prerequisites; the public installer does so before any download or runtime replacement. The compiled ahelpa runtime does not require Node.js.

The end-to-end gate also requires authenticated helper CLIs for the drivers being exercised. Verify the binaries with `command -v claude`, `command -v codex`, and `command -v kimi`; verify authentication with each CLI's own status or a harmless request.

## Repository Layout

```
src/
  cli.ts                   # Process entry point
  command-contract.ts      # Command registry and dispatch
  commands/                # launch, wait, session-ops
  drivers/                 # Agent-specific adapters
  *.ts                     # Core modules (state, daemon, wakeup, etc.)
tests/                     # Bun test suite
scripts/
  install.sh               # Public installer: release binary + global skills
  deploy-local.sh          # Install local binary + global hard-copy skills
  closure-gate.sh          # End-to-end verification gate
  launch-failures.ts       # Sort kept failed-launch screens into known shapes (read-only)
  package-skill.ts         # Skill packaging (docs + runtime bundle)
  skill-package.ts         # Packaging helpers
skill/
  SKILL.md                 # Agent-facing skill documentation
  references/              # Platform-specific guidance
  bundle/                  # Generated runtime tarball (git-ignored)
docs/                      # Public documentation
dist/                      # Build output (git-ignored)
```

## Documentation i18n

English is the default documentation language. Simplified Chinese translations live beside it:

- `README.md` and `README.zh-CN.md`
- `docs/*.md` and `docs/zh-CN/*.md`

When editing user-facing documentation, update both language versions in the same change unless the edit is intentionally language-specific.

Exception: the candidate cards in `docs/backends/*.md` are English-only. They are dated, agent-facing evidence about third-party products, not user-facing documentation, and a translation would only drift. `docs/backends.md` itself stays bilingual.

## Source vs Installed Runtime

This repository is the source tree. The installed runtime is a compiled binary generated from it.

| | Source tree | Installed runtime |
| --- | --- | --- |
| Location | This git repo | `~/.ahelpa/bin/ahelpa` |
| Edit | `src/`, `skill/`, `tests/`, `docs/` | Do not patch directly |
| Run | `bun run src/cli.ts <cmd>` | `ahelpa <cmd>` |
| Test | `bun run test` | `bun run closure:gate` |

`bun run src/cli.ts` is convenient during development but does not replace testing the installed binary after deployment.

## Common Commands

```bash
bun run test                   # Run the test suite (parallel)
bun run typecheck              # tsc --noEmit over src/ and tests/
bun run build                  # Compile to dist/ahelpa
bun run package:skill          # Build skill package with runtime bundle
bash scripts/deploy-local.sh   # Deploy runtime + global hard-copy skills
ahelpa install-skill           # Refresh global skill from the public repo
bun run closure:gate           # End-to-end closure gate
bun run scripts/upstream-check.ts          # Read-only: newer helper CLIs, new models, defaults a CLI dropped
bun run scripts/drift-check.ts --dry-run   # Helper CLIs whose installed version is not verified here
```

## Build and Package

The repository does not track compiled binary bundles. To build:

```bash
bun run build
```

This compiles `src/cli.ts` into a standalone binary at `dist/ahelpa`.

To build the full skill package (binary + documentation + tarball):

```bash
bun run package:skill
```

This produces:
- `dist/ahelpa` — compiled binary
- `skill/bundle/ahelpa-<platform>.tar.gz` — runtime tarball for skill distribution (platform is e.g. `darwin-arm64`, `linux-x64`)
- `dist/ahelpa.skill` — packaged skill

All generated artifacts are git-ignored.

## Deployment

Install the compiled binary and refresh global skills locally:

```bash
bash scripts/deploy-local.sh
```

This copies the binary to `~/.ahelpa/bin/ahelpa`, then runs:

```bash
ahelpa install-skill --source ./skill
```

`install-skill` delegates to `npx skills@latest` instead of reimplementing agent skill installation. The policy is fixed: global scope, hard-copy mode, and explicit `codex` + `claude-code` + `kimi-code-cli` targets. Ensure `~/.ahelpa/bin` is on your `PATH`.

Public installs use the release installer:

```bash
curl -fsSL https://raw.githubusercontent.com/alterxyz/ahelpa/main/scripts/install.sh | bash
```

The public installer resolves `latest` to a specific tag and downloads the platform tarball plus `SHASUMS256.txt` from that release. It verifies SHA-256, requires an archive containing only the regular `ahelpa` file, and checks that the executable's version matches the tag before replacing an installation. Replacement is atomic within the destination directory; the previous binary is retained as `ahelpa.backup.*`. Runtime and skill use the same tag. Skill installation is a subsequent step; if it fails, the new runtime and previous binary backup remain available.

Installer overrides:

| Variable | Purpose |
| --- | --- |
| `AHELPA_VERSION` | Explicit release tag; default `latest` is resolved once |
| `AHELPA_BIN_DIR` | Runtime installation directory |
| `AHELPA_REPO` | Release and skill source as `owner/repository` |
| `AHELPA_ARCHIVE_URL` | Custom archive URL; requires one checksum override below |
| `AHELPA_SHA256` | Trusted archive SHA-256 digest |
| `AHELPA_CHECKSUM_URL` | Alternate manifest with an entry for the platform archive |

Use only one checksum override. Old releases without a manifest require an explicit trusted digest or alternate manifest; verification is never silently skipped. A custom archive must match `AHELPA_VERSION`, which also selects its skill source.

### Release workflow

The tag workflow builds on native macOS and Linux runners for both architectures, checks source types and installer fixtures, and smoke-tests the compiled and packaged binaries. A publish job waits for all four builds, assembles the checksum manifest, then creates or resumes a draft GitHub Release. Releases stay in draft until their assets upload. Published releases cannot be overwritten by rerunning the workflow; use a new version tag. The tag must match `package.json`.

Builds use Bun 1.4.2 instead of a moving `latest`. Checkout v5, upload-artifact v6, and download-artifact v7 declare Node 24 runtimes, following [GitHub Actions' Node 20 retirement](https://github.blog/changelog/2026-09-23-node-20-is-no-longer-available-in-github-actions/).

The macOS matrix uses `macos-15` and `macos-15-intel`: [macOS 13 has retired](https://github.blog/changelog/2025-09-19-github-actions-macos-13-runner-image-is-closing-down/), and [macOS 14 retirement is scheduled for 2026-11-02](https://github.blog/changelog/2026-10-01-github-actions-macos-14-runner-image-retirement/). Publish a release containing the manifest before distributing the new installer to users of older releases.

## Testing

For ordinary code changes:

```bash
bun run test
```

`bun run test` runs `scripts/test.sh`: `bun test --parallel` over every test file except a few timing-bound ones, then those in a second parallel pass. They time real processes against limits of a few seconds (git deadlines, help-probe timeouts) and miss them when the first pass saturates the CPU; the script lists them with reasons. The run takes about 30 s and ends with two `Ran N tests` summaries. Plain `bun test` still runs the files one at a time, in about 85 s.

On macOS every newly written executable costs about 0.1 s on its first run (a system assessment that runs one at a time across the machine). Fixtures that need fake commands therefore write them once per test file and read their scenario from the environment.

The Bun test preload assigns temporary `AHELPA_HOME` and `AHELPA_TMP_DIR` roots, replacing any inherited ones, and removes them afterwards: one pair for a plain `bun test` run, one per test file under `--parallel`. Unit and end-to-end tests therefore do not write session state, archives, FIFOs, or task files into the user's active ahelpa runtime.

### End-to-end tests without a model

`tests/e2e.test.ts` runs the whole helper lifecycle with no model call, login or network. It compiles the CLI into a scratch directory (about 0.2 s) and drives that binary against a real daemon and a real tmux server. `tests/fixtures/fake-kimi.ts` stands in for the Kimi Code TUI through a `kimi` wrapper first on `PATH`: it draws the screens the Kimi driver recognizes, reads the task that `send-keys` types, writes `summary.md`, and prints `[AHELPA:DONE]` or `[AHELPA:NEED_HELP:input]`. Directives in the task text, such as `[fake:spawn]` (start a child process) and `[fake:hold]` (never finish), choose its behavior. Three scenarios run concurrently, in about 10 s:

- `launch` returns valid JSON; `wait` returns when the daemon settles the helper, with the `--check` evidence; `check` agrees with `wait`; `capture` shows the screen.
- `kill` removes the tmux session; `resume` reopens the helper's native session, and a `task` sent to it is answered with the context of the first round.
- A NEED_HELP helper stops, lands in the need-help ledger, and finishes after `send`.
- `kill` mid-turn leaves no tmux session and no process of the pane's tree, including the tool child.

```bash
bun test tests/e2e.test.ts
```

The run is isolated from the user's session: a `tmux` wrapper puts every call on a private socket, and `HOME`, `AHELPA_HOME` and `AHELPA_TMP_DIR` are scratch directories. Only `PATH`, `TMPDIR` and the locale, terminal and time-zone variables are passed on from the host; anything else, such as `BASH_ENV`, `GIT_*`, `TMUX`, `CLAUDE*` or `AHELPA_*`, could be run or read by the helper's shell and is dropped. Everything is removed afterwards. What it cannot cover is how a vendor TUI really draws and behaves; that stays with `bun run closure:gate`.

## Closure Gate

The closure gate runs tests, typechecks, and a build, then tests the compiled `dist/ahelpa` binary with the selected drivers. It exercises Claude's default advisor and explicit worker separately, followed by Codex's default worker. The live Kimi Code (`kimi-code`) scenario bills a metered provider and runs only with `AHELPA_GATE_KIMI=1`. The first three scenarios verify the exact role/model/effort returned by launch and persisted in check, using separate result markers and evidence directories. Codex and Kimi use the stable `tests/fixtures/closure` workspace; Claude Code uses the repository root. Tasks permit only the assigned task file and result directory.

The gate assigns private `AHELPA_HOME` and `AHELPA_TMP_DIR` roots, so its SQLite state, daemon, archives, FIFOs, and task files do not interfere with active ahelpa sessions. Helper CLIs retain their normal OS home and authentication.

```bash
bun run closure:gate
```

For each driver, the gate requires:

- `launch` starts a session and returns valid JSON
- `wait` reports successful completion and `check` confirms that state
- The helper starts its assigned `summary.md` with the exact requested marker line (the result contract may add more below it)
- `kill` reclaims the tmux session and `check` confirms it is no longer active

Timeouts, echoed task text, and account errors fail the gate. Logs are retained for diagnosis, including when the daemon has already reclaimed tmux. Failed checks also attempt to kill only the helper launched by that run. The printed evidence directory contains the summaries and command results. The gate copies its result directories into that evidence directory before removing its own fixture handoff files, and stops only its isolated daemon.

Kimi Code (`kimi-code`, `AHELPA_GATE_KIMI=1`) also complete a second task after `kill` and `resume`. The gate requires a retained native session ID, a resumed helper waiting in `needs_attention`, and a new summary containing the context marker remembered from the first turn.

To verify an installed binary with the same checks, set an absolute executable path:

```bash
AHELPA_GATE_CLI="$HOME/.ahelpa/bin/ahelpa" bun run closure:gate
```

**Prerequisite:** Authenticate the selected helper CLIs locally. If authentication bootstrap fails, repair that CLI’s login state before treating the gate result as meaningful.

Enable the live `deepseek-pi` gate with `AHELPA_GATE_PI=1`; it requires Node.js, Pi ≥ 1.4.0 (TUI tested on 1.5.0), and DeepSeek configured in CC-Switch and synced to Pi. Defaults are `cc-switch-deep-seek/deepseek-flash` / `high`; optional `AHELPA_GATE_PI_MODEL=provider/id` and `AHELPA_GATE_PI_EFFORT=<level>` override these defaults. The gate records the pane's process tree while the TUI is live, waits for the native resume ID that the daemon reads from the exit screen while draining, resumes and checks remembered context on a second turn, then resumes again, runs `sleep 120`, kills the helper mid-turn, and verifies that none of the recorded processes, the tool included, survive. The native session ID must stay the same across resumes. Pi's native sessions remain in its cwd-encoded directory, outside the gate's temporary ahelpa state.

Enable the live `gemini` gate with `AHELPA_GATE_AGY=1`; it requires agy ≥ 1.5.2 (TUI tested on 1.5.3), signed in once in `agy`. It uses the `gemini-4-neon` / `medium` default and checks launch/check settings. The gate records the pane's process tree while the TUI is live, waits for the native resume ID that the daemon reads from the exit screen while draining, resumes and checks remembered context on a second turn, then resumes again, runs `sleep 120`, kills the helper mid-turn, and verifies that none of the recorded processes, the tool included, survive. The conversation ID must stay the same across resumes. agy keeps the gate's conversations in its own history.

Enable the live `mistral` gate with `AHELPA_GATE_VIBE=1`; it requires vibe ≥ 3.2.7 and an existing sign-in, using `mistral-5-flash` / `max`. The gate records the pane's process tree while the TUI is live, waits for the native resume ID that the daemon reads from the exit screen while draining, resumes and checks remembered context on a second turn, then resumes again, runs `sleep 120`, kills the helper mid-turn, and verifies that none of the recorded processes, the tool included, survive. Vibe's session ID must stay the same across resumes. `AHELPA_GATE_DEEPSEEK=1` runs the same Vibe scenario with type `deepseek`, defaulting to `deepseek-v4-1-flash-1017` / `high` and requiring its inclusion in the Mistral subscription. Vibe retains its native session history.

Enable the live `devin` gate with `AHELPA_GATE_DEVIN=1`; it requires Devin CLI (tested on 3000.18.2) with `devin setup` finished once in a terminal, using `swe-2-flash` / `medium`, which the Free plan includes. The scenario is the same as for agy and Vibe, with one difference: Devin runs each tool in a session of its own and leaves it running when tmux closes, so the mid-turn step runs `interrupt` before `kill` (the documented way to kill a busy Devin helper) and then checks that none of the recorded processes survive. Devin's session name (two words, such as `artistic-learning`) must stay the same across resumes. Devin's service sometimes stalls a turn for minutes: on 2026-11-19 the scenario failed 2 of 5 runs, each time on a resumed turn that had already written its summary and still showed `Thinking` at the 500 s limit. Check the logs for that screen before treating a failure as a driver bug, then rerun.

Enable the live `grok` gate with `AHELPA_GATE_GROK=1`; it requires Grok Build (tested on 1.0.116) with `grok login` finished once in a terminal, using `grok-4.7` / `high`, and each run uses the grok.com subscription's weekly pool. The scenario is the same as for agy and Vibe: grok stops its shell tool when tmux closes, so the mid-turn step kills without an `interrupt`. Grok's session UUID must stay the same across resumes.

## Adding a Driver

Read [Helper backends](backends.md) first. It covers whether a candidate should be a driver at all (classification and the admission funnel), how a helper is wired (one way: its own TUI in tmux) and why, the spike checklist, and the registry of candidates already evaluated. Record the outcome in the registry whether or not you build it. The driver is the last step, not the first.

Drivers live in `src/drivers/`. A driver implements `AgentDriver` from `src/drivers/types.ts`, which has 23 members.

**Required (11):**

- Identity and catalog: `name`, `sessionPrefix` (the session-ID prefix), `modelCatalog`.
- Launch: `buildLaunchCommand`.
- Startup and delivery: `prepareForTask` (readiness, trust prompts, update dialogs) and `afterTaskSubmitted` (confirm that the new turn started).
- State: `detectStatus`, `detectOutcome` (a status plus optional NEED_HELP tags and a `reason`), and `detectActivity` (`working`, `booting`, or `idle`). Sentinel matching lives in `sentinels.ts`.
- Control: `switchModel` (throw if runtime switching is unsupported) and `gracefulExit`.

**Optional (12):**

- `turnHooks` and `prepareLaunchFiles`: session-scoped hook or settings files written under the result directory before launch. A driver drives the vendor's own TUI; no bridge program ([why](backends.md#how-a-helper-is-wired)).
- `launchProfiles`: role → model/effort presets.
- `checkReadiness`: what `doctor` reports without running the CLI.
- `interrupt`: `{ key, stopped }`, the tmux key that stops one turn and keeps the session, and the line the TUI prints once it did; both verified on the real TUI. `interrupt` refuses without it.
- `acceptsInput`, `acceptsInputAfterTurn`, `workingAfterTurn`: stricter "would typed text reach the composer" and "is the turn still running" checks than the defaults.
- Native resume, all four or none: `buildResumeCommand`, `extractResumeToken`, `prepareForResume`, and `resumeTokenAvailableAfterSubmit` (whether the native resume id is readable right after the first submit, or only on the exit screen). A helper is its ahelpa ID; without these, `resume` refuses ([why](backends.md#how-a-helper-is-wired)).

Register the driver in `src/drivers/registry.ts`. Several other places enumerate drivers; `grep -rn "\bpi\b" src scripts skill docs` is a quick way to find them. At least: `src/disk-usage.ts` (a session-ID prefix pattern and the names of per-session files), the closure gate scenario and its `AHELPA_GATE_<NAME>` switch in `scripts/closure-gate.sh`, the prerequisites in `skill/SKILL.md`, the setup page `skill/references/<name>.md` and `skill/references/profiles.md`, and the supported-helpers table in the README. Add `tests/<name>-driver.test.ts` with synthetic pane captures.

Codex terminal model stops belong in `detectOutcome`, which can return `needs_attention` with an optional `reason` (`model_capacity`, `usage_limit` or `content_refused`). Only work after the error suppresses this outcome, and the idle composer must follow it. Require the exact phrase immediately after a column-zero `■` (`⚠` is supported only for the Codex 0.154 capacity phrase, and `ⓘ` only for `This content can’t be shown`, so other info cells neither stop a turn nor hide an earlier error); `Tmux.capture` preserves leading whitespace. The monitor confirms a driver attention outcome twice at the same session version and reason, resetting on other outcomes or version changes. Preserve sentinel precedence and unsupported-model errors. Settlement stores the reason in the existing archive; `check`, `status`, and `wait` expose it for the current settled turn. `wait` exits 1 only for `needs_attention` with `model_capacity`, `usage_limit` or `content_refused`; legacy attention reasons and missing reasons keep exit 0. Synthetic pane and reporting regressions live in `tests/codex-capacity.test.ts`.

## What Not to Commit

- Local runtime output (`~/.ahelpa/`)
- Generated build artifacts (`dist/`, `skill/bundle/`)
- Environment files (`.env`, credentials)
- Local databases and logs
- Session artifacts (`.ahelpa/` in project directories)
