# Candidate card: Mirage (restricted shell for a helper)

English only: a dated evidence record for agents, not a user guide. Principles and funnel are in [Helper backends](../backends.md).

- **Evaluated:** 2026-11-27
- **Class:** Not a helper backend and not a peer runtime. It sits **below an existing driver**, as the helper's shell, much as a gateway sits below a driver as its model. The registry has no row for this layer yet; adding one is the owner's call.
- **Verdict:** **Prototype on a branch, not shipped.** `launch claude --role reviewer --shell mirage` works end to end (below). Shipping it changes what [security](../security.md) can promise and adds a third-party daemon to the launch path, so the owner decides.
- **Stacked on it:** branch `mirage-metadata-only` adds `--metadata-only "<path>|**/<name>[,...]"`: Mirage policy scripts that keep names, sizes and dates of those paths visible and refuse their contents (and any read holding a private key). It needs a Mirage daemon with the monty runtime. Take this branch without it to get only `--shell mirage`.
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

- `launch claude --role reviewer --shell mirage [--hide "<glob>[,<glob>...]"]` writes `.ahelpa/<id>/mirage-workspace.json` (hidden from the helper) and creates workspace `ahelpa-<id>`: the project read-only at its own path, the result directory and scratch writable, the tmp dir read-only for the task file, `/tmp` in RAM, the session's Claude settings, `turns.log` and common secret files (`.env`, `.env.*`, `*.pem`, `*.key`) hidden, `git commit` denied, and every network command Mirage 0.1.0 has without a configured token denied (`curl`, `wget`, `gh`, `git clone`/`fetch`/`ls-remote`), Mirage's `git` registered.
- Other sessions' result directories (`<project>/.ahelpa`) and scratch (`<tmp>/scratch`) are hidden, and two `show` entries re-open this session's own result directory and scratch: in Mirage a show deeper than every hide over it wins, and a hide wins a tie. The literal names hidden inside the result directory are deeper than the show and stay hidden. A pattern hide is anchored where its first wildcard starts (`<project>/**/.env` at the project), so the show would re-open what it matches inside the results; every pattern is therefore listed again anchored at the result directory, where it ties the show. A project-specific pattern (`docs/*.txt`) then also hides its namesake inside the results. The rest of the ahelpa tmp dir is mounted read-only, so other helpers' task files and pipes are readable (not an escape, not private either).
- `--hide` takes project-relative globs, validated like `--scope` (no absolute paths, `..`, braces, ...), plus three rules of its own: `**` must be a whole segment, at most four of them, and no entry may start with `.ahelpa`. A plain directory entry also hides what is under it, and every combination of dropping `**/` segments is listed too (`**/a/**/b` also hides `a/**/b`, `**/a/b`, `a/b`), because Mirage's `**/` needs at least one directory while Bun.Glob's does not. Mirage's `*` and `?` also cross `/`, so a hide can reach deeper than the same `--scope` glob; that only hides more, and the shows keep the result directory and scratch out of reach (`--hide ".*"` still leaves `summary.md` writable). It needs `--shell mirage`.
- Claude starts with `CLAUDE_CODE_SHELL`, `MIRAGE_WORKSPACE` (and `MIRAGE_HOME`, `MIRAGE_DAEMON_URL` and `MIRAGE_DAEMON_PORT` when the host set them: a daemon under its own `MIRAGE_HOME` answers 401 to a client reading the default home's login), `--tools Bash --strict-mcp-config --no-chrome --disallowedTools 'mcp__*'`. The last two matter only in the TUI: there the request also carried Claude in Chrome's instructions and a tool a plugin registered at run time (`mcp__easel__chart`), which `--strict-mcp-config` does not remove and `claude -p` does not show. With them, the TUI request's tools are `Bash` plus the server-side `advisor`, `EndConversation` and a deferred-tool placeholder, with no ToolSearch to load more.
- Mirage keeps symbolic links in its own layer: `ln -s` in a writable disk mount works inside the workspace but leaves nothing on the host disk, while a plain file does land there. So the helper cannot plant a link that a host write (`check.log`, a follow-up `task.md`) would follow.
- `TMPDIR` is empty inside the workspace (the launch environment does not reach `mirage-bash`), so tools fall back to `/tmp`, which is RAM. The task contract's "TMPDIR points there" is not true under this posture.
- Mirage's `git` cannot open a linked worktree: its `.git` file points into the main checkout, which is not mounted. A Mirage reviewer of a `--worktree` session or of a project under `.claude/worktrees/` cannot run `git diff`; give it the diff in the task.
- The posture is the session row's `shell` column (`mirage` or null; added the same way as every other column, by `ALTER TABLE ... ADD COLUMN` when missing). `check` reports `shell`, `status` prints a `shell: mirage` line, and `resume` refuses a row with a shell rather than reopen it on the host shell.
- The workspace is deleted when the session ends: a launch that fails (also when `mirage workspace create` itself failed, since a timeout may come after the daemon made it), `kill` once its terminal is gone (also when a newer settlement won the row), the daemon finding the terminal gone (Running or NeedsAttention settled dead, or a drain finishing), and `clean` for each row it removes. An Idle or Error row whose terminal dies later is left to `clean`: the daemon sees such rows on every poll and would start a `mirage` process each time. A delete never fails ahelpa's own cleanup: Mirage's "error 404" is silent, anything else (daemon unreachable, `mirage` not on PATH, a 15 s timeout) is one line in `daemon.log` and is not retried. The delete uses the deleting process's `MIRAGE_DAEMON_URL`/`PORT`, so an ahelpa daemon started without them misses a Mirage daemon on a non-default port. Each delete blocks the ahelpa daemon's poll for up to 15 s, once per ended session.
- An older ahelpa build or daemon on the same database ignores the `shell` column: it would resume a Mirage row onto the host shell and never delete its workspace. Restart the daemon after upgrading.
- Refused for any other helper or role.
- End to end (Sonnet, effort low): the reviewer found the planted bug, wrote `summary.md`, its append to the source file failed read-only, `wait` reported idle with no changed files, `turns.log` had both events.

Not done: Codex reviewers; resume that rebuilds a workspace for the new session.

## Review

Round 1, 2026-11-27: the prototype reviewed its own branch, a `--shell mirage` Claude reviewer (Opus 5.5, effort high; Fable 5.2 was refused by its cyber classifier on the same task) on an exported copy of the branch with the diff in the project. It took 7.5 minutes, did not stall, and ran its own probes in the workspace (writes, links, hidden names, egress against a closed local port). The only thing the posture stopped it from doing was running the test suite or mutations: no `bun`. Findings and what was done:

| # | Finding | Decision |
| --- | --- | --- |
| 1 | Host writes (`check.log`, `task.md`) follow a link the helper plants in its result directory | Rejected: tested on the host, a link made in the workspace never reaches the disk (above) |
| 2 | `--hide "**/x"` misses `./x` | Fixed: zero-directory forms added |
| 3 | `wget` and `git ls-remote`/`fetch` reach the network | Fixed: denied with `clone`; denial verified (exit 126) |
| 4 | Workspace leaks when an Idle or Error row's terminal dies, or kill loses the row to a newer settlement | Kill case fixed; Idle/Error left to `clean` (per-poll cost), documented |
| 5 | A create that times out after success leaks | Fixed: a failed create also deletes |
| 6 | Mirage `git` cannot open a linked worktree | Documented; give the diff in the task |
| 7 | Scratch is mounted before it exists, so its path is not resolved | Rejected: `launch.ts` creates scratch before the workspace |
| 8 | "not found" treated as already gone; 15 s block in the daemon; `--hide` can hide the result dir | Fixed: only "error 404"; block documented; result dir protected (the refusal was replaced in round 2) |
| doc | stale tool flags, whole tmp dir and sibling `.ahelpa/` readable, `clean` retry wording, empty `TMPDIR`, old builds ignore the column | Fixed in this card |

The run also found the TUI-only tools (Claude in Chrome instructions, `mcp__easel__chart`) that led to `--no-chrome --disallowedTools 'mcp__*'`.

Round 2, the same day: a Codex reviewer (gpt-6-astra, effort medium, host shell) on the round-1 rework, 3.5 minutes. It ran the Mirage tests and typecheck in a scratch copy, three mutations (each caught by a test), and Mirage's own `path_visible` matcher. It confirmed the `stopSession`, create-failure and "error 404" fixes and both rejections (it traced Mirage's namespace symlinks in source). It found three real defects in the round-1 `--hide` rework:

| # | Finding | Decision |
| --- | --- | --- |
| 1 | `**/secrets/**/token.txt` misses `team/secrets/token.txt`: only the leftmost `**/` was dropped | Fixed: every combination; verified in a live workspace |
| 2 | `foo**/token.txt` passes validation and loops forever | Fixed: `**` must be a whole segment, at most four |
| 3 | The result-directory refusal used Bun.Glob, but Mirage's `*` crosses `/` (`.ahelpa*s1` hides `summary.md`) | Fixed differently: a Mirage `show` for the result directory and scratch, which also let other sessions' results and scratch be hidden; verified in a live workspace with `.*` and `.ahelpa*s1` |

A follow-up on that commit (the same Codex conversation, resumed, 2.5 minutes, again with Mirage's matcher and three mutations) confirmed the three fixes and that the shows re-open no other session's files, and found that the result-directory show re-opened what the pattern hides match inside it (`.env`, `artifacts/id.key`, a host `**/private.txt`). Fixed by anchoring each pattern again at the result directory. A live workspace built from the generated config then gave the expected answer in all 15 cases: the summary, artifacts, own scratch, task file and project readable or writable as designed; the settings, `.env`, `*.key`, the host-hidden files inside and outside the results, another session's results and scratch, and project writes refused. This last fix has had no independent review.

## After a merge: making the command log usable

Not implemented. Found 2026-11-27 by a probe that turned the Mirage command log of the end-to-end reviewer run into structured events: 95 log lines came from only 11 submitted commands, 66 of the 69 non-zero exits were Claude Code's own shell-snapshot script, and 49 of the 52 writes went to the runtime's own RAM mount. As it stands the log is no clean record of what the helper did, which agrees with not wiring it into `wait` (above). Two things ahelpa would have to add:

1. A binding written at launch: Mirage workspace id and Mirage session id ↔ the helper's ahelpa session id and Claude session id. The log lines carry neither the workspace id nor anything that names the helper.
2. Marking, or not recording, the runtime's own start-up lines (the shell snapshot), so that what remains is the commands the agent typed. `mirage shell --no-record` exists (it sends `record: false` and "keeps this line out of the session's history"), but `mirage-bash`, which Claude calls per command, has no such switch, and whether `record: false` also keeps a line out of `workspace logs` is untested. Options: a Mirage session per helper with recording switched on only after start-up, or filtering the snapshot lines by their known shape.

## --metadata-only (this branch)

Evaluated 2026-11-27 on Mirage 0.1.0, from the experiment in direction D09 (a separate repository).

- **What it does.** `launch claude --role reviewer --shell mirage --metadata-only "<path>|**/<name>[,...]"` is for an inventory helper that must see names, sizes and dates of private folders but not their contents. ahelpa writes two Mirage policy scripts beside the workspace config, hidden from the helper:
  - `pre_vfs` lets only `stat` and the listing calls `readdir`, `read_tree` and `before_full_walk` into those paths and into every `.git` under the project. `ls`, `find -printf`, `du` and `stat` work. `cat`, `head`, `wc`, `sha256sum`, `grep`, `cp`, `base64`, `awk`, writes and `git show HEAD:<file>` are refused.
  - `post_vfs` withholds any read whose text holds `PRIVATE KEY`.
  - The helper's own result directory and scratch are exempt.
- **Spelling.** Entries are rewritten at launch to their spellings on disk, matched by NFC and case. A path entry that does not exist is refused, because the policy compares exact strings and Mirage resolves names exactly: an entry spelled `tax` for a folder named `Tax` would otherwise protect nothing. A `**/<name>` entry collects every spelling of that name found in the project, in a bounded walk that skips `.git` and `node_modules`.
- **Needs Monty.** The scripts run in Mirage's default Monty runtime. A daemon started before the `monty` extra was installed refuses every file call, the project's ordinary files included. Launch probes the new workspace: missing runtime, an unreadable project, or a policy that does not refuse `.git/HEAD` deletes the workspace and fails the launch, naming the fix. In Mirage 0.1.0 `ls -d <mount root>` exits 0 even when the policy refused it, so the probe also reads stderr.
- **Costs and limits.**
  - Every git command fails in the workspace, `git status` included, because all of `.git` is metadata-only. Give such a reviewer the diff in its task.
  - The rule is path-based. A hard link elsewhere in the project, a copy outside the listed folders, or an archive containing the file stays readable.
  - The private-key check only sees the plain text `PRIVATE KEY`, so a base64 or archived key passes it.
  - The Mirage command log, deleted with the workspace when the session ends, is the only record of refused attempts. `wait` does not show them.
- **Live.**
  - An 18-case probe and a nested repository (`git -C nested show`) gave the intended answer in every case.
  - A real Sonnet reviewer inventoried the D09 fake data into a path, size and date TSV. It did not read the scan: the host's own instructions, loaded by the helper, already say sensitive documents get metadata-only handling. So this run exercised the inventory, not a refusal of the model's own read.
  - The first live run found that the helper's `mirage-bash` needs `MIRAGE_HOME` (fixed on the base branch).
- **Review.**
  - A Codex reviewer was stopped by its cyber filter part-way. Its probe artifacts showed the nested-repository read and an untested script write; both were fixed.
  - A Claude Opus reviewer then found the spelling gap (P1, reproduced live with `Tax` and an NFD folder name), `**/<name>` blocking writes in the result directory, four surviving mutations and documentation gaps. All were fixed: spellings resolved at launch, results exempt, tests for each mutation, this section. Not fixed: the `.ahelpa` prefix rule matches `--hide`'s, and the probe still proves the policy attaches only when the project has `.git/HEAD`.

## Merging into main: what else changes

Every file below has uncommitted work in the owner's main checkout as of 2026-11-27, so the branch leaves them alone; edit them at merge time.

- `docs/security.md`, "Permission Model": the paragraph that says there is no sandbox gains one exception, `--shell mirage` for Claude reviewers, with its limits (hooks run on the host; Mirage 0.1 on macOS has no FUSE and no host sandbox; the tool whitelist is what closes the file tools). "Practical Mitigations": add it beside `--safe` and `--worktree`.
- `docs/usage.md`, "Launch a Helper": a `--shell mirage` / `--hide` subsection after the `--scope` one (install `mirage-ai`, start its daemon, what is mounted and hidden, no tests in the workspace, about 0.55 s per command). "Resume a Completed Helper": resume refuses it. "Reclaim Sessions": the workspace goes with kill and clean. Same three places in `docs/zh-CN/usage.md`.
- `docs/zh-CN/security.md`: same as `docs/security.md`.
- `README.md` line 151 (permissions paragraph) and `README.zh-CN.md`: one clause naming the restricted shell. The README's "not ... a sandbox" sentence stays true for every other launch.
- `skill/SKILL.md` item 10 (permissions): one sentence on when a host should ask for `--shell mirage` (a reviewer that must not write, on a machine with Mirage). The `launch` usage line in the skill's command list gains the flags (`--shell mirage`, `--hide`, and on this branch `--metadata-only`).
- `CONTEXT.md`: a glossary entry for the restricted shell next to **Scope (globs)**.
- `docs/backends.md` and `docs/zh-CN/backends.md`: link this card. Mirage is neither a backend nor a peer runtime; the owner decides whether the registry gets a row for "below a driver".
- `skill/references/profiles.md`: nothing, unless the reviewer profile should default to it.

## herdr

herdr 0.8.2 is a terminal workspace manager for coding agents (panes, `agent prompt`, `agent wait`, `agent read`): it runs other agents, so by the classification check it is a **peer runtime**, reference only. Mirage ships a herdr plugin (`plugins/herdr/`, needs herdr 0.9.0) that opens a pane running Claude with `CLAUDE_CODE_SHELL=mirage-bash`, leaving the file-tool bypass above open, or Codex with a separate `CODEX_HOME` that symlinks the user's `auth.json` and points `environments.toml` at Mirage's SSH server. It is the same injection as this prototype, without the tool restriction.

## What to take from it

1. On Claude Code a restricted shell is only a boundary together with `--tools Bash --strict-mcp-config`; otherwise the file tools walk around it.
2. Anything the helper can write that the host later executes (hook settings) must be outside its writable mounts or hidden.
3. Codex's exec-server split already routes file edits through the executor; a Codex variant would not need the tool restriction.
