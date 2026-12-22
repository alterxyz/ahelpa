import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { publish, removeResultDir, ROUTES, run } from "../scripts/drift-check";
import { getDriver } from "../src/drivers/registry";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(realpathSync(tmpdir()), "drift-check-test-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });
const resultDir = (root: string, id: string) => {
  const path = join(dir, root, ".ahelpa", id);
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, "summary.md"), "ok");
  return path;
};

describe("drift-check", () => {
  test("removes only the named session's results, through a worktree link too", () => {
    const mine = resultDir("project", "codex-1"), other = resultDir("project", "codex-2");
    expect(removeResultDir(join(dir, "project"), "codex-1")).toBe(true);
    expect(existsSync(mine)).toBe(false);
    for (const id of ["", "..", ".", "../codex-2", "codex-2/"]) expect(removeResultDir(join(dir, "project"), id)).toBe(false);
    expect(existsSync(other)).toBe(true);

    const target = resultDir("main", "codex-3");
    symlinkSync(target, join(dir, "project", ".ahelpa", "codex-3"));
    expect(removeResultDir(join(dir, "project"), "codex-3")).toBe(true);
    expect(existsSync(target)).toBe(false);
  });

  test("leaves alone what a link outside .ahelpa points at", () => {
    resultDir("project", "codex-1");
    mkdirSync(join(dir, "precious"));
    symlinkSync(join(dir, "precious"), join(dir, "project", ".ahelpa", "codex-4"));
    writeFileSync(join(dir, "precious", "keep"), "");
    removeResultDir(join(dir, "project"), "codex-4");
    expect(existsSync(join(dir, "project", ".ahelpa", "codex-4"))).toBe(false);
    expect(existsSync(join(dir, "precious", "keep"))).toBe(true);
  });

  test("a write keeps the entries and report sections of another run", () => {
    const entry = { version: "1.0.0", checkedAt: "2026-12-22T00:00:00Z", gate: "pass" as const, launches: 1, nudged: 0, failed: 0, shapes: {} };
    const ledger = join(dir, "verified-versions.json");
    publish(dir, ledger, { codex: entry }, "# first\n");
    publish(dir, ledger, { grok: { ...entry, gate: "fail" } }, "# second\n");
    expect(Object.keys(JSON.parse(readFileSync(ledger, "utf8")))).toEqual(["codex", "grok"]);
    const report = readFileSync(join(dir, "drift", `${new Date().toISOString().slice(0, 10)}.md`), "utf8");
    expect(report).toBe("# first\n\n# second\n");
    expect(existsSync(join(dir, ".drift-write.lock"))).toBe(false);
  });

  test("a command past its limit ends with 124 and takes its children along", async () => {
    const started = Date.now();
    expect((await run(["bash", "-c", "sleep 30; echo late"], {}, 200)).code).toBe(124);
    expect(Date.now() - started).toBeLessThan(5000);
  });

  test("Pi helpers are checked on the model they launch by default", () => {
    for (const name of ["glm", "kimi", "minimax"]) {
      expect(ROUTES[name].env?.AHELPA_GATE_PI_MODEL).toBe(getDriver(name).launchProfiles!.profiles.worker!.model);
    }
  });
});
