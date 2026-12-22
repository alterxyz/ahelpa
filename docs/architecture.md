# Architecture

[English](architecture.md) | [简体中文](zh-CN/architecture.md)

ahelpa is a local helper runtime built around a small set of durable primitives: tmux for persistent terminals, SQLite for session state, named pipes for zero-poll blocking, files for task/result exchange, and driver adapters for agent-specific behavior.

## System Overview

```
host agent
  │
  │ ahelpa launch claude --task "..."
  ▼
ahelpa CLI ──────────► tmux session
  │                       │
  │                       ▼
  │                   helper agent
  │                       │
  │                       ├── reads task file
  │                       ├── works in project directory
  │                       ├── writes .ahelpa/<id>/summary.md
  │                       └── prints [AHELPA:DONE]
  │
  ├── SQLite: session record (id, status, token, lineage)
  ├── /tmp/ahelpa/<id>.pipe: FIFO for wait wakeup
  ├── /tmp/ahelpa/ahelpa-task-<id>.md: task file
  └── daemon: watches sessions, detects sentinels, settles state
```

## Session Lifecycle

SQLite schema creation and migrations run in one immediate transaction. Concurrent CLI or daemon starts wait for that transaction and then inspect the committed schema, preventing duplicate-column failures when upgrading an existing runtime.

A session starts as `running` and can settle as `idle`, `error`, `needs_attention`, or `dead`. Successful sessions pass through `draining` while their terminal is being reclaimed.

`needs_attention` also covers a Codex capacity stop (`reason: "model_capacity"`), an explicit usage-limit stop (`reason: "usage_limit"`), or a content refusal (`reason: "content_refused"`, the `ⓘ This content can’t be shown` cell). Detection requires a column-zero cell (`■`, `⚠` for the capacity phrase on Codex 0.154, or that `ⓘ` refusal), the idle composer after it, and no later work evidence. The daemon confirms the same reason on two consecutive polls of the same session version to allow transient draft/new-task frames to clear; a current-turn sentinel still wins. `check` and `wait` include the archived `reason` when available, and `status` displays it. `wait` exits 1 only when a returned entry is `needs_attention` with `reason: "model_capacity"`, `"usage_limit"` or `"content_refused"`; other reasons, attention results without a reason, and other statuses retain exit 0. There is no automatic retry. Once capacity or quota is available, relaunch or send a follow-up with `ahelpa send <id> --token <token> "continue"` (the token is a placeholder). A refused task fails the same way on retry: reword it or give it to another helper.

1. **Launch.** `launch` generates a session ID (`{driver-prefix}-{uuid12}`) and an owner token. In a SQLite immediate transaction, it checks the caller and nesting limits and reserves the session with its parent, job, resume linkage when applicable, and launch-process marker. Only then does it create a worktree, tmux session, or handoff files and submit the first turn through the selected driver. The helper can therefore find its own row before reading its task. After task setup and FIFO preparation, launch clears the marker only if the row is still `running` and owned by the same launch PID, then starts the daemon if needed. It also checks that reservation immediately after tmux creation. A killed or removed reservation cancels startup, returns a cancellation error, and rolls back the resources this launch created. If delivery is visible but a new turn cannot yet be confirmed, launch returns a warning and retains the helper as `needs_attention`. A failed launch rolls back its reservation, tmux session, FIFO, handoff, result link, and any worktree it created. Resume uses the same check-and-reserve path before external side effects, re-reading the source and its current parent/resume ancestry inside the transaction; a removed source is refused.

2. **Task delivery.** The driver's `prepareForTask` handles agent-specific startup (readiness checks, trust prompts). Then the task instruction is sent via `tmux send-keys` — it tells the helper to read the task file and where to write results.

3. **Post-submission setup.** The driver's `afterTaskSubmitted` hook handles any agent-specific confirmation after the first message. Kimi Code creates its native `session_*` ID only after this message, so the launch path captures the resume token here.

4. **Execution.** The helper reads the task file, works in the target project directory, writes results to `.ahelpa/<session-id>/summary.md` (with supporting files under `artifacts/`; for a linked git worktree that is the main checkout's `.ahelpa/`, recorded on the session row as `delivery_root`, and a link at the project path serves the old location while the worktree lives), and prints a sentinel string when done.

5. **Settlement.** The daemon (or inline refresh) captures tmux output, runs sentinel detection through the driver, and transitions the session. Settlement is a one-time atomic operation: update SQLite, save an archive snapshot, notify the FIFO, and clean up the pipe.

6. **Wakeup.** `wait` unblocks when the FIFO receives the settlement event. The caller reads results from the file handoff directory.

7. **Runtime cleanup.** After success, the driver requests a graceful exit and the daemon records any resume token during `draining`. It allows up to 15 seconds before reclaiming the tmux session, then leaves the session `idle`. `wait` also reports `idle` during draining. Cleanup removes temporary runtime files while retaining the SQLite result, owner token, and resume metadata so later `wait`, `logs`, and `resume` calls still work. `clean` explicitly removes settled records only when their tmux sessions are gone; it leaves draining and attention states alone.

An explicit `kill`, including each stop in `kill --tree`, preserves an existing settlement archive. For an unsettled session, the order is capture the last 500 pane lines → terminate tmux → compare-and-set commit of `dead` and the snapshot, followed by FIFO cleanup. If the row version changed, kill re-reads it and retries against the new version, with at most three commit attempts. Metadata updates, launch publication, and follow-up monitoring do not discard the captured result. A newer settlement archive owns its settled status and output, including the `idle` → `draining` window; a row already removed by `clean` is not recreated. Tree mode also skips descendants that settle during capture, and never lists the same ID in both `killed` and `missed`. Capture or archive-write failures do not prevent termination; an unavailable pane preserves any earlier archive. If termination fails while the terminal still exists, the row and archive remain unchanged. A reservation with no terminal is still marked `dead` to cancel launch publication.

Failed or cancelled launch/resume rollback removes its reservation unless child records or active resume ancestry still need that lineage link. In that case it retains a `dead` tombstone with the launch PID cleared. Dead tombstones do not count against active-session quotas. `clean` retains required ancestors and reclaims them once their descendants have settled and their terminals have exited; archives remain available.

### State Transitions

```
launch ──► running
              │
              ├── [AHELPA:DONE] detected ──────► draining ──► idle
              ├── [AHELPA:NEED_HELP] detected ──► error
              ├── sustained inactivity ────────► needs_attention
              └── tmux session gone ───────────► dead

idle/dead + native resume token ── resume ─► needs_attention ── send/task ─► running
```

Sending input to a `needs_attention` session resumes monitoring as `running` after the driver confirms a new user turn. The transition is conditional: a concurrent `kill` remains authoritative even if input submission was already in progress. If its terminal disappears instead, it becomes `dead`.

A reservation starts as `running` and carries a launch-process marker while launch or resume is setting it up. Daemon and inline refresh skip it while that process is alive and the reservation is younger than the three-minute startup lease (`LAUNCH_STARTUP_LEASE_MS`, measured from `created_at`), so an absent tmux session or an old sentinel cannot settle it during setup. The lease exceeds the slowest driver budget: Codex allows 82 seconds for readiness and 5 seconds for submission. A missing launcher or expired lease clears the marker conditionally and resumes reconciliation, even if the PID has been reused. An unpublished resume becomes `needs_attention`, waiting for a new task, so old native DONE output cannot settle it. `wait` treats setup as pending and retains its deadline even before the FIFO exists.

`still_running` is a wait-specific return value, not a session state — it means the timeout expired before settlement.

## File Handoff

Terminal capture is available for debugging, but files are the durable protocol:

| Direction | Mechanism |
| --- | --- |
| Host → helper | Task file at `/tmp/ahelpa/ahelpa-task-<id>.md` |
| Helper → host | `<project>/.ahelpa/<id>/summary.md` + `artifacts/` (`<project>` is the main checkout for a linked worktree) |
| Helper → job peer | `<recipient-project>/.ahelpa/<to-id>/inbox/<seq>-from-<from-id>.md` |
| Completion signal | Sentinel line (`[AHELPA:DONE]` or `[AHELPA:NEED_HELP]`) printed to stdout |

The task instruction sent to each helper includes the exact paths for reading the task and writing results. This instruction is built by `src/file-handoff.ts` and is the same across all drivers.

## Peer Mail

`mail` resolves the sender from `AHELPA_PARENT_ID` naming an existing SQLite session, not from `AHELPA_JOB_ID` or an owner token. Sender and recipients must be running non-reviewers in the same nonempty stored job. `--peers` excludes sessions with a launch reservation marker and direct parent/child pairs (resume chains and branches count as the same lineage node); explicit IDs for those recipients are refused. Host-to-child communication uses token-gated `send`/`task`, and child-to-host reporting uses the summary and sentinel protocol. Host mail, settled senders, and settled recipients are refused. When no daemon is running, `mail` refreshes session status inline before delivery, as `check` does. `inbox` lists all messages for its calling session with read state; `--read <seq>` displays one after replacing every `[AHELPA:` in the body with `[AHELPA_:` and prefixing each line with `> ` (without an extra trailing empty quote) and marks it read. Both mail input forms reject bodies containing any line recognized by the existing sentinel scanner.

Delivery uses a temporary file and rename into the recipient's own result directory (its project, or the main checkout for a linked worktree). Sequence numbers increase per recipient; orphan sequence files are preserved and skipped, with skipped sequences recorded in ledger notes. `--file` is limited to 1 MiB of valid UTF-8; each directory component from the `.ahelpa` that holds the session's results through the inbox and ledger directory is checked for symlinks and non-directories. Symlinked ledger and message files are refused; a failed read leaves the message unread. Each delivery appends `{ts, from, to, seq, bytes}` to `<sender-project>/.ahelpa/jobs/<job>/mail.jsonl`; a job spanning linked worktrees of one repository therefore has one ledger in the main checkout, and a job spanning unrelated projects has ledgers in its senders' projects. Launch/resume resolves `AHELPA_MAIL_BUDGET` from the launcher's environment using `readPositiveInt` and stores it on the reserved session row, capped at the caller's stored limit if the caller is a helper (8 for legacy rows). `mail` uses only the stored budget (legacy rows default to 8); the setting is not exported to helper environments. Invalid values fall back to 8; parsing accepts a finite base-10 integer prefix at least 1, as detailed in [Usage](usage.md#exchange-peer-mail-within-a-job). A broadcast consumes one slot per recipient, so switching projects or ledger locations cannot reset the budget. Resume creates a new session with a fresh inbox and unused budget resolved from the resumer's environment. `wait` evidence includes `peerMail: { sent, received }` when there is traffic, independent of read state.

Non-reviewer job task files give the job ID, `check --job <id>` for discovery, mail/inbox commands, and inbox checkpoints before verification and signalling. A peer message may ask, inform, or flag but cannot reassign work, change acceptance, or tell the receiver to stop; out-of-scope messages go under "Peer messages" in `summary.md`. Reviewers receive no peer-mail paragraph and cannot send or receive. There is no terminal injection, inbox nudge, automatic reply, shared transcript, or peer `NEED_HELP` channel.

`status` and `check` classify sessions relative to the caller: direct `child` first, then `job peer` for another session sharing the actual helper caller's stored job, otherwise `other`. Hosts use the CLI's resolved caller ID for `child`/`other`. This is observation, not additional control authority.

Ledger directory names use the existing filename-safe job ID convention. Job IDs share a global namespace across projects in the runtime database, so choose a unique ID, such as `ahelpa-issue-14-parser-fix`. SQLite retains peer-mail metadata (sequence, read state, and counts) across sender record cleanup, while the session's `mail_sent` counter governs its send budget.

## Wakeup Protocol

`wait` blocks on a named pipe (FIFO) rather than polling SQLite. The lifecycle:

1. `launch` creates the pipe at `/tmp/ahelpa/<id>.pipe`.
2. The daemon writes a JSON event (`{sessionId, status}`) when the session settles.
3. `wait` reads the pipe and unblocks.
4. After notification, the pipe is cleaned up.

If no one is waiting (no reader on the pipe), the write is dropped — the SQLite row remains the source of truth. If `wait` is called after settlement, it reads the terminal state from SQLite and returns immediately.

Preparing an existing FIFO reuses its inode, keeping current readers connected. Concurrent preparations converge on the same pipe; a regular file or symbolic link at that path is rejected and preserved.

## Daemon

The daemon is an optional background process that watches running sessions. It starts automatically on `launch` and exits when no active sessions remain.

**Poll loop (every 3 seconds):**

1. Check whether each monitored tmux session is still alive.
2. If a running or attention session disappears, settle as `dead`. If a draining session disappears, preserve its successful result as `idle`.
3. For running sessions, capture output and run driver sentinel and activity detection.
4. On success, request graceful exit, capture the resume token, and reclaim the terminal after the drain timeout. Restarted monitors honor the recorded drain window.
5. A capture or kill failure is logged for that session. If its terminal disappeared, reconcile the final state; otherwise retry on a later poll. Other sessions continue refreshing.
6. When no running, draining, or attention sessions remain, the daemon exits.

**Refresh failure backoff.** Consecutive refresh failures retry on calls 1, 2, 4, 8, and so on, skipping at most 99 calls between attempts (about five minutes at the daemon's three-second poll interval). This counts refresh calls targeting that session, including inline refresh, rather than elapsed time. A successful refresh or a new turn resets the failure count; other sessions keep refreshing normally. Skipped calls still probe tmux liveness: a missing terminal is settled immediately, while a failed liveness probe is ignored silently until the next retry. Each failed full attempt also immediately checks for a disappeared terminal. Backoff state is local to the process and cleared on settlement; every refresh removes backoff and message keys for sessions absent from the non-dead session list.

**Bounded diagnostic log.** Before each append, the logger checks `daemon.log` and synchronously rotates it at 10,000,000 bytes: `.2` becomes `.3`, `.1` becomes `.2`, and the current log becomes `.1`, replacing the oldest backup. It retains the current file and three backups; checking before append permits a single-line overshoot. Filesystem errors are ignored, and a failed size check or rotation does not prevent the append attempt. Within each process, exact message text (including the session ID) is written once, then suppressed repeats are summarized at most once per 60 seconds as `<text> (repeated N times since <ISO first>)`. Only a successful append marks a first occurrence as written or resets a summary count: a failed first write remains eligible for immediate retry, and a failed summary retains its accumulated count. The map holds at most 1,000 keys, evicting the oldest; settlement clears that session's keys. These limits are per process, with no coordination between concurrent monitors.

**Turn-end timing signals.** Claude launch and resume load a session-local `claude-settings.json` through `--settings`, registering `UserPromptSubmit`, `Stop`, and `StopFailure` command hooks. Codex launch and resume use an invocation-only `notify` override; native Codex hooks are not configured. Pi launch and resume load a session-local extension, `.ahelpa/<id>/pi-turn-hook.mjs`, with `-e` (an explicit file loads despite `--no-extensions`, and nothing is saved to Pi's settings). On `agent_settled`, which fires when a started run settles (after retries, compaction and queued input, also after an error or Escape), it pipes the native session id, a random turn id, the abort flag, the last assistant stop reason and the last input text to `__turn-hook`, which keeps only the input's digest. The extension waits for the hook (2 s at most), and Pi defers a prompt typed meanwhile, so the event is normally written before the next run can start; a write that takes longer than the cap can still land after it. Vibe launch and resume pass `--add-dir .ahelpa/<id>/vibe-hook`, a folder holding only `.vibe/hooks.toml` with one `post_agent` hook matched to the main agent; its payload names the session but neither the input nor the turn, so a Vibe event only wakes the daemon and the driver leaves `turnHooks` off. agy launch and resume pass `--add-dir .ahelpa/<id>/agy-hook`, a folder holding only `.agents/hooks.json` with one `Stop` handler that prints `{}` (no `decision`, so the turn stops) and forwards the payload; agy runs it synchronously in its agent loop. `__turn-hook` keeps the conversation id, a random turn id (agy's `executionNum` stayed 0 on every turn) and the digest of `lastUserInput`, drops a Stop with `fullyIdle: false` (a background task still runs and agy resumes the turn when it ends), and logs `ERROR` and `USER_CANCELED` as `stop_failure`. Like Vibe's, an agy event only wakes the daemon and the driver leaves `turnHooks` off: agy runs every `Stop` handler, and a project's or plugin's handler after ahelpa's may answer `continue` and restart the loop. All of them re-invoke the running ahelpa runtime through the hidden `__turn-hook` command, a process entry point handled in `src/cli.ts` ahead of the command contract like the daemon loop, and append metadata to `.ahelpa/<id>/turns.log`. A stop, failure or turn-complete event also writes one line to the daemon's wake pipe (`~/.ahelpa/daemon.wake`), so the daemon reads the screens about 250 ms later instead of at its next 3 s poll. That extra refresh settles only on a sentinel: idle counts, nudges, hook settlements and retry backoff keep the poll's pace, so a wake never shortens another helper's no-sentinel fallback, and the full poll keeps its 3 s pace however many hooks fire. The pipe is used only if it is a FIFO and not a link; when the daemon is not waiting on it the write is dropped and the poll still covers the turn. Codex binds the first notification containing the task instruction to its main thread and ignores other threads, including background title generation. Native resume binds the recorded thread token immediately so ordinary follow-ups can notify without repeating the task instruction.

Before the first Codex thread binding, the writer checks a bounded `session_meta.source` lookup under `CODEX_HOME` (default `~/.codex`) and rejects known sub-agent notifications. It probes five exact rollout filenames using the UUIDv7 creation second through four seconds later in local time, without scanning directories, and parses at most 64 KiB of the first line. Missing or unsupported metadata retains the existing first-notification behavior; native resume uses its explicit thread token.

On the next refresh, an accepted event without a current-turn sentinel triggers the completion nudge when a summary exists and the composer accepts input. For an accepted current-turn Stop, Claude uses a hook-aware readiness check: historical `⏺` bullets no longer imply live work, but the bottom-most column-zero composer must be empty, with no active spinner, interrupt hint, or trust/permission/question menu. Codex does the same after an accepted `agent-turn-complete` whose thread is verified (the rollout metadata names it the main thread, or ahelpa bound it on resume): work rows such as `• Ran` are history, so only its live spinner (`Working (…)`), an interrupt hint, or a menu, question, trust, or update screen blocks the nudge, and only the spinner keeps the event pending. A fail-open event (rollout metadata unavailable) keeps the old checks, because it may be a sub-agent's while the main thread streams a reply, which Codex draws without a spinner. (A sub-agent revived by `resume_agent` from a thread the CLI first created still records `source: "cli"`; if its event comes first with the task input, it can earn one nudge into a main thread that is still streaming.) Without hook evidence, the existing activity check is unchanged; both Codex input checks also refuse the free-form question view, recognized by an interrupt or submit hint below the last `›` row. A Stop received before input readiness stays pending; a persistent idle menu still uses the four-poll fallback. Without a summary, or on `StopFailure` (for Pi, an aborted turn or an `error` stop reason), the session becomes `needs_attention` immediately; failure kinds are logged. Hooks never imply success. The nullable SQLite `turn_hook_offset` cursor and row-version claim prevent replay after restart or duplicate handling by concurrent monitors. Before sending a launch instruction, host `send`/`task`, or either completion-nudge branch, a row-version compare-and-set registers `turn_started_at`, input digests, and digest history. Deliveries can overlap; a failed registration compare-and-set, or a failed send after another registration, marks the current turn ambiguous in SQLite. Its turn-end events are ignored and inactivity fallback applies, so a delayed event from one delivery cannot end another. SQLite retains each in-flight delivery’s generation and start time; finishing a delivery removes only its own entry, on success or failure. A registration clears overlap ambiguity only when no other delivery remains in flight. Entries older than five minutes are discarded at registration so a crashed sender cannot disable the fast path indefinitely; this bound exceeds the roughly 88-second driver startup polling budget and the 180-second launch lease. A late successful host send or task that finds `needs_attention` or `error` confirms its submission with the driver and re-arms monitoring under the existing status/version guard. A successful send confirms only that delivery; an already-running row does not confirm it. Claude joins a Stop to the `UserPromptSubmit` event with the same native session and `prompt_id`, whose input digest must match that submission. Codex requires the last `input-messages` entry to have that digest on the bound main thread. A Pi event must carry that digest, taken from the last input its extension saw; an event without one only wakes the daemon and never decides. Input normalization trims surrounding whitespace and converts CRLF/CR to LF. Claude prompt events also unwrap a complete paired `<pasted_content>` wrapper. Partial or mixed paste layouts retain inactivity fallback. The session row also retains submitted digest history; repeated normalized inputs cannot distinguish a delayed old turn, so their hooks conservatively use inactivity fallback. Unattributed events are logged as ignored and leave inactivity fallback available. Missing notifications (interruptions, unsupported CLIs, Kimi) and Vibe's and agy's wake-only events keep the existing inactivity heuristics.

**Inline refresh.** When the daemon is not running, `wait`, `check`, `status`, and `mail` perform the same refresh logic inline before reporting state or delivering mail. `wait` then reads the screen every second but runs the full refresh only on the daemon's 3 s clock; the reads between settle only on a sentinel, so the quiet-screen fallback and the attention confirmation are no shorter without a daemon. Short-lived tasks work fine without a persistent daemon. A tmux permission or connection error is not proof of session death: the monitor retains state and retries. `clean` preserves reserved launches and checks for live terminals before removing orphan runtime files.

**Process management:** PID file at `~/.ahelpa/daemon.pid`, rotating diagnostic log at `~/.ahelpa/daemon.log`. The detached daemon's stdout/stderr go to the separate `~/.ahelpa/daemon.stderr.log`, so diagnostic rotation cannot unlink its open crash-output file. This file is deliberately unbounded and receives only crash output. There is no supervisor that restarts a crashed daemon immediately. The next launch or resume starts it when the PID liveness check reports it stopped; meanwhile `wait`, `check`, `status`, and `mail` use inline refresh when no daemon is detected.

## Drivers

### Upstream interfaces reviewed on 2026-10-02

| Official source | Implication for ahelpa |
| --- | --- |
| [Codex App Server](https://learn.chatgpt.com/docs/app-server) | Structured turn events distinguish completion, failure, and interruption; some APIs require explicit experimental opt-in. A future driver should use stable lifecycle methods and native thread IDs. |
| [Kimi ACP](https://www.kimi.com/code/docs/en/kimi-code-cli/reference/kimi-acp) and [Wire](https://moonshotai.github.io/kimi-cli/en/customization/wire-mode.html) | Bidirectional JSON-RPC is an alternative to terminal parsing. Probe the installed CLI's protocol capabilities before choosing a transport; documentation for different Kimi distributions may differ. |
| [ACP session setup](https://agentclientprotocol.com/protocol/v1/session-setup) | Check the advertised `loadSession` capability before attempting native resume. |
| [Claude hooks](https://code.claude.com/docs/en/hooks) | `Stop`, `StopFailure`, and `SessionEnd` represent different lifecycle events. A finished response alone does not prove the assigned task succeeded. |

These structured transports are not used as a helper's transport. Since 2026-11-07 every helper runs its vendor's own interactive TUI in tmux, takes input through `send-keys`, and is judged by the sentinel on its screen; hooks such as Claude's `Stop` only speed up turn-end detection. Pi, agy and Vibe used internal structured bridges from 2026-10-30 to 2026-11-07; they were replaced because a person attaching to the pane could not see or steer the agent. The rule, its reasons and that history are in [Helper backends](backends.md#how-a-helper-is-wired).

### Current terminal drivers

Optional driver `launchProfiles` define supported roles and their default model/effort. `launch-profiles.ts` resolves the role and explicit overrides once during launch planning. The resulting role, model, and effort are stored with the session and returned to the host. Claude supports `advisor` (default), `worker`, and `reviewer`; Codex and Pi support `worker` (default) and `reviewer`; Kimi Code leaves the role unset and retains native model defaults. Roles select defaults and the reviewer task contract, without changing permissions. Resume uses the stored settings directly, including unknown values in legacy records, and never reapplies current launch presets.

Drivers encapsulate agent-specific terminal behavior so that launch orchestration stays generic. A driver defines:

| Responsibility | Example |
| --- | --- |
| Session prefix | `claude`, `codex`, `kimi-code`, `deepseek-pi`, `gemini`, `mistral`, `deepseek`, `glm`, `kimi`, `minimax`, `devin`, `grok` |
| Launch command | `claude --dangerously-skip-permissions --verbose`, `codex --dangerously-bypass-approvals-and-sandbox`, `KIMI_CODE_NO_AUTO_UPDATE=1 kimi --auto` |
| Pre-task readiness | Wait for CLI to be ready, handle trust prompts |
| Post-submission handling | Press Enter if needed; capture a newly created native session ID |
| Sentinel detection | Shared sentinel matching in `src/drivers/sentinels.ts`, scoped by each driver to the current turn on screen |

The registry name directory is the single source of truth: public names and nicknames point to a harness ID plus a launch profile, and the database stores only the harness ID. `claude` maps to `claude-code`, `gemini` to `agy`, `kimi-code` to `kimi`, `mistral` and `deepseek` to `vibe`, `deepseek-pi`, `glm`, `kimi` and `minimax` to `pi`, `devin` to `devin`, and `grok` to `grok`. On 2026-11-22 the public name `kimi` moved from Kimi Code CLI (now `kimi-code`) to Pi; stored Kimi Code records keep the harness ID `kimi` and still resume with Kimi Code. New sessions use public-name prefixes; resume resolves the stored harness ID and model/effort and preserves the old session prefix. Existing records are not migrated. DeepSeek receives its full per-session model definition with or without effort.

The supported types are `claude`, `codex`, `kimi-code`, `deepseek-pi`, `gemini`, `mistral`, `deepseek`, `glm`, `kimi`, `minimax`, `devin`, and `grok`. They share the task/result file contract and helper completion signals, with driver-specific startup and state detection. On Kimi Code's first launch in a directory, its driver automatically selects **Trust and continue**. Kimi Code persists that trust and may then start project MCP servers from the directory. Kimi Code initially shows no native session ID; after the first task message creates a `session_*` ID, ahelpa records it and resumes with `kimi --session <id>`.

`launch --safe` passes a safe-mode hint into the selected driver and stores it with the session. Native resume inherits that posture; `resume --safe` can upgrade a default-posture record, but an omitted flag cannot downgrade a safe one. Claude Code omits `--dangerously-skip-permissions`; Codex uses `-s workspace-write -a never` instead of `--dangerously-bypass-approvals-and-sandbox`; Kimi Code uses `--yolo` (Ask When Needed) instead of `--auto` (Never Ask). Kimi Code still automatically trusts the project directory in safe mode, so its safe mode is not a sandbox; Codex's "Folder access" prompt is likewise answered in safe mode (see [security](security.md)).

Kimi Code sets the canonical `KIMI_CODE_NO_AUTO_UPDATE=1` flag so a CLI self-update cannot interrupt its persistent tmux session. It starts without a model flag by default and uses the default from its `config.toml`. A launch-time `--model` value must exactly match a complete alias already configured there; resume reuses it when present. Kimi Code does not support `--effort` or runtime `ahelpa model` switching.

After Kimi Code prints `[AHELPA:DONE]`, `resume` is rejected while the old helper is draining. The host can wait for daemon reclamation until `check` reports `idle` and the terminal is gone, or explicitly `kill` the helper, then resume. All settled records are retained until `clean`; completed and legacy dead records with an `agentResumeId` can be resumed. `clean` deletes settled records and their resume metadata only after the terminal is gone; it preserves live, draining, and attention sessions. Persistence means reconnecting the native Kimi Code session in a new tmux session, not preserving the original tmux process indefinitely.

### Pi, agy, Vibe, Devin and Grok TUI drivers

These run the vendor's TUI in tmux like the drivers above and read the outcome only from the screen. Pi, agy and Vibe also have a turn-end hook (see turn-end timing signals above; Vibe's and agy's only wake the daemon); Devin and Grok have none. Each takes its native resume id from the screen the CLI prints as it exits, which the daemon reads while draining (`resumeTokenAvailableAfterSubmit: false`). `kill` closes tmux at once and never fetches a missing id; one recorded earlier, or inherited by a resumed helper, is kept (native resume is optional, 2026-11-08). tmux owns the process tree, and the closure gate checks that `kill` leaves none of the pane's processes behind. From 2026-10-30 to 2026-11-07 these backends ran behind structured bridges instead; see [Helper backends](backends.md#how-the-drift-happened).

- **Pi (`deepseek-pi`, `glm`, `kimi`, `minimax`).** `pi --tui-mode fullscreen --offline --approve --no-extensions --no-mcp -e .ahelpa/<id>/pi-turn-hook.mjs`, plus `--model` and `--thinking` (from `--effort`). `--approve` trusts project files for this run only. Pi's user messages carry no text marker in a plain capture, so a turn settles only when the sentinel is the transcript's last line and the editor border shows no spinner. A turn Pi abandons (` Error: <status>: …`) or that Escape aborts settles as `needs_attention`, with a reason built from the status code alone (overloaded, rate limited, authentication failed, out of credits). At startup the footer must show the requested model and thinking level, because Pi clamps an unsupported level silently. `/quit` exits; resume is `pi --session <uuid>`. Defaults are `cc-switch-deep-seek/deepseek-flash` / `high`, after CC-Switch configuration and sync to Pi. The same driver serves `glm`, the OpenCode Go plan through the local magpie gateway, defaulting to `magpie/opencode-go/glm-5.3` / `high`, and, on the same plan and gateway, `kimi` (`magpie/opencode-go/kimi-k3.1-pro` / `high`) and `minimax` (`magpie/opencode-go/minimax-m4` / `high`). See [Pi reference](../skill/references/pi.md).
- **agy (`gemini`).** `AGY_CLI_DISABLE_AUTO_UPDATE=true agy --dangerously-skip-permissions --settings '{"trustedWorkspaces":[…]}' --add-dir .ahelpa/<id>/agy-hook`, plus `--conversation`, `--model` and `--effort`. The settings trust the working directory (literal and real path) for this session only. A turn settles when the current turn (the `> …` echo below a rule) shows the sentinel and neither the Braille spinner with `esc to cancel` nor a background-task count (`N task(s)`) is visible; agy moves long commands into background tasks and resumes when they end. A trust dialog or an unknown conversation id fails the launch or resume. `/exit` quits and prints `agy --conversation=<id>`. Defaults are `gemini-4-neon` / `medium`. See [agy reference](../skill/references/agy.md).
- **Devin (`devin`).** `devin --process-model in-process --permission-mode dangerous --respect-workspace-trust false --model <family>-<effort>`, plus `-r <name>` on resume. It has no turn-end hook: a turn settles when the sentinel follows the latest `❭ …` echo and no `(esc twice to interrupt)` status line shows. A dialog leaves no column-0 composer and falls to the idle fallback. Devin runs each tool in a session of its own, so closing tmux does not stop a running tool; the documented way to kill mid-turn is `interrupt` (one `C-c`) first, and the closure gate checks that path instead of a bare `kill`. `/exit` prints `devin -r <name>`; an unknown name opens a new conversation, so resume requires earlier turns on screen. A start error (`Error: Unknown model`, `Error: Upgrade to Pro…`) fails the launch with devin's message. See [Devin reference](../skill/references/devin.md).
- **Grok Build (`grok`).** `GROK_DISABLE_AUTOUPDATER=1 GROK_SHARED_DAEMON=0 GROK_FOLDER_TRUST=0 grok --minimal --always-approve`, plus `--resume <uuid>` on resume. The variables turn off the updater for this process, give the window a background service of its own that ends with the pane, and turn folder trust off for this process without saving any. The model and effort go in as the session's defaults through the `GROK_CONFIG` overlay, because `--model` and `--reasoning-effort` save the choice to the user's `~/.grok/config.toml`; startup checks the footer's model label and effort. `--minimal` writes the conversation into the scrollback; the default full-screen view pins the latest message and leaves no room for the reply in a 24-row pane. It has no turn-end hook: a turn settles when the sentinel follows the latest `❯ …` echo and the status line above the composer shows no spinner. A dialog leaves no composer above the footer and falls to the idle fallback. On exit it prints `grok --minimal --resume <uuid>`; closing tmux stops its shell tool and MCP servers.
- **Vibe (`mistral` / `deepseek`).** The pane first writes the session agent file `ahelpa-helper.toml` (mode 0600, with the full model definition for DeepSeek), then starts `vibe --trust --auto-approve --agent ahelpa-helper --add-dir .ahelpa/<id>/vibe-hook` with `VIBE_AGENT_PATHS` pointing at the delivery directory and automatic updates and update checks off; `~/.vibe` is never written. Readiness waits until the composer has shown `· ahelpa helper · auto approve` for 1.5 s, because a sign-in box can take its place just after it is drawn; that box stops the launch with the reason, and ahelpa never answers it. A turn settles when the latest turn's sentinel follows its last spinner line; an `invalid_model` error settles as `needs_attention` with the subscription hint. `/exit` quits and prints `vibe --resume <id>`. See [Vibe reference](../skill/references/vibe.md).

## Nesting

Helpers can launch their own helpers, creating a session lineage. Each child session records its parent ID, but ownership is not transitive — a host controls only the sessions it directly launched.

Launch and resume check the actual caller and recursion bounds, then reserve the new session in the same SQLite immediate transaction before external side effects. Concurrent callers cannot claim the same last slot. The bounds are:

| Bound | Default | Override | What it stops |
| --- | --- | --- | --- |
| Depth of a chain | 4 | `AHELPA_MAX_NESTING_DEPTH` | A helper that keeps delegating downward |
| Active sessions in one tree (the root helper and all its descendants, counting `running`, `draining`, and `needs_attention`) | 8 | `AHELPA_MAX_ACTIVE_PER_TREE` | A helper that fans out sideways at a legal depth |
| Launch or resume from a `reviewer` caller | refused | none | A read-only review hand delegating edits, or letting the author's reasoning reach the review |

Each direct host launch starts a separate helper tree; there is no aggregate quota across the host's independent roots. `clean` retains every parent and resume ancestor needed by sessions it will keep in this pass, including startup reservations, running/draining/attention sessions, and settled idle/error sessions with live terminals. This covers the idle-to-draining settlement window, so cleanup cannot split their tree quota. Those records become removable after their descendants settle and their terminals exit. Resume retains the original parent and never lowers recorded depth; a deeper actual caller can raise that depth. A resumed root remains in its original tree through the existing `resumed_from` link. Both limit values are exported into every helper's environment.

The actual caller is the existing SQLite session named by `AHELPA_PARENT_ID`, independently of an explicit `--parent`. A reviewer caller is always refused; a helper's `--parent` must stay inside its own tree, and checks cover the actual caller's depth as well as the requested parent. Host callers can still use arbitrary parent trace IDs. Jobs are independent of trees: explicit `--job` takes precedence over the `--after` session's stored job and then the actual caller's stored job; host-shell `AHELPA_JOB_ID` does not provide inheritance.

## Archives

When a session settles, a final snapshot is saved under `~/.ahelpa/archive/<session-id>/`. This keeps `logs` useful after the tmux session has been cleaned up. Archives are written by the daemon (or inline refresh) during settlement and by explicit `kill` before terminal termination; they are not automatically pruned. After the settlement commits, `ask.md`, `task.md` and `summary.md` are copied beside the snapshot (again when draining ends and on `kill`), so the task and the result outlive the result directory; `--after` and `resume` read these copies once it is gone.

## Workspace lifecycle

A helper's result directory, scratch and `--worktree` are working space; `src/workspace.ts` lets them go once the work is out, and touches nothing of an active session. The steps run outside the settlement transaction and never undo it.

- **Scratch** is removed when the helper is done: settlement as `dead`, `kill`, or the end of draining after `idle`.
- **Worktree lock.** `src/worktree-lock.ts` locks a linked worktree at launch and resume (`git worktree lock --reason "ahelpa <id> running"`), after it exists and before the helper starts; an existing lock is reported and left alone. Settlement as `idle` or `dead`, `kill`, and the end of draining release it; `error` and `needs_attention` keep it, since the helper may continue. A failed launch or resume releases it before removing the worktree, because git refuses to remove a locked one. Only a lock whose reason is this session's is ever released; every lock or unlock is a `git` call killed after 5 seconds, and a failed release is not raised.
- **A `--worktree`** (`<project>-worktrees/<id>` on branch `ahelpa/<id>`, never a worktree the host passed with `--project`) goes when the helper is done, no other session works in it (active in the database, being launched, or with a live terminal), it is unlocked, git keeps no submodule repository for it (`<gitdir>/modules`, the same rule git applies), it is clean, and `git rev-list HEAD --not --exclude=ahelpa/<id> --branches --remotes` is empty: every commit is pushed or merged. ahelpa's own link into the main checkout's results is taken out, the directory (ignored files included) is renamed to `ahelpa-worktree-<id>-<time>` and handed to the Trash command, and only then does `git worktree remove` drop git's record of the now-missing worktree (its index and HEAD log under `.git/worktrees/<id>`); the files are in the Trash, and the branch stays. If the Trash step fails, the directory and the link are put back. When a lock is released and another session still works in the worktree (a resumed helper reuses it), the lock passes to that session.
- **Result directories.** After a session settles as `idle` or `dead`, the daemon schedules a background pass over the project's `.ahelpa/` (at most one per project at a time; a daemon that exits on its own waits for passes in flight, one that is stopped may leave a directory renamed in place, which the next pass in that project hands to the Trash under the same checks; settlements outside the daemon schedule none). A directory whose archived snapshot says its session ended more than a day ago, whose session is not active in the database or tmux, that no unfinished session reads (`afterId`, `resumedFrom` of a session running, launching, or waiting for the host), and that holds no `KEEP` file has its `ask.md`, `task.md` and `summary.md` copied into the archive again; if they are then byte-identical to the copies (and there is at least one), it is renamed to `ahelpa-reclaimed-<id>-<time>` and handed to the platform Trash command, and renamed back if that fails, which also ends the pass. A pass moves at most 20 directories and runs at most 10 seconds. Directories from before this behavior get their copies the same way. Only sessions this runtime archived are considered, so other things in `.ahelpa/` are never touched; a project is skipped entirely unless git clearly says it is not a repository or lists nothing under `.ahelpa/`. Git runs without the caller's `GIT_*` variables. `clean` runs the same pass for the projects of the records it removes and releases those records' locks and scratch. The pass also retries collecting the project's finished worktrees.

The retained SQLite record supplies ownership checks and resume settings. Running `clean` removes that record, so subsequent token-gated `logs` and `resume` calls for that session are no longer available; the archive remains on disk, and result directories that have expired go to the Trash (see Workspace lifecycle).

## Module Map

| Module | Responsibility |
| --- | --- |
| `cli.ts` | Process shell: opens DB, calls `runCli`, returns exit code |
| `command-contract.ts` | Command registry: usage text, flag schemas, handlers, dispatch |
| `commands/launch.ts` | Launch orchestration: plan + execute |
| `commands/wait.ts` | Wait orchestration: FIFO blocking + timeout + multi-session |
| `commands/session-ops.ts` | Operations on existing sessions |
| `commands/peer-mail.ts` | Bounded peer delivery, inbox listing, and read marking |
| `daemon.ts` | Background monitor: poll loop, inline refresh, process management |
| `settle.ts` | Atomic settlement: update DB + archive + notify + cleanup |
| `session-lifecycle.ts` | Status enum and capture-to-status mapping |
| `session-access.ts` | Owner token validation and session lookup |
| `file-handoff.ts` | Task/result path planning and instruction generation |
| `wakeup.ts` | FIFO-based wakeup protocol |
| `fifo.ts` | Named pipe primitives |
| `nesting.ts` | Lineage tracking and depth validation |
| `runtime-layout.ts` | All filesystem path conventions |
| `tmux.ts` | tmux command wrappers |
| `archive.ts` | Archive read/write, and the archived copies of a session's task and result |
| `workspace.ts` | Scratch removal, `--worktree` collection, reclaiming expired result directories |
| `worktree-lock.ts` | Lock a linked worktree while its helper runs; release only this session's lock |
| `drivers/sentinels.ts` | Sentinel strings and matching rules |
| `drivers/types.ts` | AgentDriver interface |
| `drivers/registry.ts` | Driver lookup by agent type |
| `drivers/claude-code.ts` | Claude Code driver |
| `drivers/codex.ts` | Codex driver |
| `drivers/kimi.ts` | Kimi Code driver |
| `drivers/pi.ts` | Pi driver |
| `drivers/agy.ts` | agy driver |
| `drivers/vibe.ts` | Vibe driver |
