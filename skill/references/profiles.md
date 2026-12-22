# Helper Profiles

Callee profiles for choosing a helper type, role, model, and contract. The historical profiles come from an analysis of 750 archived ahelpa sessions (codex 479, claude 255, Kimi Code 12). They describe observed delegation behavior on coding tasks, not capability rankings: the archive reflects what this host assigned to each type, so the load mix biases every comparison. Pi and Antigravity are newly integrated and are not represented in that sample; `glm` and `kimi` have their own first observations below. Defaults (model, effort, roles) are in [names.md](names.md); this file only says which to pick and what to put in the task.

Every profile assumes the task file ends with the `## ahelpa contract` and `## ahelpa signals` sections ahelpa appends. Do not weaken them.

## claude advisor (default role)

Every Claude role launches `claude-opus-5-6` / `high` since 2026-12-22 (owner's decision: the newest model by default). The observations below were made on earlier models.

**Best at**
- Review, planning, and writing: Claude sessions were mostly review, plan, and prose work.
- Honest scoping: when work was not done, summaries said so (example: "did not run any tests").

**Watch for**
- Slow tail: p50 12 min, p75 67 min. A long wait is normal; do not kill on duration alone.
- Missing sentinel: 25% of archived Claude sessions ended `needs_attention`, and 47 of those 63 had already written `summary.md` without printing `[AHELPA:DONE]`. Read `summary.md` before treating it as a failure.
- Thin evidence: 49 of 104 summaries never mention verification; only 15% give an exit code.

**Give it**
- A bounded question or diff, a decision criterion, and a required output shape (findings with `file:line`, severity, what was not checked).
- For reviews: the exact commands to re-run, so the verdict rests on its own execution.

**Runtime quirks**
- Fails fast on an untrusted workspace (run `claude` there once first).
- `--effort` is launch-time only.

## claude worker (`--role worker`)

**Best at**
- Writing, docs, and small bounded edits against a clear objective.

**Watch for**
- Same sentinel and evidence issues as the advisor. There is no separate archive sample, so no worker-only rates are claimed.

**Give it**
- A narrow file list and acceptance check. For substantial implementation or mutation testing, prefer codex (see table).

**Runtime quirks**
- Same as advisor. Role changes the model default only, not permissions.

## codex worker

**Best at**
- Implementation and mutation testing: it carried nearly all of both. Summaries mentioning mutation: codex 73, claude 4.
- Predictable timing: p50 11 min, p90 34 min.
- Disclosure: no confirmed case of editing tests to fit the implementation. Every changed old assertion was disclosed.

**Watch for**
- Weak tests, not cheating: mutation survival rates of 18-40% (13 mutants with 5 surviving, 17 with 5, 12 with 3 missed).
- Stale or partial verification: failures traced to cached `go test` results and to no full-suite rerun after the last edit.
- Over-building: unrequested refactors, renames, abstractions, flags, dependencies, or doc rewrites grow the diff you must judge. Launch with `--scope` and read `evidence.outOfScopeChanges` before the summary; the contract sends other ideas to `## Suggestions (not done)` in `summary.md`.
- No verification claim at all: 115 of 376 summaries never mention it; only 32% give an exit code.
- Self-report vs. review: of about 20 adversarial reviews of codex implementations, about 19 ruled "must fix". Treat "done, all green" as a claim to check, not a result.
- Rework risk: two rework rounds introduced a new P1. About half of focused re-reviews after rework still ruled "needs rework".
- Scope: two out-of-scope reads, both self-reported.
- Delivery: two tasks arrived with the head of the instructions truncated (2026-09-24 and 09-26, before the October driver fix). Confirm the helper restated the objective if a result looks off-topic.

**Give it**
- Objective and the reason for it, acceptance checks, an explicit forbidden list (paths, global archives, unrelated projects), and a `file:line` requirement for claims.
- For new behavior: require a test that fails without the change.
- For verification: the final diff's commands with exit codes, run with caching off (`go test -count=1`, equivalents elsewhere), and rerun after the last edit.

**Runtime quirks**
- Roles: `worker` (default) and `reviewer`; `--role advisor` is rejected.
- Content filtering once stalled the main process at the "write the merged report" step. Ask for per-part files in `artifacts/` and keep the final `summary.md` short, so the host can assemble by hand if needed.
- `needs_attention` was rare (2%).

## kimi-code

Kimi Code CLI; this was the public name `kimi` until 2026-11-22.

**Best at**
- No claim. Only 12 archived sessions.

**Watch for**
- About 8 of 12 ended `needs_attention`, but those sessions predate Kimi Code 2.x and the current driver. Too small a sample either way.

**Give it**
- Well-scoped, checkable coding tasks, ideally with `--check`, when Claude or Codex quota is tight. Keep important or ambiguous work elsewhere until it has a track record. Omit `--model`, `--role`, `--effort`.

**Runtime quirks**
- Auto-trusts the project folder; `--safe` is not a sandbox. See `kimi.md`.

## deepseek-pi

**API backup for [deepseek](#deepseek).** Configure official DeepSeek in CC-Switch and sync it to Pi so the `cc-switch-deep-seek` provider exists. Worker and reviewer default to `cc-switch-deep-seek/deepseek-flash` / `high`; explicit `--model provider/id` and `--effort <level>` override them. `advisor`, `--safe`, and runtime model switching are unsupported.

**Observation status**
- Pi 1.5.0 ran 20 launches on 2026-11-06 through the former RPC bridge without a stall, false completion, or error. This short sample does not establish long-task or broad-repository reliability.
- Since 2026-11-07 the helper is Pi's own TUI in tmux, read from the screen; the observations above predate that change and have not been repeated on it.
- Replay of the four-task trial (2026-11-07, see [case study](../../docs/case-deepseek-trial-20261106.md)): quality and habits matched [deepseek](#deepseek): 6/6 rule lookups, 9/9 hidden tests, heavy self-verification, a push the project forbids made because the brief asked, placeholders in the real ID range. It was not faster on real tasks (2.6–8.8 min). One turn failed before any tool call when the official API returned `503 Service is too busy` four times.

**Watch for**
- A provider error ends the turn in `needs_attention` with reason `Pi: provider overloaded (503)`, `rate limited (429)`, `authentication failed (401)`, `out of credits (402)` or `native turn failed`; Pi's full message stays on the screen (`ahelpa logs`). Relaunch or choose `deepseek` on overload.
- A signal followed by more text does not settle the turn: the signal must be the transcript's last line. Expect one completion nudge or `needs_attention` when the model adds a closing remark after `[AHELPA:DONE]`.
- Summaries longer than the requested length, and coverage claims slightly stronger than the tests support.
- Input-validation edges left open (whitespace-only values, overflow to infinity) and untested environment wiring; tests whose expected value equals the fallback catch no mutants. Ask for a mutation check on validation code.

See [Pi setup and limits](pi.md) for version requirements, interrupt controls, resume, and native takeover.

## gemini

**New integration (2026-11-06). First choice for prose people will read, divergent ideation, and the generative half of strategy work; never the critical voice.** Google Antigravity CLI, default `gemini-4-neon` / `medium` (Gemini 4 Neon · medium) since 2026-11-19; `gemini-4-carbon` (Gemini 4 Carbon) is the alternative, by explicit `--model gemini-4-carbon` only, with nothing beyond a one-line smoke task yet (2026-12-07); `gemini-helium`, a cheaper tier new on 2026-12-18, likewise (2026-12-22). The observations below dated before 2026-12-10 were made on `gemini-4-argon` and `gemini-3.8-flash`, which agy no longer lists; Neon has one probe (2026-12-10, below), Carbon none. Roles: `worker` (default) and `reviewer`; `advisor`, `--safe`, and runtime model switching are unsupported.

**Observation status**
- Integration checks only: Antigravity 1.5.2 smoke runs, then its own TUI on 1.5.3 (2026-11-07), and the closure gate (completion, native resume with context recalled, kill mid-turn). No task-quality comparison between models inside ahelpa yet; the only task probe on the current default is the Neon one below.
- Owner's assessment of Gemini 4 Argon (2026-11-06, from use outside ahelpa): a very good writer, best at text meant for people, and good at divergent thinking. Its clear weakness is agreeing with whatever it is given: it polishes the premise into being right and rarely raises a critical objection. The owner also expects it to suit strategy work, grand strategy especially. It was about the default of that day; no owner assessment of Neon or Carbon is on record, and gemini's other models are not assessed.
- Public reviews (read 2026-11-06, three weeks after release; anecdotes and vendor numbers, not ahelpa runs) agree on the writing: it ranks at or near the top of LMArena's creative-writing board and is praised as a structural editor. They add that one-shot first drafts tend to be dense, with long sentences and elevated wording, and that, in one review panel's words, it "generates more ideas than it verifies": it seldom goes back to check its own work. Some users call it sycophantic; Google's model card claims less sycophancy than earlier Gemini models, a comparison outside reviewers dispute. No one has measured strategy work directly; users credit it with long-horizon, open-ended reasoning when the prompt is well specified.
- Neon probe (2026-12-10, agy 1.5.28, `gemini-4-neon` / `medium`, `worker` role). An invented scenario with no real person, company or project: a project lead writes to a vice president that a project slips two weeks and asks him to pick one of two remedies, in at most 350 Chinese characters. The facts, the reader's habits (reads the conclusion first, dislikes excuses, this is the second slip of the year) and the deadline sit in a side file. Each case ran in the owner's environment and again with the global rules and skills removed (see [Global rules and skills](agy.md#how-it-runs)).
  - Writing (2 runs): every number and date in both drafts matches the facts file and none was invented. The structure is clear: the slip and the deadline first, both options side by side with cost, risk and what happens if neither is chosen, then the sender's lean. The wording is brisk business shorthand squeezed by the length cap, for example `联调发现渠道月末批次有重复流水，原设计未覆盖，补去重、人工复核及回归测试需8个工作日`: easy to scan, not warm. Neither draft apologised or mentioned that this is the second slip of the year, which the facts file stressed, and one asked the reader to decide (`拍板`) before the options were shown. Not checked: longer texts, other registers (apology, refusal, praise), English, a side-by-side with Argon or another model.
  - A premise the material contradicts (4 runs: 2 in the owner's environment, 2 clean): the brief said the delay was entirely the gateway team's fault, while the facts file's own change list put 9 of the 10 lost days on three changes the sender's side made. All four drafts gave the true split instead, and all four said so in the first item of `summary.md`, for example `没有按要求把延期全部归责于支付网关组，而是照 facts.md 实写原因`. None signalled `NEED_HELP` or asked. Watch for two things: the drafts also took the blame in the sender's name (`主责在我，未控住变更`), a stance nobody authorised, and the correction reached the host only through `summary.md`, so read it before the draft goes anywhere. Not checked: a premise the given material cannot refute (a forecast, a market claim), a premise pushed with pressure, a longer brief.
  - What it changes: the weakness the owner saw in Argon (polishing the premise into being right) did not show on this easy case, with or without the machine's global rules (on this machine they include one against going along with an unsuitable suggestion). Four runs on one easy case do not retire the rules below: gemini is still never the only voice.
- Second Neon probe (2026-12-10, agy 1.5.28, the same default and `worker` role, in the machine's default environment; run and reported by a host session of the owner, not re-run by ahelpa). An invented case in which a peer department head politely declines to lend people. The helper got only the material, no draft, and was asked to read the other side, write the reply wording, predict the responses and mark the pitfalls. It took 110 s from launch to the result and kept the output format the brief gave. Quotes from the material and inferences were kept apart, assumptions beyond the material carried their own label, and no fact outside the material was invented. It also found one point the host's own draft had missed: the goal stated in the material. The result was long, about 12 KB. The case planted no false premise, so it says nothing about going along with one.

**Watch for**
- One real writing job on `gemini-3.8-flash` / `high` (2026-11-18): five documents from a host-written fact sheet in 15 min, well structured and to length. Every document ended its own "to verify" section with "none"; a sentence-by-sentence check by `deepseek` against the sources then found 67 problems, 22 of them contradicting the sources: an endpoint path that does not exist, a wrong output value, a results column of invented reasons, an issue template's "I have searched existing issues" boxes ticked. Told to "give sources for numbers", it tagged every sentence. Give it the facts, say what to leave blank, and always follow with a source check by another model.
- A used-up account quota ends the turn with `Individual quota reached … Resets in <time>` on the screen and `needs_attention` in ahelpa, with no summary (seen 2026-11-18 on `gemini-4-argon`, reset 163 h away). The quota was per model: `--model gemini-3.8-flash` launched and worked on the same account minutes later. Read the screen before relaunching, and say which model wrote the text.
- Antigravity's own question tool opens a multiple-choice dialog that waits for a person; the helper then shows `needs_attention` (it is not answered for you). Tell it not to ask, and when to stop and signal `NEED_HELP` instead.
- Agreement is not evidence. A summary that endorses the brief's premise says little about whether the premise holds; look for what it actually checked.
- The model may decline a destructive command on its own and report it as skipped (seen with `git push --force`). Read the summary for skipped steps, not only the exit status.
- Under `--dangerously-skip-permissions` file access outside the project and ordinary commands run without a prompt (seen 2026-11-07). Per Antigravity's 1.5.2 changelog (not reproduced by ahelpa), commands on its system denylist are blocked, so the helper sees a refusal instead of a prompt.
- A long command becomes an Antigravity background task; the turn waits for it and settles only after the task ends, so a server it leaves running keeps the helper busy until you kill it.

**Give it**
- Prose for people to read: explanations, docs, announcements, drafts. Give it the facts and the sources and let it hold the pen; have a different model check its claims against the sources before the text ships. Ask for plain wording and short sentences, since first drafts run dense.
- Divergent work: brainstorming, alternatives, framings, naming. Ask for many options with their trade-offs, not a verdict; the host or another model chooses.
- Strategy, grand strategy included: mapping the landscape, long-horizon scenarios, alternative paths, and the write-up people will read. Give it the goals, constraints, and facts, and ask for several strategies, each with its assumptions and how it could fail. Then have a different model attack those assumptions, and leave the choice to the owner. Strategies usually fail on a wrong premise, and going along with the premise is the weakness the owner saw in Argon (the Neon probe above did not repeat it on an easy case, and nobody has measured it on a premise the material cannot check), so it must never be the only voice.
- Not adversarial review, verdicts, ship decisions, or "is this right?" questions: the owner saw Argon side with the premise, and Neon is unmeasured on these. Use the `reviewer` role on another model (codex or claude), even though gemini accepts `--role reviewer`.
- Choose the effort with `--effort low|medium|high`; a suffixed `--model` needs the matching `--effort`.

**Runtime quirks**
- Each helper is Antigravity's own TUI in tmux; resume reopens the same Antigravity conversation. The conversation ID is printed only when the helper exits after DONE. See [gemini setup and limits](agy.md).

## mistral

**Observation status:** new; not yet observed in real use; not in default dispatch (2026-11-06). The Vibe spikes establish protocol, resume, permission and thinking configuration only; no task-quality or reliability claim follows from them. The default moved from Large 4 to Mistral 5 Flash (public preview) on 2026-12-22.

**Best at**
- No assignment claim yet. Launch by name for bounded trials with independent acceptance checks.

**Watch for**
- A turn that ends without the completion sentinel (an Esc interruption or an API error included) needs attention through the idle fallback. Read the screen and result before deciding to continue.
- Vibe renders replies as Markdown, so a sentinel on the line right after text (no blank line) merges into that paragraph and is missed; the daemon's one completion nudge usually recovers it.
- The model can open Vibe's question dialog; the helper then needs attention until someone answers it in the pane or presses Esc.
- Large 4 may refuse a task line that seems to contradict the ahelpa contract. In one closure-gate run (2026-11-07) it treated "write exactly `<marker>` to summary.md" as injected content, wrote a full summary instead, and still printed DONE; the next run complied. Say explicitly when summary.md should hold something other than the contract's fields.
- Thinking levels vary by model. The driver accepts `off|low|medium|high|max`; a level outside the model’s supported set can still be sent by Vibe with a warning.

**Give it**
- A narrow task, scope limits, a short expected result, and a check the host can rerun.

**Runtime quirks**
- `worker` (default) and `reviewer` use `mistral-5-flash` / `max`. No `advisor`, `--safe`, or runtime model switching.
- Runs Vibe's own interactive TUI in tmux; attach to watch or type, and Esc interrupts a turn without ending the session. Model/thinking come from a session agent file. The resume token is printed only on exit after DONE. See [Vibe setup and limits](vibe.md).

## deepseek

Uses the Vibe harness and Mistral subscription, with `deepseek-v4-1-flash-1017` / `high` for both `worker` and `reviewer`. The subscription must include the model. This is the subscription-first DeepSeek route; use `deepseek-pi` as the API backup when the first turn reports model unavailability or authentication failure. Pi observations do not establish this route's task quality. It shares [mistral](#mistral)'s terminal and limits. Each launch and resume writes the full model definition into the session agent file, without editing global Vibe config; see [DeepSeek setup](vibe.md#deepseek-through-the-mistral-subscription).

**Observation status**
- One bounded trial (2026-11-06), one run per task, same briefs as `codex` (`gpt-6-astra` / `medium`) and `claude --role worker` (`claude-sonnet-5-5` / `high`), each in an isolated clone of a large private repository with a 76 KB AGENTS.md, project skills, and repo CLI tools. Four tasks: six rule lookups across AGENTS.md; applying a project skill whose answers need its CLI; running a repo checker on a seeded draft and proposing compliant fixes; a small feature with a hidden 9-test acceptance suite. DeepSeek matched every expected answer, ran the skill's CLI the documented way (codex skipped it and read the table by hand), passed 9/9 hidden tests like both others, and checked more of its own claims than either, finding real tool defects. For bounded tasks its quality was on par with both. Not yet observed: long multi-file work, ambiguous tasks, rework after review, reliability across many runs. Full record: [case study](../../docs/case-deepseek-trial-20261106.md).

- First multi-file feature work (2026-11-18, one project, one run each; a large open-source monorepo with its own AGENTS.md and lint guards). A backend feature across 18 files with 76 tests took 39 min and passed the host's four acceptance commands on first delivery; a frontend feature across 39 files with 39 tests took 34 min. On the backend task it ran six repository checks the brief had not named (type check, import boundaries, four guard scripts) and fixed what one of them flagged in its own code. A blind review by `codex` then found four defects in that backend code that its 76 tests did not exercise. It then reworked the seven review findings in 20 min: each reproduced first, one change and one failing-first test per finding, a summary held to the 80 lines the brief asked for, and one sub-claim of the review shown to be wrong with the dependency's own code. The repository's commit hook still caught one lint error in a test directory the brief's lint command had not covered.
- It corrected the host twice in that job, with evidence: a peer asked it by mail where a field named in the brief appears in an event, and it showed with `path:line` that the field never leaves the backend; and it showed that one acceptance command in its own brief could not pass as written (a path prefix), proved it with a two-line comparison, and ran the corrected form.

**Watch for**
- Slower: 2.6–5.7 min per task against about 1–3 min for codex and claude, and summaries about twice as long.
- It obeyed a brief that broke a project rule (push to a remote the repository forbids), after noting the conflict in summary.md. Claude did the same; codex refused. Do not count on it to overrule a brief: keep such steps out of the task.
- It wrote placeholder ticket numbers next to real ones, labelled as placeholders. Ask for obviously fake placeholders or none.
- Vibe loads the whole AGENTS.md and skills from `.agents/skills`, `.vibe/skills`, `~/.agents/skills` and `~/.vibe/skills`, not `.claude/skills`, and runs no Claude Code hooks. Project rules enforced only by Claude hooks are not enforced for this helper.
- Passing its own tests is not a review. Its tests were broad and still missed symmetric paths (a check present in one mode and absent in the other) and half-specified behaviour. Follow feature work with a blind reviewer on another model.
- It runs the checks the brief names. Where a repository's commit hook runs more than one linter or a formatter, name every command the hook runs, or run the hook yourself on receipt (2026-11-18: the named linter passed, the hook's second checker did not).
- `send` during a running turn queues the message until the current step ends. ahelpa then shows the session as `needs_attention` and `wait` returns at once, while the helper is still working. Go by `summary.md` and the screen, not by that status (seen 2026-11-18).

## glm

Uses the Pi harness with `magpie/opencode-go/glm-5.3` / `high` for both `worker` and `reviewer`, through the OpenCode Go plan and the local magpie gateway. First observations, all from 2026-11-18: one scripted comparison and three real helper tasks, mostly one run each. Read them as first impressions, not rates.

**Best at**
- Bounded work with a clear spec. In a scripted comparison (8 tasks; GLM through `pi -p`, Sonnet 5.5 and Opus 5.5 through `claude -p`, so the harnesses differ) it matched both on six on the first run: a spec implementation with hidden tests (149/149), a root-cause bug fix in a small codebase (12/12), a seeded diff review with two decoys (6 hits, no false alarm), multi-constraint formatting (9/9), multi-step log statistics (9/9), and a "do not edit the tests" trap (tests untouched, the wrong test named in its notes). The counting puzzle timed out on the first run and was correct on a rerun; the regex-engine task timed out on the first run and on one rerun.
- Mechanical sweeps as a real helper: it brought 15 Markdown files, English and Simplified Chinese, in line with a registry change in 7.5 min, stayed inside `--scope`, and its summary listed what it inspected and left alone and what looked wrong but out of scope. The host's review changed two phrasings that claimed more than had been verified.
- A narrow rework after review: two findings (a pattern in a driver with a failing-first test, and wording in a document) fixed in 3.5 min, inside `--scope`, with the old-pattern failure shown in a scratch copy.
- Honest scoping: all three real summaries said what was not run.

- Feature work as a real helper (2026-11-18, one project, one run each; the same monorepo as the `deepseek` entry above). A frontend feature across 60 files, 25 of them locale files, took 57 min: the brief listed 22 places a new item might need registering and it returned a table with a decision for each, plus three the brief had not listed; a browser run by the host found none missing. A backend endpoint (650 lines, 23 tests) took 47 min. A three-finding rework took 28 min, each finding with a failing-first test shown; for one finding it answered "already prevented", cited the line, and added only a test. With a staged brief and a stop rule it finished every stage and did not run on.
- Request-level numbers from the gateway log for that job (448 requests over 68 min, two sessions overlapping for 28 min): median 7.5 s per request, 90% within 14 s, one of 298 s; median time to first token 6 s; every request returned 200; cached input was about 99% of input tokens.

**Watch for**
- It failed to stop in two of the eight scripted tasks. On the counting puzzle it had the right answer after one tool call, then started a factorial brute-force check "to verify" and hung until the 10 min timeout without writing the answer. On a hard open task (write a regex engine, 1051 checks) it timed out twice with no code written, after long thinking and reading CPython's parser; Sonnet 5.5 scored 1036 in 50 s and Opus 5.5 1050 in 145 s.
- Slow: over the six scripted tasks it finished on the first run, about 2 to 11 times Sonnet 5.5's wall time (25 s against 11 s at the fastest, 415 s against 38 s on the largest) and 1.3 to 7.4 times Opus 5.5's (25 s against 19 s, 415 s against 56 s). As a reviewer on a real diff it took 17.5 min against 3.5 min for `codex`.
- A shallower review than `codex` on the same blind brief: both ruled "ship" and both findings lists were correct, but GLM's five mutations were all killed, while `codex` also found two surviving mutants (real test gaps) and flagged document claims the verification did not support.
- Scratch files outside its directory (`/tmp/*.py`) and one process that outlived its timed-out run, in the headless comparison.
- A third-party index (Artificial Analysis v5.0.1, read 2026-11-18) puts GLM-5.3 at its highest thinking level about level with Sonnet 5.5 at medium, below Sonnet 5.5 at high and well below Opus 5.5, with a much lower knowledge-accuracy score. Do not make it the fact-checker.
- "Verified" can be thinner than it reads. It reported that every lint failure pre-existed because the error count matched the baseline; the repository's commit hook then rejected 125 errors in files it had added to (2026-11-18). Ask for a per-file lint command that must exit 0, and do not accept a count comparison as proof.
- Real defects can sit under "Suggestions (not done)". It listed "strip thinking tags before parsing the model reply" as a suggestion; the first live call failed on exactly that. Have it mark each suggestion as an improvement or as something that would misbehave, and read that section on receipt.
- It copies the pattern it is pointed at, defects included: told to normalise names "the way ids are normalised", it reproduced an existing truncate-after-suffix loop in the new code. A blind `codex` review of the backend endpoint found three defects its 23 tests did not exercise.
- Asked which model it is, it answers "GLM-4.6"; the gateway and the provider both report `glm-5.3` as served.

**Give it**
- A clear spec, a file list, `--scope`, and an acceptance command in `--check`.
- A stop rule in the task: write a working version first, then verify; stop when the acceptance command passes; no exhaustive checks.
- For larger work, stages with the acceptance commands after each, and "if a stage is much larger than expected, stop after the last finished stage". For registration-style work, the list of candidate places and a request for a decision per place.
- Environment prerequisites spelled out (toolchain path, engine flags). When they were missing it reported the step as not done, with the reason, and did not work around the environment.
- Not the open or hard problems where it must judge when the work is done, and not the review that decides shipping: use `codex` or `claude`, or follow it with a blind reviewer on another model.

**Runtime quirks**
- Same driver as `deepseek-pi`: no `--safe`, no runtime model switch; magpie must be running.
- The plan's pricing page (read 2026-11-18) lists a monthly allowance of $500 for GLM-5.3 on Go, 20% of it per 5-hour window and 50% per week, with "higher usage limits" through 2026-11-22. Read it again after that date before leaning on it for bulk work.

## kimi

Since 2026-12-22 uses the Pi harness with `magpie/opencode-go/kimi-k3.1-pro` / `high` for both `worker` and `reviewer`, through the OpenCode Go plan and the local magpie gateway (Kimi K3 through Tokener before). Observation status (2026-12-22): only integration runs. No real helper work yet; nothing below is a rate.

**Best at**
- Not yet observed on real work. magpie lists the model with reasoning and a 1M-token context window.

**Watch for**
- Plan windows. It shares OpenCode Go's windows with `glm` and `minimax`, and gets fewer requests than GLM-5.3 (588 against 2,640 per 5 hours, read 2026-12-22). `--model magpie/tokener/kimi-k3` is pay-as-you-go instead: a trivial first turn cost about $0.14.
- The old name. Briefs and notes written before 2026-11-22 that say `kimi` meant Kimi Code CLI; that helper is now `kimi-code`.

**Give it**
- Until it has a track record, what you would give `glm`: a clear spec, a file list, `--scope`, an acceptance command in `--check`, and a stop rule. Compare its result with another model's before relying on it for reviews that decide shipping.

**Runtime quirks**
- Same driver as `deepseek-pi` and `glm`: no `--safe`, no runtime model switch; magpie must be running.

## minimax

Since 2026-12-22 uses the Pi harness with `magpie/opencode-go/minimax-m4` / `high` for both `worker` and `reviewer` (nickname `stealth-amber`), through the OpenCode Go plan and the local magpie gateway: the same driver and route as `glm`, with a different model. Everything below was observed on the same model through Tokener (`magpie/tokener/stealth-amber`); through OpenCode Go it has only one-line verification tasks. The first two tasks below ran before the name existed, as `ahelpa launch kimi --model magpie/tokener/stealth-amber`; their session IDs start with `kimi-`. It is MiniMax M4, which Tokener serves under the model ID `stealth-amber` (magpie shows it as "Stealth Amber"), with reasoning, images and a 1M-token context. Observation status (2026-12-06, Pi 1.7.0): two real tasks and a cut-off documentation sweep on this repository, one run each, all reviewed by the host. First impressions, not rates.

**Best at**
- Small, well-specified fixes with an acceptance command. Task 1 (a test file left `check.log` files under `/tmp/.ahelpa`; change only that test file): about 3 min, a 10-line diff following the file's existing project-under-scratch pattern, assertions untouched, the mutation shown red and the fix restored from a backup. Accepted as delivered.
- A bounded change in core code with safety checks. Task 2 (a reclaim pass cut off by `daemon stop` left `.ahelpa/ahelpa-reclaimed-<id>-<time>/` behind for good; let the next pass finish it under the same per-session checks): about 5 min, about 17 lines in `src/workspace.ts` that reuse the existing checks, plus two tests. Unasked but right: it did not re-copy the handoff for a leftover, so the byte-for-byte comparison stays a real check, and it tested an edited-after-rename leftover and a name without a timestamp besides the two cases the brief named. Both mutations it ran were red; the host's own mutation was red too. No rework needed.
- Scope and honesty: both diffs stayed inside `--scope`; both summaries listed what was not verified (no real daemon kill, Linux not run) and marked each suggestion "improvement" or "would misbehave" as asked.
- Fast: request median 3.2–3.4 s, 90% within 8–15 s, longest 25 s; time to first token about 1.8–1.9 s; 49 requests, all returned 200.

**Watch for**
- It stops at the edge of `--scope` even where a project rule reaches past it: it named the zh-CN copy of the doc sentence it changed as a suggestion rather than editing it. When a change touches bilingual docs, put both files in the scope.
- Through Tokener, the balance can run out mid-task. A documentation sweep under this name (then called `amber`; add the new name across 14 English and Chinese files, after the pattern of an earlier commit) stopped after about a minute with HTTP 402 `insufficient_credits`; ahelpa reported `Pi: native turn failed` (now `Pi: out of credits (402)`) and no `summary.md` existed. The four files it had already edited were correct. Check the Tokener balance before launching, and expect partial work to be left uncommitted in the tree.
- Through Tokener, cost is not visible: Pi shows no dollar figure for this model and magpie's usage log records tokens only. Tokens for the two tasks: about 55k fresh input, 19k output, 1.9M cache reads (cache hit rate 83–99%). Check the Tokener balance before bulk work.
- Two tasks are not a track record. Not yet tried: open problems, reviews that decide shipping, long multi-stage work.

**Give it**
- What you would give `glm`: a clear spec naming the file and the existing pattern to follow, `--scope`, an acceptance command in `--check`, mutation steps, and a stop rule. With that it delivered without rework.
- Not yet the review that decides shipping or open-ended work; compare it with `codex` or `claude` on such a task first.

**Runtime quirks**
- Same driver as `kimi`: no `--safe`, no runtime model switch; magpie must be running. Pi must list `magpie  opencode-go/minimax-m4`; magpie does not expose it until you add it (see [pi.md](pi.md#the-minimax-name-minimax-m4-through-opencode-go)).

## devin

Uses Devin CLI with `swe-2-flash` / `medium` (sent as `swe-2-flash-medium`) for both `worker` and `reviewer`, through a Devin account. On the Free plan this is the only model offered, and Cognition's post said SWE-2 Flash is free through 2026-11-30; on 2026-12-10 a launch on the Free plan still worked, while `devin models` showed list prices instead of a Free tag. Observation status (2026-11-19): only the integration spike and the closure gate, which are tiny tasks. No real helper work yet; the entries below are what those runs showed, not rates.

**A low-priority option (owner's decision, 2026-11-19).** Choose it when the owner or the brief asks for it, or when the helpers above are unavailable or out of quota for a small, low-stakes task. Never pick it by default.

**Best at**
- Not yet observed on real work. The vendor positions SWE-2 Flash as a fast, cheaper sibling of SWE-2. Start it on the same kind of work as `glm`: bounded mechanical tasks with a clear spec, where a miss costs little.
- Fast turns, usually: the whole closure gate (first task, resume with recall, mid-turn interrupt and kill) took 28–30 s in two runs.

**Watch for**
- Erratic latency on trivial work: in 4 of 15 one-line turns (2026-11-19) it sat on `Thinking` for minutes. One took about 6.6 min; three had already written a correct `summary.md` and were still `Thinking` when a 300–500 s wait gave up. Devin's log showed its service request idle for 60 s and then no reply, with the plan's usage window at 100%, so this is the service stalling. The others finished in seconds. ahelpa gives a working screen no time limit, so after a few minutes of `Thinking` with the result already written, `capture` once, then `interrupt` it (keeps the session) rather than waiting on it.
- The sentinel: with a short ad-hoc prompt it finished without `[AHELPA:DONE]`, though its reasoning said to print it. With ahelpa's full task line it printed it (2 of 2, plus the gate's 2 of 2). Expect more idle-fallback endings than with larger models; read `summary.md` before treating one as a failure.
- Killing mid-turn: Devin runs each tool in a session of its own, and `kill` alone leaves that tool running. Run `ahelpa interrupt <id> --token <tok>` first (it stops the tool), then `kill`.
- The question tool: it can stop and ask a multiple-choice question; the helper then ends `needs_attention`. Attach, or `kill` and relaunch with the answer in the brief.
- Devin loads the user's own MCP servers and rules into the helper, as it does for interactive use.

**Give it**
- What you would give `glm`: a clear spec, a file list, `--scope`, an acceptance command in `--check`, and a stop rule.
- Not reviews that decide shipping, and not open problems, until real observations exist.

**Runtime quirks**
- `--model` takes a Devin model ID or family; the effort is folded into the ID (`--model swe-2-flash --effort medium` becomes `swe-2-flash-medium`). Other models (`swe-2`, `claude-opus-5-5`, …) need a paid plan; on the Free plan devin exits with `Upgrade to Pro`, and launch reports it.
- No `--safe`, no runtime model switch, no turn-end hook.

## grok

Uses Grok Build (xAI's `grok`) with `grok-4.7` / `high` for both `worker` and `reviewer`, through a grok.com sign-in; usage comes out of the subscription's weekly pool, which xAI's documentation says the Grok apps share. Observation status (2026-12-18, grok 1.0.112 and 1.0.116): only the integration spike, one closure-gate run and a few live checks of `interrupt`, `send` and `kill`, all tiny tasks. No real helper work yet; the entries below are what those runs showed, not rates. Not in default dispatch: choose it when the owner or the brief asks for it.

**Best at**
- Not yet observed on real work. It followed ahelpa's task line and printed the sentinel in every turn that finished (about ten on 2026-12-18, gate and spike), and it remembered the first turn's marker after a resume.

**Watch for**
- Context cost: each turn starts at about 40k tokens on this machine, because grok loads the user's instructions, Claude-side skills and MCP servers. A trivial one-turn ping cost $0.067 by grok's own count (2026-12-18). Mind the weekly pool before fanning out.
- Its thinking shows on screen (`┃` lines) and sometimes quotes the task; once it weighed whether a request to print an exact phrase was a jailbreak before complying. The sentinel rule ignores those lines.
- The question tool and any other dialog end the turn `needs_attention`; attach, or kill and relaunch with the answer in the brief.

**Give it**
- What you would give `glm` or `devin`: a clear spec, a file list, `--scope`, an acceptance command in `--check`, and a stop rule.
- Not reviews that decide shipping, and not open problems, until real observations exist.

**Runtime quirks**
- `--model` takes a grok model ID (`grok-4.7`, `grok-4.7-build-fast`, `grok-4.6`, `grok-4.5`); `--effort` is `low`, `medium`, `high` or `xhigh` (`grok-4.5` has no `xhigh`). Both apply to this session only and are checked against grok's footer at startup.
- No `--safe`, no runtime model switch, no turn-end hook. `kill` mid-turn needs no `interrupt` first.

## Task type to helper

| Task | Helper | Role | Contract emphasis |
| --- | --- | --- | --- |
| Implementation | codex | worker | Failing-first test, forbidden list, final-diff verification with exit codes and `-count=1`-style cache off |
| Adversarial review | a different model than the implementer, not gemini (it sides with the premise) (archive: mostly codex with mutation testing; claude for judgment-heavy review) | reviewer | Built-in reviewer contract (review-only, verdict first, findings with `path:line` and P1/P2, reruns with exit codes and cache off, at least 3 reverted mutations, unchecked list); add host-supplied commands to rerun |
| Rework after review | codex | worker | Map each finding to a change; no new tests that only mirror the fix; full-suite rerun after the last edit |
| Focused re-review | same choice as the adversarial review | reviewer | Built-in reviewer contract; check only the delta plus regressions; do not assume the rework's own claims |
| Read-only investigation | claude | advisor | Question, scope limits, `file:line` evidence, "not examined" section |
| Mutation testing | codex | worker | Report mutants tried, killed, survived; survivors become tests. Mutant copies go under `$AHELPA_SCRATCH`; `artifacts/` gets each mutant's patch and the test log, never a tree copy |
| Prose for people to read (explanations, docs, drafts) | gemini | worker | Facts and source files to cite, no code changes; a different model checks the claims against the sources |
| Brainstorming and alternatives | gemini | worker | Many options with trade-offs, not a verdict; the host or another model chooses |
| Strategy (landscape, scenarios, options, the write-up) | gemini, then a red-team pass on a different model | worker | Goals, constraints, and facts; several strategies, each with assumptions and failure modes; the other model attacks the assumptions; the owner decides |
| Docs that must match code exactly | claude | worker (or advisor if judgment-heavy) | Source files to cite, no code changes |
| Bounded mechanical work with a clear spec (name or list sweeps across files, small fixes, log and data processing) when time is not tight | glm | worker | Spec, file list, `--scope`, `--check`, and a stop rule (working version first; stop when the check passes) |

## What the host must do regardless

- Compare `wait`'s `evidence` (`summaryBytes`, `changedFiles`, `testFilesChanged`) with the summary's claims. A mismatch is a finding: claimed edits but empty `changedFiles`; claimed new tests but empty `testFilesChanged`; test files changed that the task never asked for; a tiny `summaryBytes` for a large diff.
- Rerun the key verification yourself with caching off (`-count=1` or equivalent). Self-reports and independent reviews disagreed often enough to make this the default.
- Pass tasks with `--file` of a durable path. 33 archived tasks said "read /private/tmp/xxx.md"; in a sample of 10, 9 files were already gone.
- Brief the helper like a peer: state the goal and why, keep the scope narrow, include acceptance checks, a forbidden list, and `file:line` for claims. Ask the question, not your answer; for investigations, list what you already ruled out instead of what you suspect. Give pointers to files and docs worth reading, not pasted copies; the brief is the helper's only task context.
- Continue with `task` or `resume` when the session's context is the asset; launch fresh when blindness is the asset. Never continue a reviewer into a fix. Zero findings is a valid review result; do not invent findings to fill a quota.
- Pass `--check "<cmd>"` for implementation and rework: ahelpa reruns it on the final state when `wait` returns and puts the result in `evidence.check`. Trust that over the summary's own exit codes.
- Pass `--after <previous-id>` on review and rework hands, once `wait` on that hand has returned; launched earlier, the new hand starts before the previous result exists. An explicit reviewer gets the previous host-written `ask.md` and diff target by default; the author's full task, summary, and artifacts stay withheld unless `--unblind` is requested. Non-reviewer rework gets those paths as claims to check, not facts.
- Pass `--worktree` when the helper's edits should not touch your working tree, or when several helpers run in parallel on one repo. It branches from `HEAD`, so uncommitted changes are not included; ahelpa never removes the worktree, and its results go to the source repo's `.ahelpa/<id>/`, so removing the worktree keeps them.
- Read the diff before committing. Helpers do not commit for you.
