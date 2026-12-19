# Security

[English](security.md) | [简体中文](zh-CN/security.md)

## Permission Model

ahelpa launches helper agents with the same local user permissions as the host process by default. In default mode there is no sandbox, no capability restriction, and no approval gate between the helper and the local filesystem. A helper can read, write, and execute anything the user account can.

This is a deliberate design choice for local development. The tradeoff: maximum helper capability in exchange for the responsibility of scoping tasks carefully.

`ahelpa launch --safe` omits or bounds the default danger flags. Claude Code launches as `claude --verbose`; Codex launches as `codex -s workspace-write -a never`; Kimi Code (`kimi-code`) launches with `--yolo` instead of `--auto`, so risky actions, questions, and plans still ask (Kimi Code 2.x's Ask When Needed mode, named explicitly because `default_permission_mode` in `config.toml` may be `auto`). ahelpa persists this posture and carries it into every resumed record, so an omitted resume flag cannot silently restore danger flags; `resume --safe` may upgrade a default-posture record. This is a lower-permission posture, not a separate OS user, VM, or hard security boundary. In particular, Kimi Code's native approvals are not a sandbox.

By default, Kimi Code launches as `KIMI_CODE_NO_AUTO_UPDATE=1 kimi --auto` (Kimi Code 2.x's Never Ask mode). The canonical update flag prevents a CLI self-update from interrupting the persistent tmux session. On the first launch in a directory, ahelpa automatically selects **Trust and continue** so task delivery can continue unattended. Kimi Code persists that directory trust, and trusted projects can supply MCP servers that Kimi Code may start. This automatic trust happens in both default and `--safe` modes. Therefore `--safe` only switches to Ask When Needed (`--yolo`); it does not make an untrusted project safe to run.

Codex 0.163 and later ask once, before the prompt, when the git repository root of the launch directory is not yet trusted ("Folder access"). ahelpa answers it by pressing Enter once, but only while the highlighted first row is **Trust and continue**; any other row, or the restricted-folder screen shown for a root marked `untrusted`, is left alone and the launch fails. Codex then persists `[projects."<root>"]` with `trust_level = "trusted"` in `CODEX_HOME/config.toml`. That root is the repository root (the main checkout for a linked worktree), which can be a wider tree than `--project`, and the trust outlives the helper and applies to your own `codex` sessions there. Trusted folders let Codex load project config, hooks and exec policies, and project config can declare MCP servers and model providers. The step runs in both default and `--safe` modes, so `--safe` does not make an untrusted repository safe to run. The launch result reports the trusted root as `codexTrust`; if the launch then fails, the error says "Folder access was accepted for <root>" because the trust stays saved; `ahelpa doctor codex` warns beforehand, and running `codex` once in the project (or adding the table to the config yourself) answers the prompt without ahelpa.

The Pi harness used by `deepseek-pi`, `glm`, `kimi` and `minimax` runs Pi's own TUI with `--approve --no-extensions --no-mcp --offline` and rejects `--safe` on launch and resume. `--approve` trusts project files for this run only and saves no decision. Skills and context files still load, Pi's built-in tools have no approval step, and tools retain local user permissions; `--offline` does not prevent model requests and is not a sandbox.

Pi still persists native session contents. When Pi abandons a turn, ahelpa's status reason carries only the HTTP status code; the provider's own error text stays on the screen, where `capture` and `logs` show it, so treat those outputs as possibly naming the account. Take a session over with `pi --session <uuid>` only after the helper has exited; two Pi processes on one session are not coordinated. See [Pi reference](../skill/references/pi.md).

Killing a helper ends its tmux session, and the CLI stops its running tools on the hangup (checked for Pi, agy and Vibe on 2026-11-07, and for Grok Build on 2026-12-18, including the MCP servers it starts). Devin is the exception: it runs each tool in a session of its own, and a tool running when tmux closes keeps running (2026-11-19, devin 3000.14.30821); `interrupt` the helper before you `kill` it mid-turn. This is not containment for programs that deliberately escape the process tree.

agy runs its own TUI with `--dangerously-skip-permissions` and rejects `--safe` on launch and resume. Workspace trust goes in through `--settings` for this session only and is never saved; ahelpa writes no agy settings or trust entries; its one agy file is the session hook `.ahelpa/<id>/agy-hook/.agents/hooks.json`, loaded with `--add-dir` (see Session Turn Hooks). With permissions skipped, agy did not ask before reading or writing outside the workspace (2026-11-07, agy 1.5.3); its protected commands are still checked by agy itself (per agy's 1.5.2 changelog). The model's own question tool opens a dialog that waits for a person, which ahelpa reports as needs_attention. Because the helper trusts the workspace for its session, a project's own `.agents/hooks.json` hooks may run under an agy helper. agy's error text appears on screen as agy prints it, and agy keeps its conversations in its own history. See [agy reference](../skill/references/agy.md).

The Vibe harness used by `mistral` and `deepseek` runs Vibe's own TUI with a session-local `ahelpa-helper.toml` (`safety = "yolo"`, `bypass_tool_permissions = true`, mode 0600) and rejects `--safe` on launch and resume. `--trust` applies to the invocation without persisting trusted folders. ahelpa writes nothing under `~/.vibe`; Vibe's TUI still updates its own UI cache there. `VIBE_ENABLE_AUTO_UPDATE=false` and `VIBE_ENABLE_UPDATE_CHECKS=false` are set for the TUI. Error text, which may carry account data, appears on screen as Vibe prints it. Vibe retains its own native session history. See [Vibe reference](../skill/references/vibe.md).

Devin runs its own TUI with `--permission-mode dangerous`, which approves every tool call, and rejects `--safe` on launch and resume. `--respect-workspace-trust false` skips the trust check for this run and saves nothing. ahelpa writes no Devin configuration and never passes `--config`, which would replace the user's configuration and start the setup wizard (in testing, a keystroke answered that wizard and connected the user's GitHub account to Devin). Devin still loads the user's own rules, skills and MCP servers. Its background updater stays as the user configured it. Turns run on Devin's servers under the user's Devin account, and Devin keeps the session transcripts in `~/.local/share/devin/cli`. See [Devin reference](../skill/references/devin.md).

Grok Build runs its own TUI with `--always-approve`, which approves every tool call, and rejects `--safe` on launch and resume. `GROK_FOLDER_TRUST=0` turns folder trust off for the helper process: the folder's hooks, MCP and LSP servers, instructions and skills load without asking, as if the folder were trusted, and nothing is saved to `~/.grok/trusted_folders.toml`. A `requirements.toml` that locks folder trust on overrides the variable, and launch then stops at the trust question instead of answering it. ahelpa writes nothing under `~/.grok`: the model and effort go in through the `GROK_CONFIG` overlay, never `--model`, which saves the user's default. Grok still loads the user's own configuration and, through its compatibility layer, Claude Code's and Cursor's instructions, skills, MCP servers, plugins and hooks. The updater is off for the helper process only (`GROK_DISABLE_AUTOUPDATER=1`), and `GROK_SHARED_DAEMON=0` keeps the helper off a leader process the user's own grok windows may share. Turns run on xAI's servers under the user's grok.com account, and grok keeps session transcripts in `~/.grok/sessions`. See [Grok reference](../skill/references/grok.md).

## Session Turn Hooks

Claude hooks are loaded from `.ahelpa/<id>/claude-settings.json` with `--settings`; that session file also sets `promptSuggestionEnabled: false` to disable ghost text in the helper composer. Codex uses a per-invocation `notify` override. Pi loads `.ahelpa/<id>/pi-turn-hook.mjs` with `-e`, the only extension it loads, which runs inside Pi and spawns the hook command with the payload on stdin; Pi's settings are not touched. Vibe gets `--add-dir .ahelpa/<id>/vibe-hook`, a folder holding only `.vibe/hooks.toml` with one `post_agent` hook; `~/.vibe` is not touched. agy gets `--add-dir .ahelpa/<id>/agy-hook`, a folder holding only `.agents/hooks.json` with one `Stop` handler that prints `{}` and forwards the payload; agy's settings and the project's `.agents/` are not touched. ahelpa itself edits neither `~/.claude/settings.json` nor `~/.codex/config.toml` at launch or resume. (Codex writes its own trust entry when ahelpa answers its "Folder access" screen, described above.) Existing Claude project/user hooks still merge with the session hooks. A Codex notify override replaces the configured notify command for this invocation; native hooks and their trust settings are untouched.

The hidden `__turn-hook` command parses stdin (Claude, Pi, Vibe, agy) or the final JSON argument (Codex), filters supported events, and appends only identifiers, timestamps, error kinds, input SHA-256 digests, and message presence/length to the session's `turns.log`. It opens no state database, executes no payload instructions, and produces no stdout. Invalid inputs or unavailable files are ignored; stdin has a bounded read deadline. The writer requires an existing session directory under `.ahelpa` and rejects symlink and hardlink destinations, verifies the opened regular file has one link and matches the checked device/inode, and writes through that descriptor. Hook wrappers silently exit zero if the saved runtime is missing or unusable. It does not retain assistant text or input-message contents. This is a timing hint from trusted local processes, not an authenticated success signal or a permissions boundary.

The hook protects the log file against symlinks and hardlinks, but does not protect against concurrent replacement of the session directory itself by a process that already has the user’s permissions.

## Practical Mitigations

- **Scope with `--project`.** Point helpers at the smallest useful working directory. This sets cwd and the intended task boundary; it is not a filesystem sandbox. In review prompts, explicitly forbid unrelated home directories, global `~/.ahelpa/archive`, and other projects unless the task truly requires them.
- **Use git worktrees.** For risky or experimental tasks, launch helpers into throwaway worktree copies. This limits blast radius without restricting helper capability, except that Codex's first `--worktree` launch from a checkout trusts that main checkout for good (see above). A linked worktree's results are written outside it, into the main checkout's `.ahelpa/<session-id>/` (keep `.ahelpa/` git-ignored there too); under `--safe`, Codex, Claude, and Kimi Code are granted exactly that directory.
- **Keep secrets out of task prompts.** Task files are written to `/tmp/ahelpa/` and are readable by the local user. Don't embed credentials, API keys, or sensitive data in task descriptions.
- **Keep secrets out of result artifacts.** Helpers write to `.ahelpa/<session-id>/` in the project directory, or in the main checkout when the project is a linked worktree. Review results before committing or sharing.
- **Don't commit runtime artifacts.** `.ahelpa/` directories, local databases, logs, and build output should stay git-ignored.

## Owner Token Boundaries

The owner token returned by `launch` gates session control and terminal access:

| Requires token | Does not require token |
| --- | --- |
| `send`, `task`, `model`, `capture`, `logs`, `kill`, `resume` | `status`, `check`, `clean`, `mail`, `inbox` |

Read-only status views intentionally do not expose owner tokens. Any agent can observe session status and its `child`/`job peer`/`other` relationship; session control still requires the owner token. Peer mail is a separate, bounded file channel and grants no terminal access or control. Termination has the lineage exception below.

Ownership is not transitive. If agent A launches helper B, and helper B launches helper C, agent A cannot control C — only B can. The sole carve-out is **abort authority follows lineage; control does not**: `kill B --token <B-token> --tree` can stop B and its descendants, including C. It authenticates B's token before any kill; a wrong token stops nothing. A still cannot `send`, `task`, `model`, `logs`, `capture`, or `resume` C with B's token. Plain `kill` still affects only its target, and `--tree` grants no authority over sibling trees.

## Peer Mail Boundaries

Peer mail has four bounds: the same nonempty stored job, requests rather than instructions, no reviewers as senders or recipients, and a per-session delivery budget. `mail` and `inbox` recognize only the existing SQLite session named by `AHELPA_PARENT_ID`; host-shell mail is refused, and `AHELPA_JOB_ID` cannot change that session's job. Job IDs are global across projects in the runtime database; choose a unique ID, for example `ahelpa-issue-14-parser-fix`. Resume-linked sessions count as the same lineage node, including chains and branches. Direct parent/child pairs cannot exchange peer mail: the host uses token-gated `send`/`task`, and the child uses its summary and sentinel protocol. Both sender and recipient must be `running` with launch completed; `--peers` skips sessions still launching, and an explicit recipient is refused. Mail after signalling or to a settled recipient is refused; inline refresh checks current status when no daemon is running.

A peer may ask, inform, or flag; it cannot reassign the task, change acceptance commands, or tell the receiver to stop. Authority remains with the host's task file. Act only within that task; otherwise record the message under "Peer messages" in `summary.md`. Reviewers cannot send or receive and get no peer-mail contract paragraph, preserving their separation from the author's reasoning.

Both mail input forms reject any body line recognized by the sentinel scanner. Before quoting each body line with `> `, `inbox --read` replaces every occurrence of `[AHELPA:` with `[AHELPA_:`. This includes older messages and inline mentions, so terminal wrapping or stripped control characters cannot expose an active sentinel from the displayed body. A final newline adds no empty quoted line; stored message bytes remain unchanged. `--file` accepts at most 1 MiB of valid UTF-8. Delivery checks every directory component from the project `.ahelpa` through the inbox and jobs ledger directory, refusing symlinks and non-directories; the ledger must be a regular file. Reading checks the inbox path and refuses a symlinked message file before marking it read. Orphan sequence files are preserved by skipping them and recording the skip in ledger notes.

Whoever launches or resumes the helper sets `AHELPA_MAIL_BUDGET`; the resolved limit and per-session count are stored in SQLite. If the caller is itself a helper, launch and resume use the smaller of the environment budget and the caller's stored limit (8 for legacy rows). `mail` uses only the stored limit (legacy rows default to 8), and the setting is not exported into helper environments. Invalid values fall back to 8; `readPositiveInt` accepts a finite base-10 integer prefix at least 1, including `2.9` or `2extra` as 2. Each recipient delivery consumes one slot, including broadcasts and replies, so switching projects cannot reset it. Resume creates a fresh inbox and unused budget resolved from the resumer's environment. Each message lands atomically in the recipient's project inbox, and metadata `{ts, from, to, seq, bytes}` is ledgered at `<sender-project>/.ahelpa/jobs/<job>/mail.jsonl`. `wait` exposes `evidence.peerMail` counts; `inbox --read <seq>` marks a message read, without changing those counts. There is no terminal injection or inbox nudge; helpers check at the contract's verification and signalling checkpoints.

These bounds apply to cooperative agents using ahelpa. Like nesting limits, they do not restrict the local user's full filesystem permissions. Inbox bodies and ledgers are local artifacts under `.ahelpa/`; keep secrets out of messages and do not publish these files.

## Nesting Limits

Helpers can launch their own helpers. Launch and resume atomically check and reserve a SQLite session before external side effects: chain depth (default 4, `AHELPA_MAX_NESTING_DEPTH`), active sessions per tree (default 8, `AHELPA_MAX_ACTIVE_PER_TREE`, including in-progress reservations), and refusal for an actual `reviewer` caller, whose contract is read-only. The caller is the existing session named by `AHELPA_PARENT_ID`; `--parent` cannot move a helper outside its own tree or reset its depth. `clean` keeps settled ancestors needed by active descendants, preserving the quota and lineage; resume remains in the original tree. See [Architecture](architecture.md#nesting).

These are guardrails for cooperative local agents against accidental delegation and fan-out. They apply to normal ahelpa launch and resume paths, including concurrent calls, but do not restrict a helper that uses its full local permissions to bypass ahelpa or edit SQLite directly.

## Sentinel Trust

The sentinel protocol (`[AHELPA:DONE]`, `[AHELPA:NEED_HELP]`) is a convention, not a cryptographic guarantee. A helper could print a sentinel without actually completing its task, or fail to print one at all. The daemon detects sentinels through tmux capture — it reads what appears in the terminal, which is under the helper's control.

In practice, this is acceptable because helpers are trusted local processes running the same agent CLIs the user already trusts.

## Generated and Local Files

The public source tree ignores:

- Local runtime state (`~/.ahelpa/state.db`, `daemon.pid`, `daemon.log`)
- Session archives (`~/.ahelpa/archive/`)
- Generated build output (`dist/`)
- Generated skill bundles (`skill/bundle/`)
- Environment files (`.env`, `.env.*`)
- Key and certificate files
- Project-level session directories (`.ahelpa/`)

## Publication Hygiene

Before publishing changes to the public repository:

1. Run `bun test` to verify test health.
2. Scan tracked files for sensitive strings — local paths, credentials, private names, internal URLs.
3. Verify that the git history starts from the intended clean commit.
4. Confirm that generated artifacts are not staged for commit.
