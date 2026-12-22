# ahelpa

[English](README.md) | [简体中文](README.zh-CN.md)

**Agent Help Agent** — a local runtime that lets one coding agent launch and manage another.

## Why

Coding agents work best with focused context. When a task needs a second perspective, parallel execution, or a clean slate, the natural move is to spin up another agent. But managing tmux sessions, passing tasks through files, and waiting for completion is fiddly glue work that every agent reinvents.

ahelpa wraps that glue into a small CLI. One agent launches a helper, hands it a task file, and blocks until the helper prints a completion sentinel. Results come back as files, not terminal scraping. Sessions are tracked in SQLite with owner tokens, so only the launcher can mutate its own helpers.

For substantive cross-agent work, prefer ahelpa over a one-shot CLI call. The tmux session outlives the caller, file handoff leaves an inspectable result, FIFO waiting encourages patience without polling, and native session IDs support follow-up or recovery. One-shot execution is still useful for a genuinely short, stateless probe where persistence and handoff add no value.

## Scope

ahelpa is the CLI one host agent uses to hand work to another agent: persistent (tmux), local (no server), and file-based (task in, `summary.md` out). It is not an orchestrator, a model gateway, a sandbox, or a chat workspace. What it integrates, how a new agent is judged, and the candidates already evaluated are in [Helper backends](docs/backends.md).

## Installation

Requirements: macOS or Linux (x64 / arm64), tmux, and Node.js >=22.20.0 with working `npx` for skill installation. The compiled runtime itself does not require Node.js.

```bash
curl -fsSL https://raw.githubusercontent.com/alterxyz/ahelpa/main/scripts/install.sh | bash
```

The installer checks Node.js and `npx`, verifies the release archive and binary version, atomically installs it to `~/.ahelpa/bin/ahelpa`, and backs up an existing binary. It installs matching global hard-copy skills for Codex, Claude, and Kimi. See [deployment details](docs/development.md#deployment) for installation targets and locations.

Older releases without a checksum manifest require a trusted `AHELPA_SHA256`; custom download sources also need that digest or `AHELPA_CHECKSUM_URL`. See [installation details](docs/development.md#deployment).

If the runtime is already installed and you only need to refresh the skill:

```bash
ahelpa install-skill
```

That command uses the public `alterxyz/ahelpa` source and installs global hard copies for Codex, Claude, and Kimi.

### Install from source

If a prebuilt runtime is not yet published for your platform (or you are developing), build and install locally — Bun compiles a native binary for the host OS/arch:

```bash
git clone https://github.com/alterxyz/ahelpa
cd ahelpa
bash scripts/deploy-local.sh   # builds dist/ahelpa, installs to ~/.ahelpa/bin, hard-copies skills
```

## Quick Start

```bash
# Launch a helper
result=$(ahelpa launch claude --task "Review the parser module")
session_id=$(echo "$result" | jq -r .sessionId)
token=$(echo "$result" | jq -r .ownerToken)

# Wait for it to finish
ahelpa wait "$session_id"

# Read the results
cat ".ahelpa/$session_id/summary.md"
ls ".ahelpa/$session_id/artifacts/"
```

Helpers run in their own tmux sessions with fresh context. They receive a task file, write results under `.ahelpa/<session-id>/`, and signal completion by printing `[AHELPA:DONE]` or `[AHELPA:NEED_HELP]`.

For longer tasks, use `ahelpa launch codex --file ./task.md`. Choose exactly one of `--task` and `--file`; file contents are copied into the session's handoff before task delivery, preserving multiline text without shell quoting.

## Core Primitives

| Primitive | Role |
| --- | --- |
| **tmux sessions** | Persistent helper terminals that outlive the launching process |
| **File handoff** | Tasks and results are exchanged through files, not terminal output |
| **Sentinel protocol** | Helpers print `[AHELPA:DONE]` or `[AHELPA:NEED_HELP]` to declare their state |
| **FIFO wakeup** | Bounded waits with pipe notifications and periodic state checks |
| **Owner token** | Mutating commands require the token returned by `launch` |
| **Driver adapters** | Agent-specific startup and prompt behavior lives behind pluggable drivers |
| **On-demand daemon** | Watches running sessions and settles them; starts automatically on `launch` |

## Supported Helpers

| Name | Purpose |
| --- | --- |
| `claude` | Analysis, plans, review, and execution against a clear objective. |
| `codex` | Implement, debug, and verify code changes. |
| `gemini` | Prose for people, divergent ideas, and strategy drafts. |
| `kimi-code` | Persistent file-based tasks with Kimi Code CLI's configured model. |
| `mistral` | Bounded Mistral tasks with independent acceptance checks. |
| `deepseek` | DeepSeek tasks through the subscription first. |
| `deepseek-pi` | DeepSeek's backup when an API route is needed. |
| `glm` | GLM tasks through the OpenCode Go plan. |
| `kimi` | Kimi K3.1 Pro tasks through the OpenCode Go plan. |
| `minimax` | MiniMax M4 tasks through Tokener. |
| `devin` | Low-priority option: small, well-specified tasks with SWE-2 Flash through a Devin account. |
| `grok` | Grok tasks with Grok Build through a grok.com sign-in. |

See the [name directory](skill/references/names.md), or run `ahelpa models`, for nicknames, actual backends, model defaults, login prerequisites, and fallback policies. The host chooses any fallback; the runtime never switches automatically.

Choose roles by task: `claude` defaults to `advisor`, with `worker` for execution and `reviewer` for read-only review. Other names support worker and reviewer except `kimi-code`. Explicit `--model` and `--effort` override their defaults; `resume` keeps recorded settings.

## Commands

| Command | Purpose |
| --- | --- |
| `launch <type> (--task "..." \| --file <path>) [--role <role>] [--check "<cmd>"] [--scope "<globs>"] [--after <id>] [--unblind] [--job <id>] [--worktree] [--parent <id>] [--safe] [--model <model>] [--effort <level>]` | Start a helper (`claude`, `codex`, `kimi-code`, `deepseek-pi`, `gemini`, `mistral`, `deepseek`, `glm`, `kimi`, `minimax`, `devin`, or `grok`); `--after` chains hands, and explicit `--role reviewer` adds blind review and target evidence; `--scope` reports changes outside the given globs in `wait` evidence |
| `wait (<id...> \| --job <id>) [--all] [--timeout <s>]` | Block until helpers settle or timeout |
| `check [--parent <id>] [--job <id>]` | Non-blocking status poll with inline refresh and caller relationship |
| `models [agent]` | List launch-time model options |
| `doctor [agent] [--project <path>]` | Check local readiness as JSON without a model call or runtime writes |
| `du [--json] [--exclude <category,...>] [--scan <dir>]` | Measure disk usage from filesystem metadata; show categories and largest paths |
| `send <id> "msg" --token <tok>` | Send a message to a running helper |
| `mail (<to-id> \| --peers) (--file <path> \| --text "...")` | Deliver bounded peer mail within the calling helper's job |
| `inbox [--read <seq>]` | List the calling helper's messages with read state, or read and mark one |
| `capture <id> --token <tok>` | Snapshot terminal output (debugging only) |
| `task <id> --file <path> --token <tok>` | Deliver a task file for long instructions |
| `model <id> --to <model> --token <tok> [--effort <level>] [--persist]` | Switch a running helper's model |
| `interrupt <id> --token <tok>` | Stop the helper's current turn and keep the session; continue with `send` or `task` |
| `kill <id> --token <tok> [--tree]` | Terminate a helper at once; `--tree` also stops descendants and reports `killed` / `missed` |
| `logs <id> --token <tok>` | Read live or archived session output |
| `resume <id> --token <tok> [--safe]` | Resume a completed helper; an existing safe posture is inherited |
| `status` | Show all sessions, caller relationship, and daemon state |
| `clean` | Remove settled records whose terminals have exited, and orphan runtime files; also moves expired result directories of their projects to the Trash |
| `daemon start\|stop` | Manage the background session monitor |
| `install-skill [--source <repo-or-path>]` | Hard-copy the global skill for Codex, Claude Code, and Kimi Code CLI targets |
| `version` | Print the installed runtime version |

`kimi-code` (Kimi Code CLI; until 2026-11-22 this was the name `kimi`, which now runs Kimi K3.1 Pro on Pi) supports the normal persistent workflow, including `launch`, `wait`, `send`/`task`, `capture`, `kill`, and `resume`. ahelpa sets `KIMI_CODE_NO_AUTO_UPDATE=1` so a CLI self-update cannot interrupt the persistent tmux session. By default, do not pass `--model`; Kimi uses the default from its `config.toml`. If you do pass `--model`, it must exactly match an alias already configured there. Kimi creates its `session_*` ID after the first task message; ahelpa captures it and later reconnects with `kimi --session`. Kimi does not support `--effort` or runtime switching through `ahelpa model`. After `[AHELPA:DONE]`, `resume` is rejected while the old helper is draining; wait until `check` reports `idle` and its terminal is gone, or `kill` it explicitly, then resume. Completed and legacy dead records with a resume token remain resumable until `clean`; its launch-time `--safe` posture is inherited across resume, and `resume --safe` can safely upgrade an older default-posture record. The conversation persists through Kimi's native session ID in a new tmux session, not by keeping the original tmux session alive forever.

## Runtime Layout

Completed sessions keep their status, logs, and resume metadata after the helper terminal is reclaimed. Use `clean` when you no longer need those session records. With `wait --all`, a timeout reports `still_running` only for unfinished helpers and preserves the results of helpers that already settled.

| Path | Purpose |
| --- | --- |
| `~/.ahelpa/bin/ahelpa` | Installed binary |
| `~/.ahelpa/state.db` | SQLite session state |
| `~/.ahelpa/daemon.pid` | Daemon PID file |
| `~/.ahelpa/archive/<id>/` | Final session snapshots, with copies of `ask.md`, `task.md` and `summary.md` that outlive the result directory |
| `/tmp/ahelpa/<id>.pipe` | FIFO wakeup pipes |
| `/tmp/ahelpa/ahelpa-task-<id>.md` | Task files |
| `/tmp/ahelpa/scratch/<id>/` | Helper scratch (`$AHELPA_SCRATCH`, its `TMPDIR`): working copies, caches, test temp; removed when the helper is done, never evidence |
| `<project>/.ahelpa/<id>/summary.md` | Helper-written summary |
| `<project>/.ahelpa/<id>/artifacts/` | Helper-written supporting files |
| `<recipient-project>/.ahelpa/<id>/inbox/` | Peer message files |
| `<sender-project>/.ahelpa/jobs/<job>/mail.jsonl` | Peer delivery ledger |

A result directory is working space. When its session settles, `ask.md`, `task.md` and `summary.md` are copied into the archive. A day after the session ended, the daemon (in the background, once another helper in the project settles) or `clean` moves the whole `<project>/.ahelpa/<id>/` to the system Trash, provided no active session uses or reads it and the copies match; `--after`, `resume` and `wait` then read the archived copies. Keep anything a project document needs inside the project itself, or put a file named `KEEP` in the result directory. A project whose git tracks anything under `.ahelpa/` is never reclaimed.

For a helper in a linked git worktree (`--worktree`, or `--project` on one), `<project>` is the main checkout, so `git worktree remove` cannot delete these files; a link at the worktree's own `.ahelpa/<id>` works while the worktree lives.

For isolated tests or automation, set `AHELPA_HOME` to override the state/archive directory and `AHELPA_TMP_DIR` to override FIFO/task-file storage. These overrides are passed into helper tmux sessions so nested ahelpa calls stay isolated; they do not change the helper CLI's OS home or credential directories.

## Security Posture

Helpers run with the same local user permissions as the host process by default. Use `--project` to constrain working directories, `--safe` where supported to omit or bound default danger flags, git worktrees for risky tasks, and keep secrets out of task prompts and result artifacts. `gemini`, `mistral`, `deepseek`, `deepseek-pi`, `glm`, `kimi`, `minimax`, `devin`, and `grok` reject `--safe` and require full local permissions. On Kimi Code's (`kimi-code`) first launch in a directory, ahelpa automatically selects **Trust and continue**; that trust persists in Kimi and allows the directory's project MCP servers. This happens with or without `--safe`. For Kimi, `--safe` only omits `--yolo` and restores native approvals; it is not a sandbox. On Codex 0.163+, ahelpa also accepts the one-time "Folder access" prompt for the git repository root, with or without `--safe`, and Codex keeps that trust. See [docs/security.md](docs/security.md) for details.

## Development

Requirements: macOS or Linux, Bun 1.4.2 (the pinned release toolchain), tmux.

```bash
bun test                       # Unit tests
bun run build                  # Compile binary to dist/
bun run package:skill          # Build skill package with runtime bundle
bash scripts/deploy-local.sh   # Install runtime + global hard-copy skills
bun run closure:gate           # End-to-end gate; see development docs
```

The repository does not track compiled bundles — they are generated artifacts ignored by git.

For architecture, usage workflows, contributor guide, and security notes:

- [Architecture](docs/architecture.md) / [架构](docs/zh-CN/architecture.md)
- [Usage](docs/usage.md) / [使用指南](docs/zh-CN/usage.md)
- [Development](docs/development.md) / [开发指南](docs/zh-CN/development.md)
- [Security](docs/security.md) / [安全说明](docs/zh-CN/security.md)
- [Helper backends](docs/backends.md) / [Helper 后端](docs/zh-CN/backends.md)
- [Performance](docs/performance.md) / [性能](docs/zh-CN/performance.md)

## Credits

Developed with heavy dogfooding — the coding agents ahelpa launches also help build it. Claude **Fable 5** reviewed, hardened, and optimized this codebase. Fable did that.
