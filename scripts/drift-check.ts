#!/usr/bin/env bun
// Re-verify each helper whose CLI changed since it last passed here, so an upstream update is checked when it lands,
// not when a real helper first trips over it. Per changed helper, in a private runtime (never the user's sessions):
// the closure-gate scenario, then a few minimal launches that count the extra Enter (submitNudged) and sort any
// failed screen (scripts/launch-failures.ts). Passing versions go into <AHELPA_HOME>/verified-versions.json.
//
//   bun run scripts/drift-check.ts [--names claude,codex,...] [--all] [--launches 3] [--cli <abs path>] [--dry-run]
//
// Default names are the routes without a per-call price (subscriptions, flat plans, a free plan). kimi, minimax and
// deepseek-pi bill per use: name them to include them. Versions are read from install paths, never by running a CLI.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "fs";
import { tmpdir, homedir } from "os";
import { join, resolve } from "path";
import { Database } from "bun:sqlite";
import { getDriver } from "../src/drivers/registry";
import { defaultRuntimeLayout } from "../src/runtime-layout";

const ROOT = resolve(import.meta.dir, "..");
const PI_GATE = (model: string) => ({ gate: ["deepseek-pi"], env: { AHELPA_GATE_PI_MODEL: model, AHELPA_GATE_PI_EFFORT: "high" } });
const ROUTES: Record<string, { gate: string[]; env?: Record<string, string>; free: boolean }> = {
  claude: { gate: ["claude", "worker"], free: true },
  codex: { gate: ["codex"], free: true },
  gemini: { gate: ["gemini"], free: true },
  mistral: { gate: ["mistral"], free: true },
  deepseek: { gate: ["deepseek"], free: true },
  devin: { gate: ["devin"], free: true },
  grok: { gate: ["grok"], free: true },
  glm: { ...PI_GATE("magpie/opencode-go/glm-5.3"), free: true },
  "deepseek-pi": { gate: ["deepseek-pi"], free: false },
  kimi: { ...PI_GATE("magpie/tokener/kimi-k3"), free: false },
  minimax: { ...PI_GATE("magpie/tokener/MiniMax-M2.5"), free: false },
};

const args = process.argv.slice(2);
const flag = (name: string) => { const i = args.indexOf(name); return i < 0 ? undefined : args[i + 1]; };
const names = flag("--names")?.split(",").map((n) => n.trim()).filter(Boolean) ?? Object.keys(ROUTES).filter((n) => ROUTES[n].free);
const launches = Number(flag("--launches") ?? 3);
const all = args.includes("--all");
const dryRun = args.includes("--dry-run");
const installed = join(homedir(), ".ahelpa", "bin", "ahelpa");
const cli = flag("--cli") ?? (existsSync(installed) ? installed : join(ROOT, "dist", "ahelpa"));
const home = defaultRuntimeLayout.ahelpaHomeDir();
const ledgerPath = join(home, "verified-versions.json");
type Entry = { version: string; checkedAt: string; gate: "pass" | "fail"; launches: number; nudged: number; failed: number; shapes: Record<string, number> };
const ledger: Record<string, Entry> = existsSync(ledgerPath) ? JSON.parse(readFileSync(ledgerPath, "utf8")) : {};

function run(cmd: string[], env: Record<string, string | undefined>, timeoutMs: number) {
  const r = Bun.spawnSync(cmd, { cwd: ROOT, env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe", timeout: timeoutMs });
  return { code: r.exitCode ?? 124, out: r.stdout.toString(), err: r.stderr.toString() };
}

const lines: string[] = [`# Drift check ${new Date().toISOString()}`, "", `cli: ${cli}`, ""];
for (const name of names) {
  const route = ROUTES[name];
  if (!route) { lines.push(`- ${name}: unknown name (known: ${Object.keys(ROUTES).join(", ")})`); continue; }
  const readiness = getDriver(name).checkReadiness?.(ROOT);
  if (!readiness?.executable) { lines.push(`- ${name}: not installed, skipped`); continue; }
  // Some installs carry no readable version (Claude's native installer, agy): this script runs the CLI anyway, so ask it.
  const asked = readiness.version ? undefined
    : run([readiness.executable, "--version"], { AHELPA_DRIFT: "1", AGY_CLI_DISABLE_AUTO_UPDATE: "true" }, 15_000).out.match(/\d+\.\d+\.\d+[\w.-]*/)?.[0];
  const version = readiness.version ?? asked ?? "unknown";
  const last = ledger[name];
  if (!all && last?.version === version && last.gate === "pass") { lines.push(`- ${name} ${version}: unchanged since ${last.checkedAt.slice(0, 10)}, skipped`); continue; }
  if (dryRun) { lines.push(`- ${name} ${version}: would check (last passed: ${last ? `${last.version} on ${last.checkedAt.slice(0, 10)}` : "never"})`); continue; }

  const dir = mkdtempSync(join(realpathSync(tmpdir()), `ahelpa-drift-${name}-`));
  const env = { ...route.env, AHELPA_HOME: join(dir, "state"), AHELPA_TMP_DIR: join(dir, "runtime"), AHELPA_GATE_CLI: cli };
  // The gate's own scenario, sourced so only this helper runs.
  const gate = run(["bash", "-c", `set -euo pipefail; source scripts/closure-gate.sh; cd "$PROJECT_ROOT"
    GATE_DIR=${JSON.stringify(dir)}; GATE_FIXTURE_PROJECT="$PROJECT_ROOT/tests/fixtures/closure"; GATE_CLAUDE_PROJECT="$PROJECT_ROOT"
    trap '"$CLI" daemon stop >/dev/null 2>&1 || true' EXIT; run_gate "$@"`, "drift", ...route.gate], env, 15 * 60_000);
  writeFileSync(join(dir, "gate.log"), gate.out + gate.err);
  // Minimal launches: did the task need the extra Enter, and did any launch fail?
  const project = name === "claude" ? ROOT : join(ROOT, "tests", "fixtures", "closure");
  let nudged = 0; let failed = 0;
  for (let i = 0; i < launches; i++) {
    const launched = run([cli, "launch", name, "--task", "Write ok into summary.md, then finish.", "--project", project], env, 5 * 60_000);
    let result: { sessionId?: string; ownerToken?: string; submitNudged?: boolean } = {};
    try {
      if (launched.code !== 0) { failed++; continue; }
      result = JSON.parse(launched.out);
      if (result.submitNudged) nudged++;
      run([cli, "wait", result.sessionId!, "--timeout", "300"], env, 6 * 60_000);
    } catch {
      failed++;
    } finally {
      if (result.sessionId && result.ownerToken) run([cli, "kill", result.sessionId, "--token", result.ownerToken], env, 60_000);
    }
  }
  run([cli, "daemon", "stop"], env, 60_000);
  // Whatever a timeout or a failed parse left behind lives in this private runtime, which the user's own ahelpa
  // cannot see: close every helper the private state names.
  const stateDb = join(dir, "state", "state.db");
  if (existsSync(stateDb)) {
    const db = new Database(stateDb, { readonly: true });
    for (const { id } of db.prepare("select id from sessions").all() as { id: string }[]) run(["tmux", "kill-session", "-t", `=${id}`], {}, 10_000);
    db.close();
  }
  const failures = join(dir, "state", "launch-failures");
  const shapes: Record<string, number> = {};
  if (existsSync(failures)) {
    for (const row of JSON.parse(run(["bun", "run", "scripts/launch-failures.ts", "--dir", failures, "--json"], {}, 60_000).out || "[]")) {
      shapes[row.shape] = (shapes[row.shape] ?? 0) + 1;
    }
  }
  // Why helpers stopped, from the private archive: a provider limit ("Pi: rate limited (429)", usage_limit) is not a
  // driver fault, and the report should say so at a glance.
  const reasons: Record<string, number> = {};
  const archive = join(dir, "state", "archive");
  if (existsSync(archive)) {
    for (const id of readdirSync(archive)) {
      const message = join(archive, id, "message.json");
      if (!existsSync(message)) continue;
      const { status, reason } = JSON.parse(readFileSync(message, "utf8"));
      if (status !== "idle" && status !== "dead") reasons[reason ?? status] = (reasons[reason ?? status] ?? 0) + 1;
    }
  }
  // Verified only when the gate passed and every launch did.
  const entry: Entry = { version, checkedAt: new Date().toISOString(), gate: gate.code === 0 && failed === 0 ? "pass" : "fail", launches, nudged, failed, shapes };
  // Keep the last passing version when this one fails, so the next run checks it again.
  if (entry.gate === "pass" || !last) ledger[name] = entry;
  lines.push(`- ${name} ${version}: ${entry.gate === "pass" ? "verified" : "NOT verified"}; gate ${gate.code === 0 ? "pass" : "fail"}; ${launches} launches, ${nudged} needed the extra Enter, ${failed} failed${Object.keys(shapes).length ? ` (${Object.entries(shapes).map(([k, v]) => `${k} ${v}`).join(", ")})` : ""}${Object.keys(reasons).length ? `; stopped: ${Object.entries(reasons).map(([k, v]) => `${k} ×${v}`).join(", ")}` : ""}; evidence ${dir}`);
  if (gate.code !== 0) lines.push(`  last lines: ${(gate.out + gate.err).trim().split("\n").slice(-3).join(" | ").slice(0, 300)}`);
}

if (!dryRun) {
  mkdirSync(home, { recursive: true });
  writeFileSync(ledgerPath, JSON.stringify(ledger, null, 2) + "\n");
  mkdirSync(join(home, "drift"), { recursive: true });
  writeFileSync(join(home, "drift", `${new Date().toISOString().slice(0, 10)}.md`), lines.join("\n") + "\n");
}
console.log(lines.join("\n"));
process.exit(lines.some((l) => l.includes(": NOT verified")) ? 1 : 0);
