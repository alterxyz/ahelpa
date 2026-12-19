# Candidate card: Grok Build

English only: a dated evidence record for agents, not a user guide. Principles and funnel are in [Helper backends](../backends.md).

- **Evaluated:** 2026-12-18 (owner's machine, macOS arm64, a personal grok.com account).
- **Class:** Helper backend; host-target status unverified.
- **Verdict:** **Integrated (2026-12-18)** as public name `grok` (nickname `grok-build`), driven through Grok Build's own interactive TUI in tmux, in its minimal view. Defaults: `grok-4.7` / `high`, which is also grok's own default. Not in default dispatch; the owner asked for the helper on 2026-12-18.
- **Stopped at:** n/a. Floor tier plus model/effort and a verified interrupt key: no turn-end hook used, no `--safe`, no runtime model switch.
- **Version seen:** 1.0.112 (spike) and 1.0.116 (gate), installed by `x.ai/cli/install.sh` as `~/.grok/downloads/grok-<version>-macos-aarch64`, linked from `~/.grok/bin/grok` and `~/.local/bin/grok`.
- **Re-evaluate when:** `--minimal` changes or leaves the experimental label (the composer, status line, footer or exit hint); grok offers a turn-end hook that can be enabled per launch; `GROK_DISABLE_AUTOUPDATER`, `GROK_FOLDER_TRUST`, `GROK_SHARED_DAEMON` or the `GROK_CONFIG` overlay change meaning; `--model` stops saving the user's default; xAI changes how a grok.com plan's usage is counted.

## What it is

xAI's terminal coding agent (`grok`, branded Grok Build): a TUI with local tools, subagents, skills, plugins, hooks and MCP servers, plus headless (`-p`), stream-json and ACP (`grok agent stdio`) modes that ahelpa does not use. It reads Claude Code's and Cursor's instructions, skills, MCP servers, plugins and hooks through a compatibility layer, on by default. ahelpa runs the TUI in tmux, types the task line, and reads the outcome from the screen.

## Facts

Measured 2026-12-18 on 1.0.112/macOS in tmux at 80x24 and 120x40 (one hooks check at 140x50), the gate on 1.0.116 at 80x24. Documentation facts come from the local binary's `--help` and the user guide it installs (`~/.grok/README.md`, `~/.grok/docs/user-guide/`), plus xAI's usage page (docs.grok.com).

- **Sign-in.** `grok login` uses a device code by default (`--oauth` forces the browser loopback); the token sits in `~/.grok/auth.json` and the docs say it lasts 7 days. `grok models` printed `You are logged in with grok.com.` and listed `grok-4.7` (default), `grok-4.7-build-fast`, `grok-4.6`, `grok-4.5`.
- **Usage.** xAI's docs (read 2026-12-18): paid plans have one weekly pool for xAI's own models, shared across Grok Build, Grok Bot and the Grok apps; legacy Grok Build plans had two monthly pools; third-party models in Grok Build are billed as additional usage. `grok usage` outside the TUI answered "can't show your plan's usage here yet. Run /usage inside grok". A one-turn `grok -p` ping reported `total_cost_usd` 0.067 with 28.7k input tokens; a TUI turn starts at about 40k tokens (footer `40k / 256k`), because grok loads the user's instructions, skills and MCP servers.
- **Self-update.** The first plain launch of 1.0.112 downloaded 1.0.116 in the background within about 8 s and relinked `~/.grok/bin/grok`; `GROK_AUTO_UPDATE=0` did not stop it. grok's guide lists `--no-auto-update` (session, headless), `GROK_DISABLE_AUTOUPDATER=1` (process) and `[cli] auto_update = false` (persistent). With `GROK_DISABLE_AUTOUPDATER=1`, a 25 s run on 1.0.112 did not update; a control run also did not, because the check had just run, so the variable's effect rests on the guide. A running process keeps its binary: the updater keeps the previous download on disk. After a spike step that ran `grok update --version 1.0.112`, `~/.grok/config.toml` held `auto_update = false`, which was not there before (the downgrade is the likely writer); it was removed afterwards.
- **Folder trust.** A new folder shows `Do you trust the contents of this directory?` (y/n). The guide: `--trust` and `/hooks-trust` save the grant in `~/.grok/trusted_folders.toml`; `GROK_FOLDER_TRUST=0` turns folder trust off for the process, which ungates the folder's hooks, MCP, LSP, instructions and skills together; a `requirements.toml` that sets `[folder_trust] enabled = true` outranks the variable. With the variable, no question appeared and no `trusted_folders.toml` was written.
- **Model and effort.** `-m <id> --reasoning-effort <e>` printed `Switched to Grok 4.7 Fast (low effort)` and **wrote `[models] default` and `default_reasoning_effort` to `~/.grok/config.toml`**, so the next plain `grok` started on that model (the spike's write was reverted from a backup). The guide says a switch at a window's start or in `/model` saves those keys. The `GROK_CONFIG` overlay (`{"models":{"default":…,"default_reasoning_effort":…}}`, allowlisted `models` table) set both with the config file unchanged, before and after a turn. An unknown model in the overlay fell back to `Grok 4.7 (high)` without a word; an unknown model with `-m` printed `Couldn't switch model: Invalid params: "unknown model id"`; an invalid effort in the overlay made grok exit 1 (`invalid reasoning effort … expected one of: none, minimal, low, medium, high, xhigh, max`). `~/.grok/models_cache.json` gives each model's label and efforts: `grok-4.5` lacks `xhigh`.
- **Background service.** By default each TUI window runs a background service of its own; `features.shared_daemon` (also `GROK_SHARED_DAEMON`, and possibly a remote rollout where nothing is set) makes windows share a leader. With `GROK_SHARED_DAEMON=0`, `grok leader list` printed `No background service processes found.` during a session.
- **Screen, default view.** Full-screen: the latest user message pinned at the top, a telemetry chooser (`Help improve Grok [Opt out] [Opt in]`, five lines) above the composer box. At 80x24 the reply and `[AHELPA:DONE]` were out of sight (`▲` above `Worked for 33s`), and tmux history held nothing. `--no-alt-screen` drew the same layout.
- **Screen, `--minimal`.** Inline (help: "Experimental: scrollback-native rendering"): the conversation goes into tmux history; no telemetry chooser. From the bottom: the footer `Grok 4.7 (high) · always-approve · 41k / 256k (16%) · ctrl+o transcript`, the composer `❯` at column 0, the status line (`minimal · /help` when idle, a braille spinner line such as `⠦ Wait 25 seconds as the task requires… 1.4s  6.0s ⇣41.0k` while working). A submitted message is `❯ text` at column 0 with wrapped lines indented by two spaces. Thinking lines start with `┃ `, tool lines with `◆ ` or `$ `. A finished turn ends with `Worked for <time>`.
- **Quiet stretches.** During a 25 s `sleep` the spinner's timers changed the screen on every 2 s sample; no unchanged stretch while working.
- **Sentinel.** `[AHELPA:DONE]` printed at column 0 in minimal view, alone on its line, in every finished turn (about ten, including the gate's). The echo names it inside a sentence; thinking lines mention it after `┃ `.
- **Interrupt.** One `C-c` during a turn printed `  Cancelled` and `Turn cancelled by user in 12s.`, killed the running `sleep 120`, and kept the session. On an idle composer `C-c` did nothing visible.
- **Kill.** The TUI's children were the MCP servers from `~/.claude.json` (each `npm exec` in a process group of its own) and, mid-turn, `/bin/zsh -c …` running `sleep`. `tmux kill-session` mid-turn ended all of them.
- **Exit and resume.** Typing `/exit` opens the slash menu (`❯ /exit Quit the application`, ` ↑/↓ navigate · enter confirm · esc cancel`); Enter quits and prints `Resume this session with:` and `  grok --minimal --resume <uuid>`. `--resume <uuid>` replays the earlier turns, old sentinels included, and the context carried over. An unknown UUID printed `Error: No saved copy of session … was found remotely. …` (wrapped mid-word at column 80) and exited 1. `-s/--session-id <uuid>` can name a new session in advance; not used.
- **Hooks.** grok has `UserPromptSubmit`, `Stop`, `StopFailure` and `StopCancelled` events. They load from `~/.grok/hooks`, the config files, Claude/Cursor settings, plugins and agent frontmatter; the `GROK_CONFIG` overlay cannot add hooks (allowlist), `/hooks-add` registers a path, and `--plugin-dir` is for `grok agent` only. On this machine every launch printed `Hooks loaded with 17 errors`; `/hooks-list` showed 11 hooks from `~/.claude/settings.json` and a Claude plugin.

## Grid

| | `grok` |
| --- | --- |
| Shape | TUI (`--minimal`), no hook |
| Resume token | After exit only: `grok --minimal --resume <uuid>` on the exit screen (captured while draining); an unknown UUID exits with an error, which resume reports |
| Turn-end signal | None; sentinel after the latest task echo with no spinner on the status line, else inactivity |
| `--safe` means | Refused |
| Trust persisted | No: `GROK_FOLDER_TRUST=0` for this process only |
| Self-update | `GROK_DISABLE_AUTOUPDATER=1` for the helper process |
| Model / effort | `GROK_CONFIG` overlay sets the session's defaults (never `--model`, which saves the user's default); default `grok-4.7` / `high`; checked against the footer at startup; no runtime switch |
| Last verified upstream | 1.0.116 (2026-12-18) |

## Unverified

- A per-launch turn-end hook. An agent definition (`--agent <file>`) with frontmatter `Stop` hooks might work, but it replaces the default agent; not tried.
- `GROK_DISABLE_AUTOUPDATER=1` against a pending update (the control run had nothing to download; see Self-update).
- What a turn shows when the weekly pool is used up, the sign-in expires mid-session, or the API fails mid-turn.
- The question tool's dialog, and permission prompts that `--always-approve` may still leave (none appeared).
- A lower-permission posture: `--sandbox workspace` or `strict` with `--always-approve`, including a result directory outside the workspace.
- Narrower panes than 80 columns, where the footer may wrap.
- Linux.

## Why this verdict

It passes every hard gate: its own TUI runs in tmux and takes keystrokes, several turns run in one session, trust, updates and the model are set per process without editing the user's files, the task file and result directory are reachable, the sentinel survives rendering in the minimal view, and the updater can be switched off for the process. The default full-screen view fails the sentinel check at 80x24, so the driver uses `--minimal`, which grok labels experimental; that is the main drift risk. No turn-end hook could be registered per launch without touching the user's configuration, so it sits at the floor tier plus model/effort, like Devin.

## History

- 2026-12-18: the owner asked for Grok support. Grok Build 1.0.106 was already installed (2026-10-29) and was updated to 1.0.112; the owner signed in with `grok login`. Spiked on 1.0.112; during the spike the background updater moved it to 1.0.116, and the spike left two changes in `~/.grok/config.toml`: `auto_update = false` (after the test downgrade) and a `[models]` default (from a `-m` launch). Both were reverted, with a backup of the file kept first.
- 2026-12-18: integrated. `run_gate grok` on a source build against 1.0.116 passed: first task, resume with the remembered marker, then `sleep 120` killed mid-turn with none of the recorded processes left. A live helper on `grok-4.7-build-fast` / `low` showed `Grok 4.7 Fast (low)`, stopped on `ahelpa interrupt` (its `sleep 90` ended), finished a `send` follow-up, and was reclaimed by `kill`; `~/.grok/config.toml` was unchanged and no `trusted_folders.toml` was written.
- 2026-12-18 to 12-19: an independent review of the driver found a false DONE (a follow-up that starts with a path, such as `/Users/…`, was taken for a slash command, so the previous turn's signal settled it), a draft in a frame that was no longer live read as a submitted turn, and seven robustness gaps (status line taken only from the line right above the composer, an `Error:` line in a replayed transcript read as a start error, a quoted trust question, a quoted `--resume` command read as the exit hint, a footer longer than the pane, Linux and prerelease file names in doctor, a model with no effort in the footer, a resume replay still drawing). All fixed, each with a test that fails without the fix. `run_gate grok` on 1.0.116 passed again in 79 s.
