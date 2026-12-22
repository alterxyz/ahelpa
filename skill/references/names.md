# Helper names, routes, and fallback policies

Public names belong to ahelpa. A public name and its nicknames point to a harness ID plus launch defaults; they need not match the upstream product name. New database records store only the harness ID. Names and nicknames select the same profile and public session prefix. Resume uses the stored harness, model, and effort, preserving the old session ID prefix even if a public name later changes its route. Existing records are not migrated.

`ahelpa models` and unknown-name errors show the same complete directory; `ahelpa models <name>` adds model options. The registry in `src/drivers/registry.ts` is the runtime source of truth.

| Public name | Nicknames | Harness / stored ID | Default model / effort | Route | Prerequisites | Fallback policy |
| --- | --- | --- | --- | --- | --- | --- |
| `claude` | `claude-code` | Claude Code / `claude-code` | advisor/worker/reviewer: `claude-opus-5-6` / `high` | Claude subscription | `claude` ≥ 2.1.354 on PATH; sign in and trust the project interactively before launch | Repair subscription/login or project trust first; the host chooses another helper if needed. |
| `codex` | `gpt` | OpenAI Codex CLI / `codex` | worker/reviewer: `gpt-6.3-astra` / `medium` | ChatGPT subscription | `codex` on PATH and signed in | Restore login or wait for capacity/quota; the host chooses another helper if needed. |
| `gemini` | `agy`, `antigravity` | Google Antigravity CLI / `agy` | worker/reviewer: `gemini-4-neon` / `medium` | Google account | `agy` ≥ 1.5.2 on PATH; sign in once | Repair Google sign-in or availability; the host chooses another helper if needed. |
| `kimi-code` | — | Kimi Code CLI / `kimi` | Native model; no effort or role preset | Kimi subscription | Kimi Code 2.x on PATH and signed in; configured model alias if explicitly selected | Repair subscription/login or configuration; the host chooses another helper if needed. |
| `mistral` | `vibe` | Mistral Vibe CLI / `vibe` | worker/reviewer: `mistral-5-flash` / `max` | Mistral subscription via Vibe login | `vibe` ≥ 3.2.7 on PATH; signed in with access to the model | Repair Mistral login or model access; the host chooses another helper if needed. |
| `deepseek` | `deepseek-vibe` | Mistral Vibe CLI / `vibe` | worker/reviewer: `deepseek-v4-1-flash-1017` / `high` | Mistral subscription via Vibe login | `vibe` ≥ 3.2.7 on PATH; subscription includes this model | Subscription first. If the first turn reports `model unavailable (the Mistral subscription may not include it)` or authentication fails, the host may launch `deepseek-pi` through the API. |
| `deepseek-pi` | `pi` | Pi Coding Agent / `pi` | worker/reviewer: `cc-switch-deep-seek/deepseek-flash` / `high` | Official DeepSeek API | Pi ≥ 1.4.0 and Node.js; configure DeepSeek in CC-Switch and sync to Pi so provider `cc-switch-deep-seek` exists | API backup for `deepseek`. Repair CC-Switch/Pi provider or API credentials when unavailable; the host decides whether to return to the subscription route. |
| `glm` | — | Pi Coding Agent / `pi` | worker/reviewer: `magpie/opencode-go/glm-5.3` / `high` | OpenCode Go plan through the local magpie gateway | Pi ≥ 1.4.0 and Node.js; OpenCode Go added as a provider in magpie, Pi connected in magpie so provider `magpie` lists `opencode-go/glm-5.3`; keep magpie running | No fallback entry. A used-up plan window answers 429 (`GoUsageLimitError`, seen 2026-11-25 and 2026-11-29), which Pi reports as `Pi: rate limited (429)`; the host waits for the window to reset or decides what to use next. |
| `kimi` | — | Pi Coding Agent / `pi` | worker/reviewer: `magpie/opencode-go/kimi-k3.1-pro` / `high` | OpenCode Go plan through the local magpie gateway | Pi ≥ 1.4.0 and Node.js; OpenCode Go added as a provider in magpie, Pi connected in magpie so provider `magpie` lists `opencode-go/kimi-k3.1-pro`; keep magpie running | No fallback entry. It shares the plan windows with `glm` and `minimax`: a used-up window answers 429, and the host waits or decides what to use next. `--model magpie/tokener/kimi-k3` (the default until 2026-12-22) needs a Tokener key allowed to use it; on 2026-12-22 it answered 403 `permission_denied`. |
| `minimax` | `stealth-amber` | Pi Coding Agent / `pi` | worker/reviewer: `magpie/opencode-go/minimax-m4` / `high` | OpenCode Go plan through the local magpie gateway | Pi ≥ 1.4.0 and Node.js; OpenCode Go added as a provider in magpie with `minimax-m4` exposed (`magpie provider models opencode-go +minimax-m4`), Pi connected in magpie so provider `magpie` lists `opencode-go/minimax-m4`; keep magpie running | No fallback entry. It shares the plan windows with `glm` and `kimi`. `--model magpie/tokener/MiniMax-M2.5` (the default from 2026-12-16 to 2026-12-22) bills Tokener instead; the host chooses. |
| `devin` | `swe` | Devin CLI / `devin` | worker/reviewer: `swe-2-flash` / `medium` (sent as `swe-2-flash-medium`) | Devin account; the Free plan offers only this model and still ran it on 2026-12-22 (Cognition's post said free through 2026-11-30; since Devin CLI 3000.16 `devin models` shows list prices instead of a Free tag) | `devin` on PATH; `devin setup` finished once in a terminal | No fallback entry. On the Free plan any other model fails at launch with `Upgrade to Pro`; the host decides what to use next. |
| `grok` | `grok-build` | Grok Build (xAI `grok` CLI) / `grok` | worker/reviewer: `grok-4.7` / `high` | grok.com sign-in; usage comes out of the subscription's weekly pool, which xAI's documentation says the Grok apps share (read 2026-12-18) | `grok` on PATH; `grok login` finished once in a terminal | No fallback entry. If the weekly pool runs out or the sign-in expires, the host decides what to use next. |

Fallback is a disclosed policy, not runtime automation. It can describe subscription → API or API → subscription; current entries use subscription first for `deepseek` and its API backup. A different route can change cost, permissions, and native resume behavior. Start a new helper with an explicit handoff when changing routes; do not treat it as continuation of the old native session.

```bash
ahelpa launch deepseek --file ./task.md
# After inspecting a subscription/authentication failure and preparing the API route:
ahelpa launch deepseek-pi --file ./task.md
```

Explicit `--model` and `--effort` independently override role defaults. `claude` supports advisor, worker, and reviewer; other names except `kimi-code` support worker and reviewer. Reviewer selects the read-only task contract, not different permissions. Resume preserves recorded settings rather than applying today's defaults.

## Harness setup and limits

- [Claude](claude-code.md): trust, roles, hooks, and model switching.
- [Codex](codex.md): folder access, model selection, and capacity handling.
- [Gemini](agy.md): account setup, the TUI in tmux, and native conversation continuity.
- [Kimi Code](kimi.md) (`kimi-code`): configured aliases, trust, and resume.
- [Mistral and DeepSeek](vibe.md): per-session model definitions, thinking, subscription access, and cleanup.
- [DeepSeek API backup, GLM, Kimi and MiniMax](pi.md): CC-Switch setup, the magpie gateway for `glm`, `kimi` and `minimax`, the TUI in tmux, turn failure reasons, and native takeover.
- [Devin](devin.md): sign-in, model IDs with effort, interrupt before a mid-turn kill, and resume by session name.
- [Grok](grok.md): sign-in and usage, the minimal TUI in tmux, model and effort for one session only, interrupt, and resume by session UUID.

## Startup timing

Measured 2026-11-07 on one macOS machine, after the daemon poll fix, with each name's default role and model; `gemini`, `mistral`, `deepseek` and `deepseek-pi` were re-measured on v0.12.0, driven through their own TUIs; `glm` was measured on 2026-11-18 (Pi 1.5.2, magpie 0.1.4501; `deepseek-pi` in the same run: 1.8, 5.1, 9.4). `devin` was measured on 2026-11-19 (Devin CLI 3000.14.30821, Free plan). `gemini` was measured again on 2026-12-10 on Neon (agy 1.5.28, ahelpa 0.22.2, `scripts/startup-bench.sh`; the first of three runs was the slowest). The row measured with the previous default, `gemini-4-argon` / `medium`, read 2.4 (1.9–2.4), 16.6 (16.5–18.3) and 40.8 (24.5–51.8). `kimi` was measured on 2026-11-22 (Pi 1.6.0, magpie 0.1.4674); `kimi-code` is the old `kimi` row. The task only wrote `ok` into `summary.md`. The table gives the median and range of 3 runs, in seconds from the start of `ahelpa launch`. The reference value for `launch` is 4.5 s; a name that stays above 6 s may have regressed.

| Name | Default model / effort | `launch` returned | Helper wrote `summary.md` | `wait` returned |
| --- | --- | --- | --- | --- |
| `claude` | `claude-opus-5-5` / `xhigh` (advisor; measured with an earlier default, now `claude-opus-5-6` / `high`) | 4.3 (4.3–4.4) | 8.4 (8.0–9.7) | 12.3 (12.1–12.6) |
| `codex` | `gpt-6-astra` / `medium` (measured with the previous default, now `gpt-6.3-astra` / `medium`) | 5.0 (4.9–5.1) | 11.8 (11.8–15.4) | 15.3 (15.3–21.4) |
| `gemini` | `gemini-4-neon` / `medium` (agy 1.5.28, 2026-12-10) | 2.4 (2.4–4.4) | 7.7 (7.6–11.2) | 10.7 (10.7–14.9) |
| `kimi-code` | native | 2.9 (2.9–2.9) | 10.3 (10.3–14.5) | 15.3 (12.3–18.4) |
| `mistral` | `mistral-large-4-0-3` / `high` (measured with the previous default, now `mistral-5-flash` / `max`) | 4.5 (4.4–4.9) | 7.2 (6.7–10.9) | 15.3 (12.3–15.4) |
| `deepseek` | `deepseek-v4-1-flash-1017` / `high` | 4.4 (4.4–4.4) | 10.7 (10.6–12.9) | 15.4 (12.3–18.4) |
| `deepseek-pi` | `cc-switch-deep-seek/deepseek-flash` / `high` | 1.9 (1.9–1.9) | 5.3 (4.7–5.3) | 9.3 (9.3–9.3) |
| `glm` | `magpie/opencode-go/glm-5.3` / `high` | 1.9 (1.9–2.0) | 15.3 (11.4–19.1) | 21.7 (18.7–25.8) |
| `kimi` | `magpie/tokener/kimi-k3` / `high` (measured with the previous default, now `magpie/opencode-go/kimi-k3.1-pro` / `high`) | 1.9 (1.9–4.2) | 9.7 (9.1–12.6) | 12.2 (11.5–14.9) |
| `devin` | `swe-2-flash` / `medium` | 1.8 (1.4–1.9) | 6.2 (5.5–6.5) | 9.3 (8.1–9.3) |

- **`launch` returned:** the helper is up and has confirmed the task.
- **Helper wrote `summary.md`:** roughly when the model finished the work.
- **`wait` returned:** also includes the model's closing message and exit, then at most one daemon poll of about 3 s.
- Real tasks add their own work time. On four bounded real tasks, `deepseek` took 2.6–5.7 min per task and `deepseek-pi` 2.6–8.8 min. On the same adversarial review, `deepseek` took 9 min and `deepseek-pi` 25 min. So `deepseek-pi`'s fast startup does not make real work faster.
- Read the numbers as orders of magnitude. Network and provider load move every column.
- If a trivial task has not returned from `wait` within a minute, the helper is slower than usual, not necessarily hung. Run `check` before you kill it.

## Compatibility

New session prefixes are `claude-`, `codex-`, `gemini-`, `kimi-code-`, `mistral-`, `deepseek-`, `deepseek-pi-`, `glm-`, `kimi-`, `minimax-`, `devin-`, and `grok-`. Nicknames use the corresponding public prefix. Resume preserves the original prefix, including historical `agy-`, `vibe-`, and `pi-` records, and Kimi Code records from before 2026-11-22, whose prefix is `kimi-` (the stored harness ID, `kimi` for Kimi Code and `pi` for Pi, tells them apart). An ID without the standard 12-hex suffix resumes with the stored harness's first public prefix, so a non-standard `vibe` record becomes `mistral-`. Names are launch pointers; the stored harness ID remains stable.

The removed `dsh` harness cannot accept new work or resume. Its records remain inspectable and cleanable, and `kill` can reclaim its tmux sessions. See the [candidate registry](../../docs/backends.md#candidate-registry) for the removal decision.
