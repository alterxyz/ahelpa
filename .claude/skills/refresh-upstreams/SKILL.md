---
name: refresh-upstreams
description: Weekly upkeep of ahelpa's helper CLIs, model providers and default models: update the CLIs, find new models, move defaults to the newest that works, repair drivers an update broke. Use weekly, when a vendor ships a model or a helper CLI changes version, or for 更新 harness, 有没有新模型, 对齐最新款, 看看 provider.
metadata:
  internal: true
---

# Refresh upstreams

Vendors change CLIs and models every week, and a helper breaks the day its CLI's screen changes. One run of this skill leaves the CLIs current, ahelpa's defaults on the newest models that really work, and every driver verified on the installed version.

Work in the ahelpa checkout. Read `AGENTS.md` first; `HANDOFF.local.md` and `CLAUDE.local.md` when present.

## 1. See what moved

```bash
bun run scripts/upstream-check.ts            # installed vs latest CLI versions, new and missing models, broken defaults
bun run scripts/drift-check.ts --dry-run     # versions no driver has been verified on
```

`upstream-check.ts` only reads. Its report names the update command for each outdated CLI, the models each CLI and provider added or dropped since the last saved snapshot, and `BROKEN DEFAULT` where a model ahelpa launches by default is no longer listed.

The script sees OpenCode Go's full list, but of magpie's other providers only the models already exposed to Pi. For the rest run `/Applications/magpie.app/Contents/MacOS/magpie providers`, then `… provider models <provider>`: `not shown` is what the provider has and we do not use. That output carries account and key fragments, so keep it out of files and reports.

A listed model is not a usable one: a plan or key can refuse it (Tokener answered 403 for one model and served another on the same key). Step 4 settles that.

## 2. Update the CLIs

1. Check that no helper is working: `ahelpa check`. An update under a live TUI can break it, so wait or leave that CLI for later.
2. Copy the CLIs' config files to a private scratch folder (mode 0700). They can hold keys: never print them.
3. Run the update commands from the report, and compare the config files afterwards. An update that rewrote one goes in your report.
4. Leave magpie alone: it updates itself, and a restart cuts every session behind it.

## 3. Judge the new models

Read the vendor's own page for each new model: what it replaces, price, effort levels, minimum CLI version, and its quota on the plan we use. Then apply the owner's rule (2026-12-22): **launch the newest model by default.**

- Claude: the newest Opus at `high`, in every role.
- Every other name: the vendor's newest model of the same tier or better, once it has finished a real helper task here.
- Keep the older model when the newer one is a cheaper tier (Gemini Helium against Neon), sits outside the plan we pay for (SWE-2.1 on Devin's Free plan), or gets so few requests that a batch of helpers would stall (GLM-5.4 has 1/13 of GLM-5.3's quota on OpenCode Go). List it in the catalog, and write the reason next to the default or in the card.

To use a model magpie does not show yet, `magpie provider models <provider> +<model>` adds it and keeps the rest; run `pi --list-models <name>` to see that Pi has it.

## 4. Prove it on the real thing

Edit the source, build to a scratch path, and use that binary with its own state so the installed ahelpa and its sessions stay untouched:

```bash
bun build src/cli.ts --compile --outfile="$SCRATCH/ahelpa" && rm -f .*.bun-build
bun run scripts/drift-check.ts --all --cli "$SCRATCH/ahelpa" --names <every name you changed or updated>
```

`drift-check.ts` runs each name through the closure-gate scenario (task, native resume, mid-turn kill) and a few plain launches, three names at a time; run it in the background. `--all` matters: it otherwise skips a CLI version that already passed, even when the model behind the name is new. A default moves only after its name passes.

When one fails, open the saved screen first (the report names the evidence folder):

| Screen shows | Meaning |
| --- | --- |
| A sign-in, plan, permission or quota message | Not a driver fault. Finish the rest and put it in the report for the owner |
| The conversation or an empty composer, drawn differently from the driver's patterns | The driver is behind. Fix the pattern in `src/drivers/<name>.ts`, and add the new screen to its test beside the old one |
| Something that comes and goes | Capture a frame every 0.25 s without typing. Vibe's sign-in box replaces the composer 0.5–0.75 s after it is drawn, and a single capture misses it |

**Never press a key on a sign-in, trust or setup screen.** The owner signs in, in their own terminal; give them the one command to run. A driver that meets such a screen should stop and name it.

## 5. Carry the change everywhere

A changed default or version touches all of these. Search for the old model ID and version afterwards; what is left should be dated history only.

- `src/drivers/<name>.ts` (profiles, catalog, tested version) and `src/drivers/registry.ts` (purpose, route, prerequisites)
- `scripts/closure-gate.sh` (expected model and effort)
- Tests: `launch-profiles`, `model-named-drivers`, `command-contract`, `closure-gate`, and the driver's own
- Both languages: `README*.md`, `docs/usage.md`, `docs/backends.md`, `docs/architecture.md`, `docs/security.md`, `docs/development.md` and their `docs/zh-CN/` copies
- English only: `docs/backends/<name>.md` (add a dated History line), `skill/SKILL.md`, `skill/references/{names,profiles,<name>}.md`, `AGENTS.md`

## 6. Ship and close

1. `bun run test`, `bun run typecheck`, `bun run closure:gate`.
2. Commit, push and install as the checkout's instructions allow. A changed default or a repaired driver is worth a release, because other installs have the same problem.
3. Save the new baseline: `bun run scripts/upstream-check.ts --save`.
4. Delete the config copies, probe folders and helper results this run created, and only those.

Report in this order: what the owner must do themselves (sign-ins, key permissions, plan choices), defaults that changed and why, versions before and after, new models left out and why, and what was not verified.
