# Input delivery and upstream drift

Opened 2026-12-10. The owner's ask: a swallowed Enter is an old problem; fix it at the root, or make each upstream update easy to handle, so it stops being a fresh headache every time.

Two causes sit under it. Keys are sent and not confirmed: the task is typed with `tmux send-keys`, and Enter follows 250 ms later, so a CLI that reads a fast burst of characters as a paste can take that Enter as a newline, and a key sent before the CLI reads input is lost. And upstream CLIs update themselves and change their screens, which a driver learns only when a real helper fails on them.

## Evidence

From the 84 screens in `~/.ahelpa/launch-failures/` (`scripts/launch-failures.ts`, 2026-12-10):

- Claude, 17 (2026-10-22 to 11-01): the task instruction sat unsent in the composer, which showed only its end, so the one-time Enter nudge, keyed on the instruction's first words, never fired. None since, over about 90 Claude launches. Claude Code 2.1.332 sent 30 of 30 long instructions on the first Enter with 24 CPU-bound processes running (a scratch probe, not kept).
- Claude, 14: the folder-trust dialog, nearly all in worktrees and scratch folders the host had just made (by design; see below).
- Codex: 8 hooks menu and 4 hooks table (2026-10-24 to 12-10), 1 Folder access whose Enter Codex did not take (0.172, 2026-12-10: no trust written), 5 ready composer, 3 blank, 1 sign-in, 1 terminal-input error.
- gemini 9, deepseek 6, mistral 1 and codex 5 ended on a drawn composer with the task not shown as a turn, on 2026-11-13, 11-16, 11-19 and 11-25: days with many parallel launches.
- Codex 0.172 and 0.176 were not measured: the first probe's check was wrong (an instruction taller than the pane hid the composer row) and the second hit the incident below.

The first `scripts/drift-check.ts` run (2026-12-10, 3 launches per helper) found a live case: Claude Code 2.1.332 scrolls a draft taller than its composer (top rule `─── ↑ 5 more ───`, no `❯` row left), and 2 of 4 Claude launches lost the Enter after the task; the nudge looked for the `❯` row and never fired. Fixed the same night (`a142067`); a second run sent 6 of 6 on the first Enter, so the loss is intermittent. The same run: gemini (agy 1.5.28), deepseek (Vibe 3.1.1) and devin (3000.17.16) passed; codex 0.176 stopped at the hooks review (below); glm stopped at the OpenCode Go plan's 429; mistral failed once because Mistral Large refused the gate task, saying it treats the task file's content as data and not as instructions, then passed on a rerun (5 of 5 launches).

Upstream changed three times in one day: Devin CLI 3000.14.30821 to 3000.16.11 to 3000.17.16 (user echo `❭` became `│`, the status line gained a suffix), Codex 0.172.0 to 0.176.0 (hooks table and per-event toggles at startup and after a submit), agy 1.5.13 to 1.5.28 (no screen change found).

## Incident, 2026-12-10

The Codex delivery probe drove `codex` directly, outside any driver. Codex had updated itself to 0.176.0 and opened its hooks table; the probe took the table's selected row (`› PostToolUse …`) for the composer and typed into it. `t` trusts every hook and space or Enter toggles one, and Codex saves both at once: eight plugin hooks that the owner had pinned to reviewed versions became trusted, and one was switched off. The eight entries were reverted in Codex's `config.toml` to their last known values, with a backup of the state after the probe kept beside it; nothing else in that file changed. The installed ahelpa had the same flaw at launch, and `send` and `task` type without looking.

Fixed the same night: launch escapes the hooks table and toggles; drivers name their trust screens (`trustPrompt`) and `send`/`task` refuse to type there; the submit nudge skips them. A probe that drives a CLI must go through a driver's screen checks.

## Principles

1. Type only into a screen that is known to be the composer. Trust screens never get text: launch escapes hooks review, `send` and `task` refuse on any trust screen, the submit nudge skips them.
2. Confirm every key from the screen. A recovery key is pressed once, only on a recognized state, and is reported (`submitNudged`).
3. Check an upstream update when it lands, not when a helper fails: `scripts/drift-check.ts` per changed CLI; failed launches keep their error and versions (`launch-failures/<id>.json`) and are sorted by shape (`scripts/launch-failures.ts`).
4. Where possible, find a turn by our own instruction text, not by a CLI's glyphs.

## Done (2026-12-10)

- [x] Codex hooks table and toggles escaped at launch; trust screens refused by `send`/`task`; no submit nudge into them (`2a9eac3`, `854e537`, `33bf71c`).
- [x] Claude submit nudge also recognizes an instruction whose start scrolled out of the composer (`d5d0c3d`); the 17 kept screens all get the Enter now.
- [x] A Codex Folder access Enter that was not taken is reported as such, not as an accepted trust (`91c261d`). Enter is still pressed once: a second one could land on the next screen.
- [x] Failed launches keep `launch-failures/<id>.json` (error, phase, CLI and ahelpa versions) and `scripts/launch-failures.ts` sorts them (`31e74f2`, `d1e4a41`).
- [x] `submitNudged` in the launch result (`6f8d1cb`) and `scripts/drift-check.ts` with `<AHELPA_HOME>/verified-versions.json` (`85274b5`).
- [x] Devin CLI 3000.17 screens read (`48f769f`).
- [x] Claude 2.1.332 scrolled composer (`↑ N more`) recognized by the submit nudge (`a142067`), found by the first drift-check run.
- [x] Review fixes: older Codex hook hints count only without a composer below them; drift-check cleans its private helpers and verifies only when every launch passed (`5c9a45e`); its report names why helpers stopped (`c5e83f5`).

## Done (2026-12-18)

- [x] **Drift-check cadence: weekly, started by a look at versions, with no timer.** `--dry-run` reads the installed versions and launches nothing; a weekly maintenance pass runs it and re-verifies only the helpers it marks `would check`. A timer was not used: a failed check needs someone to fix a driver, so an unattended run would only leave a report. The eight days without a run (2026-12-10 to 12-18) saw Codex move 0.176 → 0.177.3 → 0.178.0, Claude Code 2.1.332 → 2.1.346, agy 1.5.28 → 1.5.32 and Pi 1.7.0 → 1.10.0.
- [x] **Codex hooks review after a submit: not seen on 0.178.0.** With changed plugin hooks still unapproved, Codex 0.178.0 did not stop the turn at "Hooks need review". It printed `Hook failed` with `plugin contents changed; hook approval required` for each hook and carried on, so the helper ran without those hooks, as it does after the Escape at startup. The Codex gate passed and 2 of 2 launches finished, both after the extra Enter. One machine, one day: if the stop comes back, the choice left to the owner (press Escape on that menu or not) comes back with it.

## Done (2026-12-22)

- [x] All helper CLIs updated and re-verified; the round is now a repo skill, `.claude/skills/refresh-upstreams/`, that starts from the new read-only `scripts/upstream-check.ts` (CLI versions, new models, defaults a CLI no longer lists). It covers model providers as well as CLIs.
- [x] Three drivers were behind their CLI, each found by a gate run and not by a user: Devin 3000.18 (`┃` echo), Vibe 3.2 (renamed Large 4, approval policy flag, new composer rule, sign-in box), and Pi's footer, which cuts a long model name on a resumed session.
- [x] **A composer that is drawn is not yet a composer that stays.** Vibe's sign-in box takes its place 0.5–0.75 s later, and an Enter sent in between would press `Sign in now`. The Vibe driver waits for 1.5 s of an unchanged ready state. Check other drivers for the same gap when their CLI gains a startup dialog.

## Open

- [ ] **Bracketed paste as the transport** (`tmux load-buffer` + `paste-buffer -p`, then Enter once the draft shows and the screen settles). Switch a CLI only when drift-check shows its `submitNudged` or failure rate rising; Claude 2.1.332 shows none.
- [ ] **One look-press-verify primitive for drivers** (state before, key, state after, bounded retries, a log line) to replace the per-driver one-shot flags. First user: Codex Folder access, whose Enter was once not taken.
- [ ] **A composer check before `send`**, not only the trust-screen refusal. A contract change: hosts may use `send` to answer a helper's question. With it, decide what `send`/`task` do when the pane cannot be read: they still type (refusing broke 8 tests that have no pane, so it was backed out on 2026-12-10).
- [ ] **`doctor` shows "verified here on <version>"** from `verified-versions.json`.
- [ ] **Mistral Large and task files.** Once on 2026-12-10 it refused a task because the task file's content is "data, not instructions". Watch for it in real use; if it recurs, the task instruction may need to say that the file is the user's own task.
- [ ] **Turn anchoring on our instruction text** for drivers that still key on a glyph (Devin's echo moved from `❭` to `│` in 3000.17 and to `┃` in 3000.18; both broke resume).
