import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { planLaunch } from "../src/commands/launch";
import { claudeCodeDriver } from "../src/drivers/claude-code";
import { mirageShellEnv, mirageWorkspaceConfig } from "../src/mirage-shell";
import { StateDB } from "../src/state";

describe("--shell mirage", () => {
  let root: string;
  let db: StateDB;
  let project: string;

  beforeEach(() => {
    root = mkdtempSync(join(realpathSync(tmpdir()), "ahelpa-mirage-"));
    project = join(root, "project");
    mkdirSync(project);
    db = new StateDB(join(root, "state.db"));
  });

  afterEach(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  test("the workspace mounts the project read-only, the results writable, and hides the host-run settings", () => {
    const delivery = join(project, ".ahelpa", "s1");
    const config = mirageWorkspaceConfig({ project, deliveryDir: delivery, taskFile: join(root, "tmp", "ahelpa-task-s1.md"), scratchDir: join(root, "tmp", "scratch", "s1") }) as any;
    expect(config.mounts[project].mode).toBe("read");
    expect(config.mounts[delivery].mode).toBe("write");
    expect(config.mounts[join(root, "tmp")].mode).toBe("read");
    expect(config.profile).toBe("reviewer");
    const hide: string[] = config.profiles.reviewer.paths.hide;
    expect(hide).toContain(join(delivery, "claude-settings.json"));
    expect(hide).toEqual(expect.arrayContaining([join(project, ".env"), join(project, "**", ".env")]));
    // Hiding a parent of the scratch mount would hide the helper's own scratch.
    expect(hide.some((path) => join(root, "tmp", "scratch", "s1").startsWith(path))).toBe(false);
    expect(config.profiles.reviewer.commands.gh).toBe("deny");
  });

  test("the claude command gets the mirage shell and only the Bash tool", () => {
    const command = claudeCodeDriver.buildLaunchCommand({ cwd: project, mirage: { workspace: "ahelpa-s1", shell: "/bin/mirage-bash" } });
    expect(command).toContain(`${mirageShellEnv("ahelpa-s1", "/bin/mirage-bash")} claude `);
    expect(command).toContain("--tools Bash --strict-mcp-config");
    expect(claudeCodeDriver.buildLaunchCommand({ cwd: project })).not.toContain("CLAUDE_CODE_SHELL");
  });

  test("the daemon address goes along only when set", () => {
    expect(mirageShellEnv("w", "/s", {})).toBe("CLAUDE_CODE_SHELL='/s' MIRAGE_WORKSPACE='w'");
    expect(mirageShellEnv("w", "/s", { MIRAGE_DAEMON_URL: "http://127.0.0.1:8766" })).toContain("MIRAGE_DAEMON_URL='http://127.0.0.1:8766'");
  });

  test("only a claude reviewer may ask for it", () => {
    const base = { db, task: "t", projectPath: project, parentId: "host", shell: "mirage" };
    expect(() => planLaunch({ ...base, agentType: "claude-code" })).toThrow(/--role reviewer/);
    expect(() => planLaunch({ ...base, agentType: "codex", role: "reviewer" })).toThrow(/claude helper/);
    expect(() => planLaunch({ ...base, agentType: "claude-code", role: "reviewer", shell: "bash" })).toThrow(/only mirage/);
  });

  test.skipIf(!Bun.which("mirage-bash"))("a claude reviewer launch command runs in the session's workspace", () => {
    const plan = planLaunch({ db, agentType: "claude-code", task: "t", projectPath: project, parentId: "host", role: "reviewer", shell: "mirage" });
    expect(plan.launchCmd).toContain(`MIRAGE_WORKSPACE='ahelpa-${plan.sessionId}'`);
  });
});
