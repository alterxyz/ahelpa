# Candidate card: Mirage (restricted shell for a helper)

English only: a dated evidence record for agents, not a user guide. Principles and funnel are in [Helper backends](../backends.md).

- **Evaluated:** 2026-11-27
- **Class:** Not a helper backend and not a peer runtime. It sits **below an existing driver**, as the helper's shell, much as a gateway sits below a driver as its model. The registry has no row for this layer yet; adding one is the owner's call.
- **Verdict:** **Prototype on a branch, not shipped.** `launch claude --role reviewer --shell mirage` works end to end (below). Shipping it changes what [security](../security.md) can promise and adds a third-party daemon to the launch path, so the owner decides.
- **Version seen:** mirage-ai 0.1.0 (`uv tool install mirage-ai`), Claude Code 2.1.330, codex-cli 0.171.0, herdr 0.8.2; macOS, no FUSE driver.
- **Re-evaluate when:** the owner wants a review-only posture that is a boundary rather than a convention; Mirage passes 0.2; or Claude Code gains a setting that sends its file tools through the configured shell.

## What it is

Mirage (strukto-ai/mirage, Apache-2.0) is a virtual terminal for agents: a daemon holds *workspaces*, each a set of mounts (host disk read-only or writable, RAM, cloud stores) and a reimplemented shell with its own commands, including a credential-free `git` built on Dulwich. A *profile* hides paths and allows or denies commands by command tree (`{"*": allow, gh: deny, git: {commit: deny}}`), and every command, file call and result goes to `mirage workspace logs`. `mirage-bash -c LINE` runs one line in the workspace named by `MIRAGE_WORKSPACE`.

## Facts

All runs 2026-11-27 on throwaway repositories with fake secrets. Raw transcripts are outside this repository.

Claude Code, `CLAUDE_CODE_SHELL=$(command -v mirage-bash) MIRAGE_WORKSPACE=<id>`:

- The Bash tool runs in the workspace, in `claude -p` and in the TUI under tmux: writes fail with `Read-only file system`; a hidden file reads as `No such file or directory`, also through `git show HEAD:<path>` and `git cat-file` by hash; `gh` and `git commit` fail with exit 126 `policy denied`. `$HOME` is `/home/<profile>`. A denied command anywhere in a line stops the whole line before any of it runs.
- **The file tools bypass it.** Write created a file on the host, and Read printed the hidden secret. MCP servers, LSP, Monitor and the other built-in tools also act on the host.
- `--tools Bash --strict-mcp-config` leaves only Bash. A background Bash command (`run_in_background`) also runs in the workspace.
- Hooks run on the host, not through the configured shell, so ahelpa's turn hooks keep working (`turns.log` was written). A user plugin's Monitor script does go through the shell and fails with exit 127.
- Claude Code builds its shell snapshot inside the workspace on every start (it sources `~/.bashrc`, which is not mounted); these lines fill the command log.
- Each command costs about 0.55 s of `mirage-bash` start-up.
- The session's `claude-settings.json` holds hooks that run on the host, so a writable copy would be an escape. Hidden by the profile, it can be neither written nor renamed over, while the rest of the result directory stays writable through a nested writable mount.

Codex, `CODEX_EXEC_SERVER_URL=ws://127.0.0.1:<port>` with `mirage codex-exec <id> --listen 127.0.0.1:<port>`:

- Shell commands **and `apply_patch`** go through the workspace (a patch on a read-only mount fails), in `codex exec` and in the TUI. This is stronger than Claude: the file edits are covered too.
- Local stdio MCP servers refuse to start ("requires a local environment"); remote MCP servers were not tried. Codex runs embedded, without its shared background server.
- `codex-exec` needs the `ssh` extra (`asyncssh`), absent from a plain `uv tool install mirage-ai`. The test ran a second daemon with `MIRAGE_HOME` and its own port through `uvx --from 'mirage-ai[ssh]==0.1.0'`, so the shared install was untouched. No `CODEX_HOME` change and no copy of `auth.json` is needed, unlike the documented SSH route and the herdr plugin.
- Codex marks this mode as executor selection; treat it as experimental.

Command log (`mirage workspace logs --jsonl`) as evidence for `wait`:

- Three record types: `command`, `vfs` (each read and write with path and bytes) and `result` (exit code, stdout, stderr).
- A refusal has no field of its own: policy refusals are exit 126 with `policy denied` on stderr, refused writes are exit 1 with `Read-only file system` or `Permission denied`, and a hidden path is indistinguishable from a missing one. Counting "denied attempts" would mean parsing stderr text.
- Claude's snapshot lines need filtering; Codex's failed `apply_patch` writes do not appear at all.
- Not wired into `wait`. `changedFiles` already shows a reviewer changed nothing; the log would add *attempts*, worth it only once Mirage records refusals as data.

Mirage 0.1.0 sharp edges: the README's profile format is out of date (the code wants a command tree); a profile naming a subcommand Mirage lacks (`git push`) fails workspace creation with HTTP 500; `mirage` does not check that the daemon on its port is its own; host programs (`bun`, `python3`) do not exist in the workspace, and a `host` machine that provides them runs them unconfined on macOS (its sandbox is Linux-only), so a Mirage reviewer cannot run the test suite.

## The prototype

Branch `claude/mirage-shell-probe-9bf31a`: `src/mirage-shell.ts`, a few lines in `src/drivers/claude-code.ts`, `src/drivers/types.ts`, `src/commands/launch.ts`, `src/command-contract.ts`, `src/state.ts`, `src/commands/session-ops.ts` and `src/daemon.ts`, and `tests/mirage-shell.test.ts`.

- `launch claude --role reviewer --shell mirage [--hide "<glob>[,<glob>...]"]` writes `.ahelpa/<id>/mirage-workspace.json` (hidden from the helper) and creates workspace `ahelpa-<id>`: the project read-only at its own path, the result directory and scratch writable, the tmp dir read-only for the task file, `/tmp` in RAM, the session's Claude settings, `turns.log` and common secret files (`.env`, `.env.*`, `*.pem`, `*.key`) hidden, `gh`, `curl` and `git commit` denied, Mirage's `git` registered.
- `--hide` takes project-relative globs under the same rules as `--scope` (no absolute paths, `..`, braces, ...), adds them to the default list, and hides everything beneath a plain directory entry. It needs `--shell mirage`.
- Claude starts with `CLAUDE_CODE_SHELL`, `MIRAGE_WORKSPACE` (and `MIRAGE_DAEMON_URL`/`PORT` when the host set them), `--tools Bash --strict-mcp-config`.
- The posture is the session row's `shell` column (`mirage` or null; added the same way as every other column, by `ALTER TABLE ... ADD COLUMN` when missing). `check` reports `shell`, `status` prints a `shell: mirage` line, and `resume` refuses a row with a shell rather than reopen it on the host shell.
- The workspace is deleted when the session ends: a launch that fails, `kill` (once the row is dead), the daemon finding the terminal gone (Running or NeedsAttention settled dead, or a drain finishing), and `clean` for each row it removes. A delete never fails ahelpa's own cleanup: "already gone" is silent, anything else (daemon unreachable, `mirage` not on PATH, a 15 s timeout) is one line in `daemon.log`. The delete uses the deleting process's `MIRAGE_DAEMON_URL`/`PORT`, so a daemon started without them misses a Mirage daemon on a non-default port; `clean` from the host's shell then retries.
- Refused for any other helper or role.
- End to end (Sonnet, effort low): the reviewer found the planted bug, wrote `summary.md`, its append to the source file failed read-only, `wait` reported idle with no changed files, `turns.log` had both events.

Not done: Codex reviewers; resume that rebuilds a workspace for the new session.

## Merging into main: what else changes

Every file below has uncommitted work in the owner's main checkout as of 2026-11-27, so the branch leaves them alone; edit them at merge time.

- `docs/security.md`, "Permission Model": the paragraph that says there is no sandbox gains one exception, `--shell mirage` for Claude reviewers, with its limits (hooks run on the host; Mirage 0.1 on macOS has no FUSE and no host sandbox; the tool whitelist is what closes the file tools). "Practical Mitigations": add it beside `--safe` and `--worktree`.
- `docs/usage.md`, "Launch a Helper": a `--shell mirage` / `--hide` subsection after the `--scope` one (install `mirage-ai`, start its daemon, what is mounted and hidden, no tests in the workspace, about 0.55 s per command). "Resume a Completed Helper": resume refuses it. "Reclaim Sessions": the workspace goes with kill and clean. Same three places in `docs/zh-CN/usage.md`.
- `docs/zh-CN/security.md`: same as `docs/security.md`.
- `README.md` line 151 (permissions paragraph) and `README.zh-CN.md`: one clause naming the restricted shell. The README's "not ... a sandbox" sentence stays true for every other launch.
- `skill/SKILL.md` item 10 (permissions): one sentence on when a host should ask for `--shell mirage` (a reviewer that must not write, on a machine with Mirage). The `launch` usage line in the skill's command list gains the two flags.
- `CONTEXT.md`: a glossary entry for the restricted shell next to **Scope (globs)**.
- `docs/backends.md` and `docs/zh-CN/backends.md`: link this card. Mirage is neither a backend nor a peer runtime; the owner decides whether the registry gets a row for "below a driver".
- `skill/references/profiles.md`: nothing, unless the reviewer profile should default to it.

## herdr

herdr 0.8.2 is a terminal workspace manager for coding agents (panes, `agent prompt`, `agent wait`, `agent read`): it runs other agents, so by the classification check it is a **peer runtime**, reference only. Mirage ships a herdr plugin (`plugins/herdr/`, needs herdr 0.9.0) that opens a pane running Claude with `CLAUDE_CODE_SHELL=mirage-bash`, leaving the file-tool bypass above open, or Codex with a separate `CODEX_HOME` that symlinks the user's `auth.json` and points `environments.toml` at Mirage's SSH server. It is the same injection as this prototype, without the tool restriction.

## What to take from it

1. On Claude Code a restricted shell is only a boundary together with `--tools Bash --strict-mcp-config`; otherwise the file tools walk around it.
2. Anything the helper can write that the host later executes (hook settings) must be outside its writable mounts or hidden.
3. Codex's exec-server split already routes file edits through the executor; a Codex variant would not need the tool restriction.
