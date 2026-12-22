#!/usr/bin/env bun
// Re-verify each helper whose CLI changed since it last passed here, so an upstream update is checked when it lands,
// not when a real helper first trips over it. Per changed helper, in a private runtime (never the user's sessions):
// the closure-gate scenario, then a few minimal launches that count the extra Enter (submitNudged) and sort any
// failed screen (scripts/launch-failures.ts). Passing versions go into <AHELPA_HOME>/verified-versions.json.
//
//   bun run scripts/drift-check.ts [--names claude,codex,...] [--all] [--launches 3] [--jobs 3] [--cli <abs path>] [--dry-run]
//
// Default names are the routes without a per-call price (subscriptions, flat plans, a free plan). kimi-code
// and deepseek-pi bill per use: name them to include them. Versions are read from install paths, never by running a CLI.
import { closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync, writeSync } from "fs";
import { tmpdir, homedir } from "os";
import { basename, dirname, join, resolve } from "path";
import { Database } from "bun:sqlite";
import { getDriver } from "../src/drivers/registry";
import { defaultRuntimeLayout } from "../src/runtime-layout";

const ROOT = resolve(import.meta.dir, "..");
// The Pi scenario takes its model from outside; hand it what the helper really launches.
const piGate = (name: string) => {
  const { model, effort } = getDriver(name).launchProfiles!.profiles.worker!;
  return { gate: ["deepseek-pi"], env: { AHELPA_GATE_PI_MODEL: model!, AHELPA_GATE_PI_EFFORT: effort! } };
};
export const ROUTES: Record<string, { gate: string[]; env?: Record<string, string>; free: boolean }> = {
  claude: { gate: ["claude", "worker"], free: true },
  codex: { gate: ["codex"], free: true },
  gemini: { gate: ["gemini"], free: true },
  mistral: { gate: ["mistral"], free: true },
  deepseek: { gate: ["deepseek"], free: true },
  devin: { gate: ["devin"], free: true },
  grok: { gate: ["grok"], free: true },
  glm: { ...piGate("glm"), free: true },
  kimi: { ...piGate("kimi"), free: true },
  minimax: { ...piGate("minimax"), free: true },
  "kimi-code": { gate: ["kimi-code"], free: false },
  "deepseek-pi": { gate: ["deepseek-pi"], free: false },
};

type Entry = { version: string; checkedAt: string; gate: "pass" | "fail"; launches: number; nudged: number; failed: number; shapes: Record<string, number> };
const SESSION_ID = /^[A-Za-z0-9_-]+$/;

// The gate is bash. Killing only that pid leaves the helper it started, so follow the children.
function killTree(pid: number) {
  try {
    const listed = Bun.spawnSync(["pgrep", "-P", String(pid)], { stdout: "pipe", stderr: "ignore" });
    for (const line of listed.stdout.toString().split("\n")) {
      const child = Number(line);
      if (Number.isInteger(child) && child > 0) killTree(child);
    }
  } catch {}
  try { process.kill(pid, "SIGKILL"); } catch {}
}

// SpawnSync's timeout became "exit 124". Kill the child, then keep reading both pipes so a full buffer cannot outlive it.
export async function run(cmd: string[], env: Record<string, string | undefined>, timeoutMs: number) {
  const proc = Bun.spawn(cmd, { cwd: ROOT, env: { ...process.env, ...env }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  let timedOut = false;
  const timer = setTimeout(() => {
    if (proc.exitCode !== null) return;
    timedOut = true;
    killTree(proc.pid);
  }, timeoutMs);
  try {
    const [out, err, exit] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { code: timedOut ? 124 : (typeof exit === "number" ? exit : 124), out, err };
  } catch (err) {
    if (timedOut) return { code: 124, out: "", err: err instanceof Error ? err.message : String(err) };
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function jobsFrom(args: string[]): number {
  const i = args.indexOf("--jobs");
  if (i < 0) return 3;
  const raw = args[i + 1];
  if (raw !== undefined && /^[1-9]\d*$/.test(raw)) {
    const n = Number(raw);
    if (Number.isSafeInteger(n) && n > 0) return n;
  }
  console.error(`--jobs must be a positive integer (got ${raw === undefined ? "nothing" : raw})`);
  process.exit(2);
}

function atomicWrite(path: string, text: string) {
  const tmp = join(dirname(path), `.${basename(path)}.${process.pid}.tmp`);
  writeFileSync(tmp, text);
  try { renameSync(tmp, path); }
  catch (err) { try { unlinkSync(tmp); } catch {} throw err; }
}

function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (err) { return (err as NodeJS.ErrnoException).code === "EPERM"; }
}

// Two runs can both pass a bare re-read and the later rename drops the earlier one's keys. The lock is that window.
function withDriftLock(home: string, body: () => void) {
  const lock = join(home, ".drift-write.lock");
  const deadline = Date.now() + 30_000;
  for (;;) {
    try {
      const fd = openSync(lock, "wx");
      writeSync(fd, String(process.pid));
      closeSync(fd);
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      let fresh = false;
      try { fresh = Date.now() - statSync(lock).mtimeMs < 1000; } catch { fresh = false; }
      let pid = 0;
      try { pid = Number(readFileSync(lock, "utf8")); } catch {}
      if (fresh || (pid > 0 && pidAlive(pid))) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${lock}`);
        Bun.sleepSync(25);
        continue;
      }
      try { unlinkSync(lock); } catch {}
    }
  }
  try { body(); }
  finally { try { unlinkSync(lock); } catch {} }
}

export function publish(home: string, ledgerPath: string, changes: Record<string, Entry>, section: string) {
  mkdirSync(home, { recursive: true });
  withDriftLock(home, () => {
    if (Object.keys(changes).length) {
      const fresh = existsSync(ledgerPath) ? JSON.parse(readFileSync(ledgerPath, "utf8")) : {};
      if (fresh === null || typeof fresh !== "object" || Array.isArray(fresh)) throw new Error(`invalid ledger ${ledgerPath}`);
      for (const [name, entry] of Object.entries(changes)) fresh[name] = entry;
      atomicWrite(ledgerPath, JSON.stringify(fresh, null, 2) + "\n");
    }
    const driftDir = join(home, "drift");
    mkdirSync(driftDir, { recursive: true });
    const reportPath = join(driftDir, `${new Date().toISOString().slice(0, 10)}.md`);
    const existing = existsSync(reportPath) ? readFileSync(reportPath, "utf8") : "";
    const prefix = existing.length === 0 ? "" : `${existing.endsWith("\n") ? existing : existing + "\n"}\n`;
    atomicWrite(reportPath, prefix + section);
  });
}

// True when the session's result directory is gone. A linked worktree leaves a symlink at the usual path.
export function removeResultDir(project: string, sessionId: string): boolean {
  if (!SESSION_ID.test(sessionId)) return false;
  const entry = join(project, ".ahelpa", sessionId);
  if (basename(entry) !== sessionId || basename(dirname(entry)) !== ".ahelpa") return false;
  let st;
  try { st = lstatSync(entry); } catch { return true; }
  if (st.isSymbolicLink()) {
    let target: string | undefined;
    try { target = realpathSync(entry); } catch { target = undefined; }
    unlinkSync(entry);
    if (!target) return true;
    // A linked worktree's target is <checkout>/.ahelpa/<id>. Anything else is not this session's results.
    if (basename(target) !== sessionId || basename(dirname(target)) !== ".ahelpa") return true;
    rmSync(target, { recursive: true, force: true });
    return true;
  }
  if (!st.isDirectory()) return false;
  rmSync(entry, { recursive: true, force: true });
  return true;
}

function removeTemp(dir: string, name: string) {
  if (!basename(dir).startsWith(`ahelpa-drift-${name}-`)) throw new Error(`refusing to remove ${dir}`);
  rmSync(dir, { recursive: true, force: true });
}

async function each<T, R>(items: T[], jobs: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  if (items.length === 0) return out;
  let next = 0;
  async function worker() {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(jobs, items.length) }, () => worker()));
  return out;
}

function finish(lines: string[], change?: Entry) {
  console.error(`drift: ${lines[0].replace(/^- /, "")}`);
  return { lines, change };
}

async function checkOne(name: string, last: Entry | undefined, opt: { all: boolean; dryRun: boolean; launches: number; cli: string }) {
  const route = ROUTES[name];
  if (!route) return finish([`- ${name}: unknown name (known: ${Object.keys(ROUTES).join(", ")})`]);
  const readiness = getDriver(name).checkReadiness?.(ROOT);
  if (!readiness?.executable) return finish([`- ${name}: not installed, skipped`]);
  // Some installs carry no readable version (Claude's native installer, agy): this script runs the CLI anyway, so ask it.
  const asked = readiness.version ? undefined
    : (await run([readiness.executable, "--version"], { AHELPA_DRIFT: "1", AGY_CLI_DISABLE_AUTO_UPDATE: "true" }, 15_000)).out.match(/\d+\.\d+\.\d+[\w.-]*/)?.[0];
  const version = readiness.version ?? asked ?? "unknown";
  if (!opt.all && last?.version === version && last.gate === "pass") return finish([`- ${name} ${version}: unchanged since ${last.checkedAt.slice(0, 10)}, skipped`]);
  if (opt.dryRun) return finish([`- ${name} ${version}: would check (last passed: ${last ? `${last.version} on ${last.checkedAt.slice(0, 10)}` : "never"})`]);

  const dir = mkdtempSync(join(realpathSync(tmpdir()), `ahelpa-drift-${name}-`));
  const env = { ...route.env, AHELPA_HOME: join(dir, "state"), AHELPA_TMP_DIR: join(dir, "runtime"), AHELPA_GATE_CLI: opt.cli };
  // The gate's own scenario, sourced so only this helper runs.
  const gate = await run(["bash", "-c", `set -euo pipefail; source scripts/closure-gate.sh; cd "$PROJECT_ROOT"
    GATE_DIR=${JSON.stringify(dir)}; GATE_FIXTURE_PROJECT="$PROJECT_ROOT/tests/fixtures/closure"; GATE_CLAUDE_PROJECT="$PROJECT_ROOT"
    trap '"$CLI" daemon stop >/dev/null 2>&1 || true' EXIT; run_gate "$@"`, "drift", ...route.gate], env, 15 * 60_000);
  writeFileSync(join(dir, "gate.log"), gate.out + gate.err);
  // Minimal launches: did the task need the extra Enter, and did any launch fail?
  const project = name === "claude" ? ROOT : join(ROOT, "tests", "fixtures", "closure");
  let nudged = 0; let failed = 0;
  const sessionIds: string[] = [];
  for (let i = 0; i < opt.launches; i++) {
    const launched = await run([opt.cli, "launch", name, "--task", "Write ok into summary.md, then finish.", "--project", project], env, 5 * 60_000);
    let result: { sessionId?: string; ownerToken?: string; submitNudged?: boolean } = {};
    try {
      if (launched.code !== 0) { failed++; continue; }
      result = JSON.parse(launched.out);
      if (typeof result.sessionId === "string") sessionIds.push(result.sessionId);
      if (result.submitNudged) nudged++;
      await run([opt.cli, "wait", result.sessionId!, "--timeout", "300"], env, 6 * 60_000);
    } catch {
      failed++;
    } finally {
      if (result.sessionId && result.ownerToken) await run([opt.cli, "kill", result.sessionId, "--token", result.ownerToken], env, 60_000);
    }
  }
  await run([opt.cli, "daemon", "stop"], env, 60_000);
  // Whatever a timeout or a failed parse left behind lives in this private runtime, which the user's own ahelpa
  // cannot see: close every helper the private state names. The temp folder stays until that is done.
  const stateDb = join(dir, "state", "state.db");
  if (existsSync(stateDb)) {
    const db = new Database(stateDb, { readonly: true });
    try {
      for (const { id } of db.prepare("select id from sessions").all() as { id: string }[]) await run(["tmux", "kill-session", "-t", `=${id}`], {}, 10_000);
    } finally {
      db.close();
    }
  }
  const failures = join(dir, "state", "launch-failures");
  const shapes: Record<string, number> = {};
  if (existsSync(failures)) {
    for (const row of JSON.parse((await run(["bun", "run", "scripts/launch-failures.ts", "--dir", failures, "--json"], {}, 60_000)).out || "[]")) {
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
  const verified = gate.code === 0 && failed === 0;
  const entry: Entry = { version, checkedAt: new Date().toISOString(), gate: verified ? "pass" : "fail", launches: opt.launches, nudged, failed, shapes };
  const kept: string[] = [];
  if (verified) {
    for (const id of [...new Set(sessionIds)]) {
      const path = join(project, ".ahelpa", id);
      try { if (!removeResultDir(project, id)) kept.push(path); }
      catch { kept.push(path); }
    }
    try { removeTemp(dir, name); }
    catch { kept.push(dir); }
  } else {
    kept.push(dir);
  }
  const shapeText = Object.keys(shapes).length ? ` (${Object.entries(shapes).map(([k, v]) => `${k} ${v}`).join(", ")})` : "";
  const reasonText = Object.keys(reasons).length ? `; stopped: ${Object.entries(reasons).map(([k, v]) => `${k} ×${v}`).join(", ")}` : "";
  const evidence = kept.length ? `; evidence ${kept.join(", ")}` : "";
  const lines = [`- ${name} ${version}: ${verified ? "verified" : "NOT verified"}; gate ${gate.code === 0 ? "pass" : "fail"}; ${opt.launches} launches, ${nudged} needed the extra Enter, ${failed} failed${shapeText}${reasonText}${evidence}`];
  if (gate.code !== 0) lines.push(`  last lines: ${(gate.out + gate.err).trim().split("\n").slice(-3).join(" | ").slice(0, 300)}`);
  return finish(lines, verified || !last ? entry : undefined);
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  const flag = (name: string) => { const i = args.indexOf(name); return i < 0 ? undefined : args[i + 1]; };
  const names = flag("--names")?.split(",").map((n) => n.trim()).filter(Boolean) ?? Object.keys(ROUTES).filter((n) => ROUTES[n].free);
  const launches = Number(flag("--launches") ?? 3);
  const all = args.includes("--all");
  const dryRun = args.includes("--dry-run");
  const jobs = jobsFrom(args);
  const installed = join(homedir(), ".ahelpa", "bin", "ahelpa");
  const cli = flag("--cli") ?? (existsSync(installed) ? installed : join(ROOT, "dist", "ahelpa"));
  const home = defaultRuntimeLayout.ahelpaHomeDir();
  const ledgerPath = join(home, "verified-versions.json");
  const ledger: Record<string, Entry> = existsSync(ledgerPath) ? JSON.parse(readFileSync(ledgerPath, "utf8")) : {};
  const started = new Date().toISOString();
  const checked = await each(names, jobs, (name) => checkOne(name, ledger[name], { all, dryRun, launches, cli }));
  const lines = [`# Drift check ${started}`, "", `cli: ${cli}`, "", ...checked.flatMap((item) => item.lines)];
  if (!dryRun) {
    const changes: Record<string, Entry> = {};
    for (const [i, name] of names.entries()) {
      const change = checked[i].change;
      if (change) changes[name] = change;
    }
    publish(home, ledgerPath, changes, lines.join("\n") + "\n");
  }
  console.log(lines.join("\n"));
  return lines.some((l) => l.includes(": NOT verified")) ? 1 : 0;
}

if (import.meta.main) {
  main().then((code) => {
    process.exit(code);
  }, (err) => {
    console.error(err);
    process.exit(1);
  });
}
