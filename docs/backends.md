# Helper backends: what to integrate, how to judge it, how to wire it

[English](backends.md) | [简体中文](zh-CN/backends.md)

This page answers three questions about adding an agent to ahelpa as a helper: **what fits**, **how to decide**, and **roughly how it is wired**. It ends with a registry of every candidate already evaluated. Written 2026-11-06 against ahelpa 0.10.0; on 2026-11-07 the two wiring shapes were reduced to one ([how a helper is wired](#how-a-helper-is-wired)).

Before researching or proposing a new backend:

1. Look the candidate up in the [registry](#candidate-registry). If it has a card, read the card first; a verdict from the last few weeks usually stands.
2. Do the five-minute checks in [funnel step 2](#the-admission-funnel) before reading any of its code. The decisive fact (can a personal account still sign in?) is cheap to find and expensive to find late.
3. Whatever you decide, record it in the registry, accepted or not.

Principles on this page are meant to last. Candidate cards under [`docs/backends/`](backends/) are dated evidence records, written in English only, and they expire.

## Positioning

ahelpa is the CLI one host agent uses to hand work to another agent. Three properties define it:

- **Persistent.** A helper is a tmux session plus a SQLite row. It outlives the caller, and `wait`, `check`, `send`, `resume` work from any later process.
- **Local.** No server, no account, no network service. State is SQLite, tmux, and named pipes on the machine ([architecture](architecture.md)).
- **File handoff.** The task goes in as a file; the result comes back as `summary.md` plus `artifacts/`; a sentinel line (`[AHELPA:DONE]` / `[AHELPA:NEED_HELP]`) says the turn is over. The host agent stays the conductor and decides whether to ship, using the evidence ahelpa collects.

It serves two of the three relationships a harness draws between agents: *subagent* (launch, wait, one report) and *teammate* (persistent, addressable, bounded peer mail inside a job). A *colleague* (another session nobody in the job launched) is visible in `status`, never controllable, and anything it says is information to weigh, not an instruction.

ahelpa is **not**:

- an orchestrator or workflow engine (the host LLM orchestrates; see [rejected designs](#rejected-designs));
- a model gateway (drivers pass `--model`; providers and keys stay in the upstream CLI's own configuration);
- a sandbox (`--safe` is a lower-permission posture where the upstream has one, not a security boundary; see [security](security.md));
- a chat workspace with a shared transcript, or an MCP server.

Sources: `README.md`, `docs/architecture.md`, `CONTEXT.md`, and the design proposal at `git show b87fe45:docs/proposals/2026-10-08-orchestration-lessons-clawwork-confer.md` (§6 declined designs, §9 positioning).

## Classify first

Most candidates end here. Put the candidate in exactly one row before anything else. Only the first row produces a driver.

| Layer | What it is | Outcome | Examples |
| --- | --- | --- | --- |
| **Helper backend** | An agent harness that does the work itself: reads files, edits, runs commands, talks to a model. | Driver candidate. Continue to the funnel. | `claude-code`, `codex`, `kimi`, Pi, `agy`, Vibe, Devin CLI, Grok Build; candidate OpenCode |
| **Host target** | The agent that *calls* ahelpa. It corresponds to a skill installation target, not a driver. The same agent can be both a host target and a helper backend. | Skill-install question, not a driver question. | Skill targets `codex`, `claude-code`, `kimi-code-cli` (all three are also helper backends) |
| **Model / gateway layer** | Sits below a driver: a provider endpoint, router, key broker, or a stateless model CLI. | It is configuration of an existing driver, never a new driver. | Kimi's `config.toml` providers, Pi's `provider/id` models, `gemini-api` |
| **Peer runtime** | An orchestration or management tool at the same layer as ahelpa. | **Reference, not rejection.** Learn from it, consider interop if useful, write no driver. | Raft, mngr, oar |
| **Wrapper / bridge** | A plugin or bridge someone built around a specific agent. | Evaluate the agent underneath, not the wrapper. | `raft-acp-bridge`, mngr's `mngr_antigravity` plugin |

Two checks resolve most disputes. *Does it do the work itself, or does it run other agents that do?* If the latter it is a peer runtime. *Would it sit below an existing driver, supplying models?* If so it is a gateway.

## The admission funnel

Cheapest checks first. Stop at the first failure and record where it stopped. Every gate carries a **because**, tied to an ahelpa primitive, so a later reader can tell when the gate no longer applies after the architecture changes.

### Step 1: Classification

Wrong layer → stop. Record the right layer in the registry.

### Step 2: Lifecycle and eligibility (five minutes, no code reading)

| Check | Because |
| --- | --- |
| Is the upstream still maintained (latest release, activity, announced deprecations)? | A driver tracks a moving TUI or protocol; an abandoned upstream makes it dead weight. |
| **Can the account type you will actually use still authenticate?** Read the upstream README banner and latest announcements, search for "individual accounts no longer supported/discontinued", and if possible attempt a sign-in with that account type on a scratch home directory. | Helpers run unattended on the user's own subscriptions. Code that is correct against a stub cannot prove the service still accepts the account (one third-party dispatcher's own AI-drafted issue says its first real Gemini CLI sign-in failed four months after the personal-account route closed, because every earlier check ran against source or a stub; a lead, see the [Gemini CLI card](backends/gemini-cli.md)). |
| Do the terms allow automated driving of the vendor's **official CLI**? (Not a third-party client or token proxy.) | ahelpa types into the real CLI in tmux; if the terms forbid automated use the integration is a liability for every user. |
| Does it run on macOS and Linux (x64, arm64)? | The runtime and installer support exactly those platforms. |

### Step 3: Hard gates

Each gate is a primitive ahelpa cannot work without. Failing one means no driver, or defer until upstream changes.

| Gate | Because |
| --- | --- |
| **Its own interactive TUI runs in tmux, takes keystrokes, and can be read from the pane.** | A session is a tmux session running the vendor's UI: the daemon captures its pane, `send-keys` delivers input, and `tmux attach` lets a person see and step in. Headless and RPC modes do not count ([how a helper is wired](#how-a-helper-is-wired)). |
| **Several turns in one session.** | `send`/`task` deliver follow-ups into the live pane. Without that, a helper degrades to process-per-delivery, which is [declined](#rejected-designs). Native resume is optional ([why](#how-a-helper-is-wired)). |
| **Unattended operation without editing global configuration** (proposal item A6). | Launch must not rewrite files such as the user's CLI settings: the blast radius would reach all of their own sessions. Hooks, permissions, and trust must be reachable by a launch flag, an environment variable, or a per-session file. Where trust must be persisted, it is a documented exception ([security](security.md)), not a default. |
| **Can read the task file, write the result directory, and print the sentinel.** | File handoff plus the sentinel are the only completion contract; ahelpa prefers files over parsing terminal output. |
| **Self-update cannot interrupt a running session.** Either a switch turns it off, or it provably waits for the next launch, or the driver can dismiss its dialog. | An update that replaces the binary or draws a blocking dialog mid-session breaks readiness detection and kills the persistent helper. The drivers in tree meet this three different ways (see the matrix); a background updater that replaces the binary is the worst case and must have a kill switch. |

### Step 4: Soft capabilities (decide the tier, not admission)

| Capability | Because |
| --- | --- |
| **Structured turn-end signal and input ownership** (a session-local hook or notify command). | Without it the daemon infers turn end from inactivity; 47 of 63 archived Claude `needs_attention` sessions had already written their summary without printing the sentinel (proposal A6). |
| `--model` and `--effort` flags. | `launch --model/--effort` and the role presets set them. Without them the helper uses its native defaults; that is allowed. |
| A lower-permission posture (`--safe`). | `--safe` is promised "where supported". Where the upstream has none, the driver must **refuse** the flag, as Pi does, rather than ignore it. |
| Session-scoped trust. | Persistent trust writes state outside the session (Codex and Kimi do, documented in [security](security.md)). Session-scoped trust avoids that. |
| Runtime model switching. | `ahelpa model` drives a running helper. Optional. |

Passing the funnel answers **can** it be integrated, not **should** it be. The second question is the owner's: which need does this cover that an existing driver does not? A second provider-neutral open harness next to Pi, for example, needs a reason beyond "it works".

## How a helper is wired

**Rule (owner decision, 2026-11-07): a helper is driven the way a person drives it, through its own interactive TUI in tmux.** ahelpa types with `send-keys` and reads the screen with `capture-pane`. Headless, print, RPC, stream-json and ACP modes are never a helper's transport, and no bridge program sits between tmux and the agent. An upstream whose TUI cannot be driven this way is declined and recorded in the registry. It is not bridged.

How it works:

- **Identity.** A helper is its ahelpa ID (`<prefix>-<12 hex>`), which is also the name of the tmux session ahelpa creates at launch. `send`, `interrupt`, `capture`, `attach` and `kill` need nothing else. The CLI's own conversation ID is optional: it only lets `resume` reopen a helper whose process is gone. That is mostly a finished helper continued for rework or a focused review (28 of 791 helpers in October and November 2026); a killed one is almost never reopened. A driver records it where the CLI shows it anyway (after the first submit, or on the exit screen after DONE), never presses keys or delays a kill to obtain it, and leaves out the four resume members when the CLI has none; `resume` then refuses (owner decision, 2026-11-08).
- **Input.** The task goes in as a file. The pane receives a short instruction through `send-keys` (`Please read and complete the task described in <path>`, plus how to signal). It names the sentinels inside a sentence, which is safe because a sentinel only counts alone on its line. `send` and `task` type follow-ups the same way.
- **Outcome.** The screen is the authority. A turn is over when the current turn's output shows `[AHELPA:DONE]` or `[AHELPA:NEED_HELP:tags]` after the last sign of work (`src/drivers/sentinels.ts`; Kimi's `detectOutcome` is the plain example). The daemon polls every 3 s, so a turn that prints its sentinel settles within one poll, or at once where a turn-end hook wakes it.
- **No sentinel.** When no sign of work appears for 4 timed polls (about 12 s; a refresh a turn-end hook woke early does not count; `IDLE_DEBOUNCE` in `src/daemon.ts`, chosen on 2026-06-24 without a measurement), the daemon nudges or marks the session `needs_attention`. A dialog the driver does not recognise ends the same way: a person is called. This is a fallback: a helper whose screen shows work has no time limit, and only a quiet screen counts toward these seconds. Do not shorten them to catch a silent stop sooner. A false alarm wakes the host for nothing and invites it to interrupt or kill work in progress, which costs far more than the seconds saved. Recognize a finished turn sooner through positive signals instead: the sentinel, and a turn-end hook where the CLI offers one per launch (owner decision, 2026-11-08).
- **Hooks speed things up but never decide.** Claude Code (a `--settings` file), Codex (`-c notify=[...]`), Pi (a one-file extension loaded with `-e`), Vibe (a `hooks.toml` in a folder passed with `--add-dir`) and agy (a `hooks.json` the same way) register a session-local turn-end hook that appends to `.ahelpa/<id>/turns.log` through the hidden `__turn-hook` command and wakes the daemon. It tells the daemon *when* a turn ended: a finished turn is read at once instead of at the next poll (on 2026-11-08 eight Codex helpers waited up to 5 s, about 2.3 s on average, from their hook to settlement before the hook woke the daemon; on 0.14.0 Pi, Vibe and agy turns that printed their signal settled 0.54 to 0.57 s after theirs), the no-sentinel case is shortened, and the event is tied to the right input. Vibe's and agy's events only wake the daemon: Vibe's payload names no input, and agy runs every `Stop` handler, so a project's or plugin's handler may still continue the turn after ahelpa's. It never says whether the work succeeded ("Hooks never imply success", [architecture](architecture.md)). A driver adds one where the CLI offers a turn-end hook that can be enabled per launch without touching the user's config (owner decision, 2026-11-08); the others rely on the screen alone.
- **What a driver knows, and nothing more.** The launch command (auto-update off, permission posture, session-only trust where possible); what the empty, ready composer looks like; what work looks like (spinner, timer, interrupt hint); which dialogs need a person (only session-scoped trust may be answered automatically); the interrupt key and the exit command; optionally, where the native resume id is printed and the resume command.
- **Lifecycle.** tmux owns the process. On DONE the daemon sends the exit command and records the native resume id if the exit screen prints one. `kill` ends the tmux session at once and presses no keys. `interrupt` stops one turn and keeps the session for `send` or `task`. At any time a person can run `tmux attach` and see the real UI.

### Why a terminal, not a bridge

- **A person can always see and step in.** `tmux attach` shows exactly what the agent shows: what it reads, runs and changes. A person can type to steer, press the CLI's interrupt key to stop one turn and keep the session, answer a dialog, or switch the model. In the bridge era, attaching showed state markers and, at the end, the final answer; a typed line became a queued task; one turn could not be stopped without ending the session (agy's SIGINT ends the whole process); and a headless agent's questions got empty answers (agy's `ask_question`), so the person never learned a question had been asked.
- **One judge for every helper.** The same sentinel, scoping, nudge, `send`, `wait` and `check` apply to all of them. Each bridge settled turns by its own rules and printed its own markers: a second judge per backend.
- **No process manager of our own.** tmux owns the process tree. Every bridge had to snapshot descendants, signal them, reap orphans by recorded identity, and in Pi's case hold a lock against concurrent writers. That code existed only because the agent had left the terminal.
- **Not cheaper to build.** With their bridges, the agy, Vibe and Pi drivers came to 433, 438 and 589 lines; Kimi's screen-only driver is 486 (2026-11-07, `wc -l` over `src/drivers/`).
- **The vendor's TUI is the surface the vendor supports for people.** It carries slash commands, model menus, approval and trust dialogs, and plugins, which headless modes drop. That is also part of why [ACP was rejected](#rejected-designs).

### Arguments that do not justify leaving the terminal

These were the case for bridges. Each was checked on 2026-11-07:

- *"The TUI changes between releases."* The input side, keystrokes, does not change. The sentinel is text the model prints, independent of the UI, so a UI change cannot turn unfinished work into DONE. At worst a sign of work or a new dialog goes unrecognised and the session is flagged for a person after about 12 s, or a launch fails visibly. Drivers turn auto-update off, so UI changes arrive only when the owner upgrades, and `doctor` plus the closure gate check the version.
- *"Structured events give an exact turn end."* The sentinel plus the screen already settle a turn within one poll. The no-sentinel case is bounded by the debounce, and a session-local hook can shorten it where the CLI offers one.
- *"The resume id is known before the first message."* While the helper lives, its ahelpa ID, the tmux session name, is all that `send`, `capture`, `attach` and `kill` need. The native id matters only for reopening a helper whose process is gone, mostly a finished one continued for rework or review. The exit after DONE prints it. `kill` keeps an ID that was already recorded (Kimi's after the first submit, or one a resumed helper inherited) and never fetches a missing one; the CLI's own history still lists the conversation.
- *"The vendor recommends headless mode for automation."* ahelpa does not run an unattended pipeline. It gives a host agent a colleague that a person can look over.

### How the drift happened

Recorded so it does not happen again:

- **2026-10-30.** Pi was added as an RPC bridge (commit `03598f7`) so that its host-facing contract matched an existing driver's. The commit records no comparison with Pi's own TUI.
- **2026-11-06.** This page was written with two wiring shapes and told readers to prefer the bridge over scraping, turning the Pi choice into a rule. The spike checklist asked about structured modes but never asked whether attaching would still show the agent.
- **2026-11-06.** agy was wired "in the pi shape", although its own spike had shown the TUI path worked (session-only trust, session hooks, sentinel survival); that path was kept only as a fallback. Vibe's card never evaluated Vibe's TUI.
- **2026-11-07.** The owner attached to a `gemini` helper, saw no progress, asked why three backends differed from Claude Code and Codex, and set the rule above. Pi, agy and Vibe were moved to their TUIs (see their cards).

The lesson: a choice made for one backend became a rule, and nobody restated the principle it traded away (`tmux attach` as the human escape hatch). A precedent is not a reason. Check a new driver against the principles on this page, not against the last driver written.

## The minimum acceptable driver

The floor is the [hard gates](#step-3-hard-gates) plus the 11 required members of `AgentDriver` (`src/drivers/types.ts`): `name`, `sessionPrefix`, `modelCatalog`, `buildLaunchCommand`, `prepareForTask`, `afterTaskSubmitted`, `switchModel`, `detectStatus`, `detectOutcome`, `detectActivity`, `gracefulExit`. The other twelve are optional: `turnHooks`, `prepareLaunchFiles`, `launchProfiles`, `checkReadiness`, `acceptsInput`, `acceptsInputAfterTurn`, `workingAfterTurn`, `interrupt`, and the four resume members, which go together (`resumeTokenAvailableAfterSubmit`, `buildResumeCommand`, `extractResumeToken`, `prepareForResume`).

The evidence that this floor is real is `kimi-code` (Kimi Code CLI): no turn hook, no `--effort`, no runtime model switch, and still a fully supported driver. Pi goes further and refuses `--safe`. So answer two questions separately:

- **Can it be integrated?** The hard gates.
- **At which tier?** Floor (gates only) → plus a structured turn-end signal → plus model/effort, a safe posture, and runtime switching. A missing soft capability lowers the tier; it never blocks admission.

## Driver capability matrix

Hand-written from `src/drivers/*.ts` and `skill/references/*.md` on 2026-11-06; the Pi, agy and Vibe columns were updated on 2026-11-07 for their TUI drivers, the `devin` column was added on 2026-11-19, and the `grok` column on 2026-12-18. The same columns are the scoring grid for a new candidate: a card's "Grid" section fills them in.

| | `claude` (Claude Code) | `codex` | `kimi-code` (Kimi Code) | `deepseek-pi` (Pi) | `gemini` (Antigravity) | `mistral` / `deepseek` (Vibe) | `devin` (Devin CLI) | `grok` (Grok Build) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Shape | TUI + hook | TUI + hook | TUI, no hook | TUI (fullscreen) + hook | TUI + wake-only hook | TUI + wake-only hook | TUI, no hook | TUI (`--minimal`), no hook |
| Resume token (`resumeTokenAvailableAfterSubmit`) | After exit only (captured while draining) | After exit only (captured while draining) | Right after the first submit (native `session_*` id) | After exit only: `pi --session <uuid>` in the `/quit` exit hint (captured while draining) | After exit only: `agy --conversation=<id>` printed on exit (captured while draining); an unknown id fails the resume | After exit only: `vibe --resume <8 hex>` printed on exit (captured while draining); full UUIDs from bridge-era records still resume | After exit only: `devin -r <name>` on the exit screen (captured while draining); an unknown name silently opens a new conversation, so resume requires earlier turns on screen | After exit only: `grok --minimal --resume <uuid>` on the exit screen (captured while draining); an unknown UUID exits with an error |
| Turn-end signal | Hooks via `--settings` session file: `UserPromptSubmit`, `Stop`, `StopFailure` | Per-invocation `-c notify=[...]` override (`agent-turn-complete`) | None; inactivity heuristics plus sentinel | Session extension (`-e .ahelpa/<id>/pi-turn-hook.mjs`) forwards `agent_settled`; the sentinel must be the transcript's last line with no spinner | `Stop` hook in a session `--add-dir` root (`.agents/hooks.json`) wakes the daemon (another Stop handler may continue the turn, so it never decides); sentinel in the current turn with no spinner or background task after it, else inactivity | `post_agent` hook in a session `--add-dir` root wakes the daemon (names no input, never decides); sentinel in the latest turn after its last spinner line, else inactivity | None; sentinel after the latest task echo with no `(esc twice to interrupt)` status line, else inactivity | None; sentinel after the latest `❯` echo with no spinner on the status line, else inactivity |
| `--safe` means | Omits `--dangerously-skip-permissions`; native approvals remain; `--add-dir` for a result dir outside the project | `-s workspace-write -a never` (+ `--add-dir`) | `--yolo` instead of `--auto` (risky actions still ask); not a sandbox | Refused | Refused | Refused | Refused | Refused |
| Trust persisted | Not managed by the driver; the user must run `claude` in the project once or launch fails fast | Yes: answering "Folder access" (0.163+) writes the repository root as trusted in Codex's config; the hooks-trust prompt is declined with Escape | Yes: "Trust and continue" is selected in both modes and persisted by Kimi | No: `--approve` trusts project files for this run only | No: `--settings '{"trustedWorkspaces":[…]}'` trusts for this session only | No: `--trust` for this invocation only | No: `--respect-workspace-trust false` for this run only | No: `GROK_FOLDER_TRUST=0` for this process only |
| Self-update | Not suppressed by the driver (upstream behavior not verified here) | Update dialog dismissed with "Skip"; not suppressed | `KIMI_CODE_NO_AUTO_UPDATE=1` | `--offline` skips Pi's startup update and catalog checks | `AGY_CLI_DISABLE_AUTO_UPDATE=true` (1.5.2 honours only lowercase `true`; `1` still starts the updater) | `VIBE_ENABLE_AUTO_UPDATE=false`, `VIBE_ENABLE_UPDATE_CHECKS=false` | Not suppressed: `auto_update` lives only in the user config; documented to take effect at the next launch | `GROK_DISABLE_AUTOUPDATER=1` for the helper process |
| Model / effort | `--model`, `--effort` at launch; runtime switch via the model menu | `--model`, `-c model_reasoning_effort=`; runtime switch via the model menu | `--model <config.toml alias>` only; no effort; no runtime switch | `--model provider/id`, `--effort` passed as `--thinking`; launch fails unless the footer shows the requested model and level (Pi clamps silently); no runtime switch | Default `--model gemini-4-neon --effort medium`, alternative `--model gemini-4-carbon`; a suffixed id (`gemini-4-neon-high`) needs a matching `--effort`; no runtime switch | Session agent TOML written by the pane before `vibe` starts: defaults respectively to `mistral-5-flash` / `max` and `deepseek-v4-1-flash-1017` / `high`; no runtime switch | `--model <family>-<effort>`: default `swe-2-flash` / `medium` (`swe-2-flash-medium`, the Free plan's only model); a suffixed ID needs a matching `--effort`; no runtime switch | `GROK_CONFIG` overlay sets the session's defaults (`--model` would save the user's default); default `grok-4.7` / `high`; checked against the footer; no runtime switch |
| Last verified upstream | No pin recorded; `doctor` reports the installed version | 0.163+ (Folder access); capacity phrase seen on 0.154; update dialog formats ≤0.15x and 0.160; gate passed on 0.179.0 (2026-12-22) | Kimi Code 2.x (`--auto` needs it) | ≥ 1.4.0 accepted; TUI tested on 1.5.0 (2026-11-07), gate passed on 1.11.0 (2026-12-22) | ≥ 1.5.2 accepted; TUI tested on 1.5.3 (2026-11-07), gate passed on 1.6.2 (2026-12-22) | Launch and first task on 3.2.7 (2026-12-22); full gate last passed on 3.1.1 (2026-12-10) | 3000.18.2 (2026-12-22) | 1.0.116 (2026-12-22) |

ponytail: hand-written, so it will drift from the code; generate it from `AgentDriver` when drift actually causes trouble.

## Spike checklist

Run this against any candidate that cleared funnel steps 1-2, in a scratch directory and a scratch home. These are the seven questions asked of agy, generalized. Record each answer with the command, the upstream version, and the date.

> Side effects first: running an agent binary can change the machine. agy's background updater can replace the installed binary even when you only run `agy models` (reported on 1.1.22 by a third party; on 1.5.2 a run with the switch set to `1` still started the updater, since only lowercase `true` works). Prefer `--help` and `--version`, and set the update kill switch before running anything else.

1. **Login and first-run onboarding in tmux.** Can sign-in be completed inside a pane? Where is the credential stored (file or system keyring; a headless user may lack a keyring)? Which account type works? What first-run screens (themes, tips, trust, telemetry consent) appear, and does each have a key that dismisses it?
2. **Self-update.** What triggers it (foreground check or detached background updater), what does it replace, and what disables it (flag, env var, config)? Can the version be pinned?
3. **Resume id (optional).** Does the CLI have one? When is it generated (launch, first submit, exit), where is it read from (pane, file, API), and can it be assigned in advance? Does resume compose with the posture, model, and effort flags? A CLI without native resume can still be admitted.
4. **What prompts remain after skip-permissions.** With the upstream's skip/approve-all flag on, which dialogs still appear (folder trust, hooks trust, MCP approval, tool-specific "dangerous" confirmations, update, onboarding), and which can be answered by keystrokes?
5. **Session-scoped hooks and settings.** Can hooks, permissions, and trust be registered for one session only (flag, environment variable, per-session file)? If the only route is a global file, the A6 gate fails. How does a session file merge with the user's own?
6. **Does the sentinel survive rendering?** Make the agent print `[AHELPA:DONE]` through the real TUI and capture it with `tmux capture-pane` at narrow and wide widths: wrapping, markdown rendering, panels, color codes, scrollback. Also check whether the agent echoes the task text (a quoted sentinel is a false positive).
7. **Quiet stretches, interrupt and exit.** While a turn works, what is the longest stretch with no change at all on the captured screen (waiting on the API, for example)? The no-sentinel debounce must be longer. Which key stops one turn, and does the session survive it? Which command exits cleanly, and does the exit screen print the native resume id? Does the CLI offer a turn-end hook that can be enabled per launch without touching the user's config?

The spike decides whether the TUI can be driven at all (if not, the candidate is declined, not bridged) and at which tier. The answers go into the candidate's card.

## After the spike

1. **Implement.** `src/drivers/<name>.ts`, registration in `src/drivers/registry.ts`, tests with synthetic pane fixtures, and every other place a driver is enumerated (see [Adding a driver](development.md#adding-a-driver)).
2. **Closure gate.** Add a scenario to `bun run closure:gate`. Metered or paid backends run only when an `AHELPA_GATE_<NAME>=1` switch is set. The gate must show `wait`/`check` observing state and `kill` reclaiming the session; where the driver supports resume, also native resume with context continuity.
3. **Onboarding observation.** Record the dated configuration and evidence boundary, observed working style, provisional delegation choices, and an acceptance table stating what each exercise does **not** establish.
4. **Profile.** Add the helper to `skill/references/profiles.md` (best at / watch for / give it / runtime quirks, plus an observation status) and a `skill/references/<name>.md` setup page. Default-dispatch decisions follow the profile, not the other way around.

### Retiring a backend

Retiring default dispatch and removing a driver are separate decisions. Document the owner’s choice and update the registry on the same day. When removing a driver, keep legacy records inspectable and reclaimable, and reject new work through the removed harness explicitly.

## Rejected designs

These came out of the 2026-10-08 design proposal (ahelpa v0.9.0, §6) and still hold. They are listed here so a grep finds them. Read the reason before proposing one again.

| Design | Why it stays out |
| --- | --- |
| **An MCP server surface** | Hosts already shell out and the skill docs drive usage; `wait` can block for several minutes, which fits a CLI call. An MCP surface costs schema refresh and argument migration on every upgrade across every host. If one is ever wanted, generate it from `src/command-contract.ts` as a thin wrapper, never as a second contract. |
| **A workflow engine or team-file runner** | The host LLM is the conductor and must stay the one that reads evidence and decides to ship. A conductor that only summarizes performer claims is not enough: archived self-reports and independent reviews disagreed too often. Task-file templates are the zero-runtime alternative. |
| **Full permission as the only posture** | A tool that always runs with full permission never blocks, at the price of no lower posture. ahelpa launches with full local permissions by default (stated plainly in [security](security.md)), but keeps `--safe` wherever the upstream has a lower posture, and a driver without one refuses the flag. |
| **One process per delivery, no persistence** | It removes the daemon at the price of losing everything in flight. tmux plus SQLite means no in-flight work is lost when any ahelpa process dies. |
| **A shared transcript or an unbounded agent-to-agent loop** | Only the host relays. `--after` stays a host-chosen pointer to files. The bounded alternative is job-scoped, budgeted, file-based peer mail, which grants no control and cannot reassign work. |
| **ACP as the transport** | Wrong bet for four reasons: (1) Confer, the MCP tool that runs nine agents, does not depend on ACP for Claude or Codex either: it uses in-process bridges to the vendors' own official interfaces; (2) there is no first-party ACP for Claude Code or Codex, only their own structured interfaces, and a third-party adapter lags a fast-moving CLI; (3) CLI-only features are lost (slash commands, model menus, approval and trust dialogs, plugin triggers, `tmux attach`); (4) ACP is a stdio session, so whatever holds the client end becomes the process whose death loses the session, while ahelpa's design exists to have no such process. The incremental step that captured most of the value is the structured turn-end hook. A per-upstream bridge over the vendor's own structured mode is rejected as well; see the next row. |
| **A headless or structured bridge (print, RPC, stream-json) as a helper's transport** | Used for Pi, agy and Vibe from 2026-10-30 to 2026-11-07, then removed. A person who attached saw no progress, could not steer or stop a single turn, and never saw the agent's questions. Each bridge was its own turn judge and its own process manager, and it cost as much code as a screen-reading driver. See [why a terminal, not a bridge](#why-a-terminal-not-a-bridge) and [how the drift happened](#how-the-drift-happened). |

## Evidence rules

Principles last; cards expire. Keep them apart: principles live on this page, dated facts live in cards and the registry.

- **Source priority.** (1) The local binary: `--help`, `--version`, changelog, embedded docs, and where harmless its strings. (2) The official repository and its changelog. (3) Official documentation. (4) Third-party writing. Web "migration guides" sometimes contain commands that do not exist, and an AI-drafted issue in someone else's repository is a lead, not evidence; label such facts as third-party.
- **Date and version every fact.** Write `(2026-11-06, agy 1.5.2, local --help)`, not "agy supports X". Upstream CLIs change weekly.
- **Unverified means unverified.** If you did not check it, write `Unverified` and say what you tried. Never fill a gap with a plausible guess.
- **Mind the side effects of checking.** See the note above the spike checklist.
- **Say where a verdict stopped.** The registry records the funnel step, so a later reader knows which facts were never examined.

### Card format

Cards live in `docs/backends/<name>.md`, English only (an exception to the bilingual rule in `AGENTS.md`: they are dated agent-facing evidence, not a user guide). Each card must answer on its own: what it is, which layer, which funnel step it stopped at, the verdict, and when to re-evaluate. Headings, in order: header lines (Evaluated, Class, Verdict, Stopped at, Version seen, Re-evaluate when), What it is, Facts (dated, sourced), Grid (the matrix columns), Unverified, Why this verdict, History. Update a card in place when you re-evaluate, add a History line, and update its registry row.

## Candidate registry

Updated 2026-12-22. Public helper types need not match harness names: Vibe serves `mistral` and `deepseek` (Mistral subscription); Pi serves `deepseek-pi` (configure DeepSeek in CC-Switch and sync to Pi first), and `glm`, `kimi` (Kimi K3.1 Pro) and `minimax` (MiniMax M4) through the OpenCode Go plan and the local magpie gateway. Kimi Code CLI serves `kimi-code`; it held the name `kimi` until 2026-11-22. Nicknames and harness IDs are disclosed in the [name directory](../skill/references/names.md); only harness IDs are stored in the database. "Stopped at" is the last funnel step the candidate was examined at; a step marked docs-only was read in upstream documentation and not run.

| Candidate | Layer | Status | Stopped at | Card |
| --- | --- | --- | --- | --- |
| `claude` (Claude Code) | Helper backend; also host target | Integrated | n/a | `skill/references/claude-code.md`, [profiles](../skill/references/profiles.md) |
| `codex` | Helper backend; also host target | Integrated | n/a | `skill/references/codex.md`, [profiles](../skill/references/profiles.md) |
| `kimi-code` (Kimi Code CLI, harness ID `kimi`; public name `kimi` until 2026-11-22) | Helper backend; also host target | Integrated | n/a | `skill/references/kimi.md`, [profiles](../skill/references/profiles.md) |
| `deepseek-pi` (Pi) | Helper backend | Integrated; official DeepSeek API backup for `deepseek`; CC-Switch sync required. Driven through its TUI since 2026-11-07 (RPC bridge 2026-10-30 to 2026-11-07) | n/a | [pi](backends/pi.md), `skill/references/pi.md` |
| `glm` (Pi) | Model / gateway layer on the existing Pi driver, not a separate backend | Integrated (2026-11-18); the OpenCode Go plan through the local magpie gateway, default `magpie/opencode-go/glm-5.3` / `high`; same driver and limits as `deepseek-pi` | n/a | [pi](backends/pi.md), `skill/references/pi.md` |
| `kimi` (Pi) | Model / gateway layer on the existing Pi driver, not a separate backend | Integrated (2026-11-22); Kimi K3.1 Pro through the OpenCode Go plan and the local magpie gateway, default `magpie/opencode-go/kimi-k3.1-pro` / `high` since 2026-12-22 (Kimi K3 through Tokener before); same driver and limits as `deepseek-pi` | n/a | [pi](backends/pi.md), `skill/references/pi.md` |
| `minimax` (Pi) | Model / gateway layer on the existing Pi driver, not a separate backend | Integrated (2026-12-06); MiniMax M4 through the OpenCode Go plan and the local magpie gateway, default `magpie/opencode-go/minimax-m4` / `high` since 2026-12-22 (Tokener models by `--model`); same driver and limits as `deepseek-pi` | n/a | [pi](backends/pi.md), `skill/references/pi.md` |
| `dsh` | Helper backend | **Removed (2026-11-06)** by the author: too many flourishes; mediocre CLI friendliness | Removed | Legacy records remain inspectable and reclaimable; no new work or resume |
| Gemini CLI | Helper backend | **Declined (2026-11-06)**: personal accounts are no longer served | Step 2 | [gemini-cli](backends/gemini-cli.md) |
| `gemini` (Antigravity CLI) | Helper backend | Integrated (2026-11-06); driven through its TUI since 2026-11-07 (stream-json bridge for one day before that); default `gemini-4-neon` / `medium` (`gemini-4-argon` until 2026-11-19); `gemini-4-carbon` as the alternative (2026-12-07) | n/a | [agy](backends/agy.md), `skill/references/agy.md` |
| `mistral` / `deepseek` (Mistral Vibe CLI) | Helper backend | Integrated (2026-11-06); driven through its TUI since 2026-11-07 (headless bridge before that); defaults respectively to `mistral-5-flash` / `max` and `deepseek-v4-1-flash-1017` / `high` | n/a | [vibe](backends/vibe.md), `skill/references/vibe.md` |
| `devin` (Devin CLI) | Helper backend | Integrated (2026-11-19) as a low-priority option; driven through its TUI; default `swe-2-flash` / `medium`, the Free plan's only model (Cognition's post said free through 2026-11-30; the Free plan still ran it on 2026-12-10, though `devin models` now shows list prices); kill mid-turn only after `interrupt` | n/a | [devin](backends/devin.md), `skill/references/devin.md` |
| `grok` (Grok Build) | Helper backend | Integrated (2026-12-18); driven through its TUI in the minimal view; default `grok-4.7` / `high` through a grok.com sign-in, on the subscription's weekly pool | n/a | [grok](backends/grok.md), `skill/references/grok.md` |
| OpenCode | Helper backend | **Candidate**: passes steps 1-2; steps 3-4 read from docs only, not spiked | Step 4, docs-only | [opencode](backends/opencode.md) |
| dimAgent | Helper backend (CLI) inside a wider product family | **Deferred (2026-11-06)**: two CLIs in flux, one still alpha | Step 2 | [dimagent](backends/dimagent.md) |
| Raft (formerly Slock) | Peer runtime | **Reference**; no driver | Step 1 | [raft](backends/raft.md) |
| mngr | Peer runtime | **Reference**; no driver | Step 1 | [mngr](backends/mngr.md) |
