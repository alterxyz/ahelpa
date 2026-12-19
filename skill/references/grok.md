# Grok Build

Public name: `grok`. Nickname `grok-build` uses the same profile and prefix.

Grok Build is xAI's terminal coding agent, the `grok` command. It is an opt-in helper: launch it by name (see [profiles](profiles.md#grok)). Install it with `curl -fsSL https://x.ai/cli/install.sh | bash` and run `grok login` once in a terminal to sign in with a grok.com account; ahelpa never types into a sign-in screen. The driver was verified on 1.0.112 and 1.0.116 (2026-12-18). `ahelpa doctor grok` reads the version from the install path (`~/.grok/downloads/grok-<version>-<platform>`) without running `grok`, and reports `unknown` when `~/.grok/auth.json` is missing (`$GROK_HOME/auth.json` when `GROK_HOME` is set).

```bash
ahelpa launch grok --file ./task.md --project /path/to/project
ahelpa launch grok --role reviewer --file ./review.md
ahelpa launch grok --model grok-4.7-build-fast --effort low --file ./small-task.md
```

## Model, effort and usage

`worker` (default) and `reviewer` both launch `grok-4.7` / `high`, which is also grok's own default. `advisor` is unsupported. On 2026-12-18 a grok.com sign-in listed:

| Model | Footer label | Efforts |
| --- | --- | --- |
| `grok-4.7` | Grok 4.7 | `low`, `medium`, `high` (default), `xhigh` |
| `grok-4.7-build-fast` | Grok 4.7 Fast | `low`, `medium`, `high` (default), `xhigh` |
| `grok-4.6` | Grok 4.6 | `low`, `medium`, `high` (default), `xhigh` |
| `grok-4.5` | Grok 4.5 | `low`, `medium`, `high` (default) |

- `grok models` lists what the account offers. Another ID is accepted when grok's own model cache (`~/.grok/models_cache.json`) names it; otherwise `launch` refuses it before starting anything.
- The model and effort go in as this session's defaults through grok's `GROK_CONFIG` overlay, never as `--model` or `--reasoning-effort`: those flags switch the new session, and grok then saves the choice to `~/.grok/config.toml` as your own default (seen on 2026-12-18). An unknown model in the overlay falls back to the default without a word, so the driver checks the footer (`Grok 4.7 (high) · always-approve · …`) and fails the launch if it shows another model or effort.
- Runtime model switching is not supported, for the same reason: grok's `/model` saves the choice. Resume keeps the recorded model and effort.
- **Usage.** The helper runs on your grok.com sign-in. xAI's documentation (read 2026-12-18) says paid plans have one weekly pool for xAI's own models, shared by Grok Build, Grok Bot and the Grok apps; older Grok Build plans had pools of their own. Run `/usage` inside grok, or see the Usage page at grok.com, for the current figures; `grok usage` outside the TUI could not show the plan's usage on 1.0.112. Each turn starts with about 40k tokens of context on this machine (grok loads the user's instructions, skills and MCP servers; see below).

## How it runs

The pane runs `GROK_DISABLE_AUTOUPDATER=1 GROK_SHARED_DAEMON=0 GROK_FOLDER_TRUST=0 [GROK_CONFIG=…] grok --minimal --always-approve` in the project directory.

- **The minimal view.** grok's default full-screen view keeps the latest message pinned at the top, and in a 24-row pane leaves two or three lines for the reply, so `[AHELPA:DONE]` scrolls out of sight. `--minimal` (marked experimental by grok) writes the conversation into the terminal's scrollback, as a person scrolling would read it, and keeps a status line, the composer and the footer at the bottom.
- **Permissions.** `--always-approve` approves every tool call. `--safe` is refused: grok's lower modes ask for approvals, and its `--sandbox` profiles were not tested with a result directory outside the workspace.
- **Trust.** `GROK_FOLDER_TRUST=0` turns folder trust off for this process: the folder's hooks, MCP and LSP servers, instructions and skills load without the trust question, and nothing is saved to `~/.grok/trusted_folders.toml` (`--trust` would save it). A `requirements.toml` that locks folder trust on brings the question back; launch then stops and asks you to trust the folder in grok yourself.
- **One window, its own service.** `GROK_SHARED_DAEMON=0` gives the helper a background service of its own, which ends with the pane, never the leader that your own grok windows may share.
- **Updates.** `GROK_DISABLE_AUTOUPDATER=1` turns off the update check and background download for the helper only. Without it, grok 1.0.112 downloaded 1.0.116 within seconds of a launch. Your own `grok` sessions keep updating as you set them.
- **Your configuration.** ahelpa writes nothing to `~/.grok` or the project. grok still loads your own config, and by default also what it reads from Claude Code and Cursor: `CLAUDE.md`, skills, `~/.claude.json` MCP servers, plugins and hooks, as in interactive use. On 2026-12-18 it started with `Hooks loaded with 17 errors` on this machine, from Claude-side hooks; they do not stop it.

## Turns, interrupt, kill, resume

- The daemon reads the screen: a sentinel written after the latest task echo, with no spinner on the status line, ends the turn. grok prints `Worked for <time>` below a finished turn. There is no turn-end hook, so a turn that ends without a sentinel settles through the idle fallback (about 12 s), and the completion nudge applies. While a turn runs, the spinner's timer changes the screen every second, also during a long shell command.
- `ahelpa interrupt` sends one `C-c`: grok prints `Turn cancelled by user in <time>.`, stops the running command, and keeps the session for `send` or `task`. On an idle composer `C-c` does nothing.
- `ahelpa kill` ends the tmux session; grok stops its shell tool and the MCP servers it started (checked mid-turn with `sleep`, 2026-12-18). No interrupt is needed first.
- If grok shows a question or another dialog, the composer and footer go away and the session ends `needs_attention`. Attach with `tmux attach -t <id>` to answer, or kill and relaunch with the answer in the brief.
- On DONE the daemon sends `/exit`; grok prints `grok --minimal --resume <uuid>`, which becomes the resume ID. `ahelpa resume` relaunches with `--resume <uuid>` and requires the earlier turns on screen; an unknown UUID makes grok exit with `Error: No saved copy of session … was found remotely`, which `resume` reports.

## Checks

```bash
ahelpa doctor grok
AHELPA_GATE_GROK=1 bun run closure:gate
```

The gate launches the default worker, resumes it and checks that it remembers a marker from the first turn, then resumes again, starts `sleep 120`, kills it, and checks that none of the pane's recorded processes survive. Each gate run uses the subscription's weekly pool.
