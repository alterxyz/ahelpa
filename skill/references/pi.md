# Pi

Public names: `deepseek-pi` (the `pi` nickname uses the same profile and prefix), `glm`, `kimi`, and `minimax`.

The `deepseek-pi` type is the official DeepSeek API backup for the subscription-first `deepseek` route (see [names](names.md)). Install `@earendil-works/pi-coding-agent` ≥ 1.4.0 (a Node.js program). Configure DeepSeek in CC-Switch and sync it to Pi so provider `cc-switch-deep-seek` exists. The terminal driver is tested with 1.5.0; 1.4.0 and newer are accepted, older releases are refused with an upgrade message. `ahelpa doctor deepseek-pi` checks installed metadata without executing the CLI or reading credentials; authentication remains unknown until launch.

```bash
ahelpa launch deepseek-pi --file ./task.md --project /path/to/project
ahelpa launch deepseek-pi --role reviewer --file ./review.md
```

`worker` is the default role; `reviewer` applies the read-only review contract. Both default to `cc-switch-deep-seek/deepseek-flash` / `high`; `advisor` is unsupported. These defaults also apply when launching with the `pi` nickname. To select explicitly, pass `--model provider/id` and `--effort <level>`; thinking levels depend on the selected model. Pi clamps an unsupported level without a warning, so startup reads the footer's `model • level` and refuses the launch when it differs from the request; a model Pi does not know (its "Using custom model id" warning) is refused too. Runtime `ahelpa model`, including `--persist`, is unsupported; launch with the desired options instead.

`pi` is a nickname for `deepseek-pi` and the stable stored harness ID. Existing sessions resolve without a database migration; resume keeps their recorded model and effort. New session IDs start with `deepseek-pi-`.

## The `glm` name: OpenCode Go plan

`glm` (no nicknames) is a second public name on this same Pi driver, so it shares every limit below: launch and resume reject `--safe`, runtime `ahelpa model` switching is unsupported, and `--model <provider>/<model>` and `--effort` select at launch only. `worker` (default) and `reviewer` both use `magpie/opencode-go/glm-5.3` / `high`; the catalog offers efforts `low`, `high`, `max`; there is no `advisor`. New session IDs start with `glm-`, and resume uses Pi's native session ID as for `deepseek-pi`.

The route is the OpenCode Go plan (a flat-rate plan with 5-hour, 7-day and monthly windows), reached through the local magpie gateway. magpie is a local desktop app that serves an OpenAI-compatible endpoint on localhost and writes a `magpie` provider into Pi's `~/.pi/agent/models.json`. Prerequisites: Pi ≥ 1.4.0 and Node.js; OpenCode Go added as a provider in magpie; Pi connected in magpie so `pi --list-models glm` shows `magpie  opencode-go/glm-5.3`; magpie running.

There is no fallback entry. A used-up plan window answers HTTP 429 (`GoUsageLimitError`, which also suggests upgrading to Go Plus; seen on 2026-11-25 and 2026-11-29 during batches of parallel helpers), and Pi reports it as `Pi: rate limited (429)`: the host waits for the plan window to reset or decides what to use next. Only `high` has been run; `low` and `max` come from the provider's model list.

Verified 2026-11-18 with Pi 1.5.2 and magpie 0.1.4501: a launch with this model reached the composer, the footer read `opencode-go/glm-5.3 • high`, and a trivial task finished with `[AHELPA:DONE]`. Observed the same day: `magpie provider test opencode-go` reported HTTP 400 for another plan model ("hosted outside Europe and the United States"; the response says to select Global under the OpenCode console's privacy regions, not tried); `glm-5.3` answered without that setting. Also observed 2026-11-18: asked which model it is, the model answers "GLM-4.6" (an observation only; no cause is recorded). In the terms of [Helper backends](../../docs/backends.md) this is a model / gateway layer on the existing Pi driver, not a new helper backend.

## The `kimi` name: Kimi K3 through Tokener

`kimi` (no nicknames) is a third public name on this same Pi driver, with the same limits as `glm`: launch and resume reject `--safe`, runtime `ahelpa model` switching is unsupported, and `--model <provider>/<model>` and `--effort` select at launch only. `worker` (default) and `reviewer` both use `magpie/tokener/kimi-k3` / `high`; the catalog offers efforts `low`, `high`, `max`; there is no `advisor`. New session IDs start with `kimi-`.

Until 2026-11-22 the public name `kimi` launched Kimi Code CLI; that helper is now `kimi-code` (see [kimi.md](kimi.md)). Stored Kimi Code records keep the harness ID `kimi`, so they still resume with Kimi Code CLI even though their IDs also start with `kimi-`.

The route is Tokener, a pay-as-you-go API, reached through the same local magpie gateway as `glm`. Prerequisites: Pi ≥ 1.4.0 and Node.js; Tokener added as a provider in magpie; Pi connected in magpie so `pi --list-models kimi` shows `magpie  tokener/kimi-k3`; magpie running. magpie also lists other Kimi K3 routes (`auto/kimi-k3`, `opencode-go/kimi-k3`, `devin/kimi-k3-1-pro`); pass one with `--model` to use it, but `auto/kimi-k3` and `opencode-go/kimi-k3` offer only `--effort max`, so the default `high` is refused at startup there.

There is no fallback entry: if Tokener fails, Pi reports the reason (for example `Pi: authentication failed (401|403)`, `Pi: rate limited (429)`, or `Pi: out of credits (402)` when the prepaid balance runs out) and the host decides what to use next.

Verified 2026-11-22 with Pi 1.6.0 and magpie 0.1.4674: launch reached the composer and the footer read `(magpie) tokener/kimi-k3 • high`; a trivial task finished with `[AHELPA:DONE]`; on `/quit` Pi printed its session UUID, which ahelpa recorded; `resume` reopened the conversation and the model recalled the previous turn's answer without reading files. Pi's footer put that trivial first turn at about $0.14 (38k input tokens, 74k cache reads), so Tokener is not a flat-rate plan: keep briefs and attached context lean. Only `high` has been run; `low` and `max` come from magpie's model list.

On 2026-12-06 Tokener did not list `tokener/kimi-k3`, and launch failed with `provider "magpie" does not list model "tokener/kimi-k3"`; pass another model with `--model` or use `minimax`.

## The `minimax` name: MiniMax through Tokener

`minimax` (nickname `stealth-amber`, kept so earlier commands still work) is a fourth public name on this same Pi driver, with the same limits as `glm` and `kimi`: launch and resume reject `--safe`, runtime `ahelpa model` switching is unsupported, and `--model <provider>/<model>` and `--effort` select at launch only. `worker` (default) and `reviewer` both use `magpie/tokener/MiniMax-M2.5` / `high`; the catalog also lists `magpie/tokener/stealth-amber` (MiniMax M4) and offers efforts `low`, `high`, `max`; there is no `advisor`. New session IDs start with `minimax-`. It has a name of its own rather than replacing `kimi`'s default, so a `kimi-` session always ran Kimi K3.

The route is the same Tokener provider in magpie as `kimi`. Prerequisites: Pi ≥ 1.4.0 and Node.js; Tokener added as a provider in magpie with `MiniMax-M2.5` exposed (`magpie provider models tokener +MiniMax-M2.5`); Pi connected in magpie so `pi --list-models MiniMax` shows `magpie  tokener/MiniMax-M2.5`; magpie running. MiniMax-M2.5 has reasoning, images and a 197k-token context. MiniMax M4 is served by Tokener under the ID `stealth-amber` (magpie shows "Stealth Amber"), with a 1M-token context; pass `--model magpie/tokener/stealth-amber` to use it.

There is no fallback entry. When Tokener has no credit for the model, Pi ends the turn with HTTP 402 `insufficient_credits` on screen and ahelpa reports `Pi: out of credits (402)` (since v0.22.2); top up or choose another model or helper. Credit can cover some models and not others: on 2026-12-15 and 12-16 the same Tokener key answered `claude-haiku-5-5` and `MiniMax-M2.5` on magpie's chat endpoint while `stealth-amber` returned 402 there. That is why the default moved from `stealth-amber` to `MiniMax-M2.5` on 2026-12-16; a working route for one model is no proof that another has credit.

Verified 2026-12-16 with Pi 1.10.0 and magpie 0.1.6637: `ahelpa launch minimax --model magpie/tokener/MiniMax-M2.5 --task "Write ok into summary.md, then finish."` settled `idle` with `ok` in `summary.md`; the footer read `tokener/MiniMax-M2.5 • high` and put the turn at $0.039. Earlier, 2026-12-06 with Pi 1.7.0: two real helper tasks through `--model magpie/tokener/stealth-amber` on the `kimi` name, each finishing with `[AHELPA:DONE]`, then a launch under this name (briefly called `amber` that day) that reached the composer with the footer `(magpie) tokener/stealth-amber • high` and worked until the balance ran out; Pi showed no dollar figure for that model. Only `high` has been run; `low` and `max` come from magpie's model list.

## Terminal and permissions

The helper is Pi's own fullscreen TUI in tmux: `pi --tui-mode fullscreen --offline --approve --no-extensions --no-mcp -e .ahelpa/<id>/pi-turn-hook.mjs`. The only extension loaded is ahelpa's own turn-end hook, written to the session's result directory; nothing is added to Pi's settings. Attach to the pane to watch or take over as a person would. `--approve` trusts project files for this run only, so the trust dialog never appears and nothing is saved to `trust.json`; `--offline` skips startup update and catalog checks but not model requests. Skills and context files remain enabled. Pi never asks before tool calls; tools run with the local user's permissions. Launch and resume reject `--safe`.

## Turns and controls

ahelpa reads the screen. A running turn shows a spinner in the editor's top border (`── ⠼ Working ──`; retry and compaction use the same spinner). Pi gives user messages no text marker, so a turn settles only when `[AHELPA:DONE]` or `[AHELPA:NEED_HELP:…]` is the last line of the transcript and no spinner is shown. A signal followed by more text does not count. When Pi settles a run (`agent_settled`), the hook wakes the daemon, so a turn that printed its signal settles within about half a second; a turn that ended without one gets the single nudge if `summary.md` exists, otherwise it is marked `needs_attention` at the next poll (within about 3 s). Without an attributable hook event the daemon waits about 12 s of a quiet screen first. When Pi gives up on a turn (after its own retries) it ends the transcript with ` Error: <status>: <provider JSON>`; the session goes to `needs_attention` within two polls, and `wait`, `check` and `status` show the reason `Pi: provider overloaded (503|529)`, `Pi: rate limited (429)`, `Pi: authentication failed (401|403)`, `Pi: out of credits (402)`, or `Pi: native turn failed` for any other status. Provider text is never copied into the reason; it stays on the screen (`ahelpa logs`). On overload, retry later or choose `deepseek`; on authentication failure, repair the CC-Switch provider; out of credits means the provider balance is empty: top it up or choose another helper, since a retry fails the same way.

To interrupt, send Escape to the pane (`tmux send-keys -t <id> Escape`). Pi aborts the turn and its running tool, prints ` Error: This operation was aborted`, and keeps the session at its empty composer for the next message; ahelpa reports it as `needs_attention` with reason `Pi: turn aborted`. `/quit` exits; the daemon sends it after DONE.

## Persistence and resume

Pi stores sessions in its per-project directory under `${PI_CODING_AGENT_DIR:-~/.pi/agent}/sessions/`. On `/quit` it prints `To resume this session: pi --session <uuid>`, and the daemon records that UUID while draining the finished turn. `kill` never fetches a missing UUID (one a resumed helper inherited is kept); for a session killed before DONE, run `pi -r` in the project to pick it by hand. `ahelpa interrupt` stops one turn and keeps the session. Resume runs `pi --session <uuid>` with the same flags and accepts only a full UUID. Sessions recorded by the old RPC bridge resume the same way. If Pi finds the ID only in another project it asks whether to fork; that question, a missing session, or any other startup error fails the resume with Pi's own line, and nothing is answered for you.

The bridge's `.ahelpa-<uuid>.lock` is gone. It coordinated only ahelpa bridges (native Pi never honored it) and existed because the bridge owned the RPC child and its tools. Now the pane owns Pi: `ahelpa kill` closes the tmux session, Pi handles the hangup and stops its tool children, and ahelpa refuses to resume while the old session's terminal is still alive, as for the other terminal helpers. A native `pi -r` in the same project is safe once the helper has exited.

Native session transcripts contain conversation data. Do not copy credentials or transcripts into shared diagnostics.

## Verification

`AHELPA_GATE_PI=1 bun run closure:gate` opts into model calls and checks completion, the native UUID recorded at drain, resume with context continuity, and that `kill` leaves none of the pane's process tree recorded while Pi was live. It uses `cc-switch-deep-seek/deepseek-flash` / `high` unless `AHELPA_GATE_PI_MODEL=provider/id` or `AHELPA_GATE_PI_EFFORT=<level>` is set. Pi's native session directory is separate from the gate's disposable ahelpa state. The gate checks integration only; task-selection observations are recorded in [profiles](profiles.md#deepseek-pi). Dated TUI findings are in the [Pi card](../../docs/backends/pi.md).
