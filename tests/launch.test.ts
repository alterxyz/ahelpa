import { VERSION } from "../src/version";
import { describe, test, expect, afterEach, beforeEach, spyOn, mock } from "bun:test";
import { StateDB } from "../src/state";
import { Tmux } from "../src/tmux";
import { createWorktree, executeLaunch, launch, planLaunch, removeWorktree, resume, tempPointerWarning, worktreePathFor } from "../src/commands/launch";
import { $ } from "bun";
import { FIFO } from "../src/fifo";
import * as daemon from "../src/daemon";
import { unlinkSync, existsSync, mkdtempSync, rmSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { defaultRuntimeLayout } from "../src/runtime-layout";
import { join, relative, resolve } from "path";
import { shellEscape } from "../src/shell";

let TEST_DB: string;
let TEST_PROJECT: string;
let scratch: string;

describe("launch", () => {
  let db: StateDB;

  beforeEach(() => {
    scratch = mkdtempSync(join(realpathSync(tmpdir()), "ahelpa-launch-"));
    TEST_DB = join(scratch, "state.db");
    TEST_PROJECT = join(scratch, "project");
  });

  afterEach(() => {
    mock.restore();
    try { db.close(); } catch {}
    rmSync(scratch, { recursive: true, force: true });
  });

  test("creates session with correct shape and records in SQLite", async () => {
    mkdirSync(TEST_PROJECT, { recursive: true });
    db = new StateDB(TEST_DB);
    // A scripted Claude screen instead of the real CLI and the user's tmux
    // server; tests/e2e.test.ts drives a real tmux end to end.
    spyOn(daemon, "isDaemonRunning").mockReturnValue(true);
    const created = spyOn(Tmux, "create").mockResolvedValue();
    let taskSent = false;
    spyOn(Tmux, "sendKeys").mockImplementation(async (_id, text) => {
      if (text.includes("Please read and complete")) taskSent = true;
    });
    spyOn(Tmux, "capture").mockImplementation(async () => taskSent
      ? "❯ Please read and complete the task described in a file.\n⏺ Working"
      : "❯\n0 tokens");
    spyOn(FIFO, "create").mockResolvedValue();
    spyOn(Bun, "sleep").mockResolvedValue();

    const result = await launch({
      db,
      agentType: "claude-code",
      task: "echo hello",
      projectPath: TEST_PROJECT,
      parentId: "test-parent",
      label: "test-launch",
    });

    // sessionId starts with driver prefix
    expect(result.sessionId).toMatch(/^claude-/);

    // ownerToken is 32 hex chars (two UUIDs stripped of dashes = 32 chars each)
    expect(result.ownerToken).toHaveLength(32);
    expect(result.ownerToken).toMatch(/^[0-9a-f]{32}$/);

    // tmuxSession is the same as sessionId
    expect(result.tmuxSession).toBe(result.sessionId);

    // session is recorded in SQLite with status "running"
    const record = db.getSession(result.sessionId);
    expect(record).not.toBeNull();
    expect(record!.status).toBe("running");
    expect(record!.agentType).toBe("claude-code");
    expect(record!.task).toBe("echo hello");
    expect(record!.projectPath).toBe(TEST_PROJECT);
    expect(record!.ownerToken).toBe(result.ownerToken);
    expect(record!.label).toBe("test-launch");

    // the tmux session is created under the session ID
    expect(created).toHaveBeenCalledTimes(1);
    expect(created.mock.calls[0]![0]).toBe(result.sessionId);
  });

  test("auto-starts daemon when it is not already running", async () => {
    mkdirSync(TEST_PROJECT, { recursive: true });
    db = new StateDB(TEST_DB);

    const callOrder: string[] = [];
    spyOn(daemon, "isDaemonRunning").mockReturnValue(false);
    const createSessionSpy = spyOn(db, "createSession").mockImplementation((input) => {
      callOrder.push("db");
      return StateDB.prototype.createSession.call(db, input);
    });
    const startDaemonSpy = spyOn(daemon, "startDaemon").mockImplementation(() => {
      callOrder.push("daemon");
    });
    spyOn(Tmux, "create").mockResolvedValue();
    let taskSent = false;
    spyOn(Tmux, "sendKeys").mockImplementation(async (_id, text) => {
      if (text.includes("Please read and complete")) taskSent = true;
    });
    spyOn(Tmux, "capture").mockImplementation(async () => taskSent
      ? "❯ Please read and complete the task described in a file.\n⏺ Working"
      : "❯\n0 tokens");
    spyOn(FIFO, "create").mockResolvedValue();
    spyOn(Bun, "sleep").mockResolvedValue();

    const result = await launch({
      db,
      agentType: "claude-code",
      task: "echo hello",
      projectPath: TEST_PROJECT,
      parentId: "test-parent",
    });

    expect(createSessionSpy).toHaveBeenCalledTimes(1);
    expect(startDaemonSpy).toHaveBeenCalledTimes(1);
    expect(callOrder).toEqual(["db", "daemon"]);
  });

  test("injects session identity and max depth into helper environment", async () => {
    mkdirSync(TEST_PROJECT, { recursive: true });
    db = new StateDB(TEST_DB);

    spyOn(daemon, "isDaemonRunning").mockReturnValue(true);
    const tmuxCreateSpy = spyOn(Tmux, "create").mockResolvedValue();
    let taskSent = false;
    const sendKeysSpy = spyOn(Tmux, "sendKeys").mockImplementation(async (_id, text) => {
      if (text.includes("Please read and complete")) taskSent = true;
    });
    let captures = 0;
    spyOn(Tmux, "capture").mockImplementation(async () => {
      captures++;
      if (captures === 1) {
        return "• Starting MCP servers (0/2): codex_apps, vercel";
      }
      if (!taskSent) return "› Implement {feature}";
      return "› Please read and complete the task described in a file.\nWorking (1s)";
    });
    spyOn(FIFO, "create").mockResolvedValue();
    spyOn(Bun, "sleep").mockResolvedValue();

    const result = await launch({
      db,
      agentType: "codex",
      task: "echo hello",
      projectPath: TEST_PROJECT,
      parentId: "test-parent",
    });

    expect(tmuxCreateSpy).toHaveBeenCalledTimes(1);
    const launchCommand = tmuxCreateSpy.mock.calls[0]?.[1];
    expect(launchCommand).toContain(`export AHELPA_PARENT_ID=${result.sessionId}`);
    expect(launchCommand).toContain("AHELPA_MAX_NESTING_DEPTH=4");
    expect(launchCommand).toContain("AHELPA_MAX_ACTIVE_PER_TREE=8");
    expect(launchCommand).toContain(" --dangerously-bypass-approvals-and-sandbox");
    expect(sendKeysSpy).toHaveBeenCalledTimes(1);
    const instruction = sendKeysSpy.mock.calls[0]?.[1];
    expect(instruction).toContain("Please read and complete the task described in");
    expect(instruction).toContain(`${defaultRuntimeLayout.tmpDir}/ahelpa-task-`);
    expect(instruction).toContain(`${TEST_PROJECT}/.ahelpa/${result.sessionId}`);
    expect(instruction).toContain(`${TEST_PROJECT}/.ahelpa/${result.sessionId}/summary.md`);
    expect(instruction).toContain(`${TEST_PROJECT}/.ahelpa/${result.sessionId}/artifacts`);
    expect(existsSync(`${TEST_PROJECT}/.ahelpa/${result.sessionId}/artifacts`)).toBe(true);
  });

  test("keeps an unsupported Codex model turn for daemon error settlement", async () => {
    mkdirSync(TEST_PROJECT, { recursive: true });
    db = new StateDB(TEST_DB);

    spyOn(daemon, "isDaemonRunning").mockReturnValue(true);
    spyOn(Tmux, "create").mockResolvedValue();
    let taskSent = false;
    spyOn(Tmux, "sendKeys").mockImplementation(async (_id, text) => {
      if (text.includes("Please read and complete")) taskSent = true;
    });
    spyOn(Tmux, "capture").mockImplementation(async () => taskSent
      ? [
          "› Please read and complete the task described in /tmp/ahelpa/task.md.",
          "ERROR: {\"type\":\"error\",\"status\":400,\"error\":{\"message\":\"The 'gpt-5.6' model is not supported when using Codex with a ChatGPT account.\"}}",
          "› Explain this codebase",
        ].join("\n")
      : "› Implement {feature}");
    spyOn(FIFO, "create").mockResolvedValue();
    spyOn(Bun, "sleep").mockResolvedValue();

    const result = await launch({
      db,
      agentType: "codex",
      task: "review with requested model",
      projectPath: TEST_PROJECT,
      parentId: "test-parent",
      model: "gpt-5.6",
    });

    expect(db.getSession(result.sessionId)?.status).toBe("running");
  });

  test("planLaunch returns a data object without side effects", () => {
    mkdirSync(TEST_PROJECT, { recursive: true });
    db = new StateDB(TEST_DB);

    const plan = planLaunch({
      db,
      agentType: "claude-code",
      task: "plan only",
      projectPath: TEST_PROJECT,
      parentId: "test-parent",
      label: "plan-test",
    });

    expect(plan.sessionId).toMatch(/^claude-/);
    expect(plan.ownerToken).toHaveLength(32);
    expect(plan.driver.name).toBe("claude");
    expect(plan.launchCmd).toContain("claude --dangerously-skip-permissions");
    expect(plan.fileHandoff.taskInstruction).toContain("Please read and complete the task described in");
    expect(plan.fileHandoff.sessionDeliveryDir).toContain(`${TEST_PROJECT}/.ahelpa/`);
    expect(plan.input.task).toBe("plan only");
    expect(existsSync(`${TEST_PROJECT}/.ahelpa`)).toBe(false);
    expect(db.listSessions()).toHaveLength(0);
  });

  test("short tasks pointing at temp files get a traceability warning; long tasks do not", () => {
    expect(tempPointerWarning("请完整读取 /private/tmp/review-task.md 并执行")).toMatch(/--file/);
    expect(tempPointerWarning("read /tmp/x.md")).toMatch(/--file/);
    expect(tempPointerWarning(`see ${process.env.HOME}/scratchpad/task.md`)).toMatch(/--file/);
    expect(tempPointerWarning("Refactor the auth module and add tests")).toBeUndefined();
    expect(tempPointerWarning("Fix cleanup of /tmp/out.log", true)).toBeUndefined();
    expect(tempPointerWarning(`${"x".repeat(700)} output goes to /tmp/out.log`)).toBeUndefined();
  });

  test("planLaunch with --worktree targets a sibling worktree, records the source, and keeps results in the source repo", async () => {
    mkdirSync(TEST_PROJECT, { recursive: true });
    await $`git -C ${TEST_PROJECT} init -q`.quiet();
    await $`git -C ${TEST_PROJECT} -c user.email=t@t -c user.name=t commit -q --allow-empty -m init`.quiet();
    db = new StateDB(TEST_DB);

    try {
      const plan = planLaunch({
        db, agentType: "codex", task: "isolated", projectPath: TEST_PROJECT, parentId: "test-parent", worktree: true,
      });

      expect(plan.worktreeSource).toBe(TEST_PROJECT);
      expect(plan.input.projectPath).toBe(worktreePathFor(TEST_PROJECT, plan.sessionId));
      expect(plan.input.projectPath).toBe(`${TEST_PROJECT}-worktrees/${plan.sessionId}`);
      // The worktree does not exist yet, and `git worktree remove` would take
      // its .ahelpa/ along: the results are planned in the source repository.
      // (realpath: /tmp is /private/tmp on macOS, and the source is reported canonical.)
      const source = realpathSync(TEST_PROJECT);
      expect(plan.deliveryRoot).toBe(source);
      expect(plan.fileHandoff.projectDeliveryDir).toBe(`${source}/.ahelpa`);
      expect(plan.fileHandoff.sessionDeliveryDir).toBe(`${source}/.ahelpa/${plan.sessionId}`);
      expect(plan.fileHandoff.sessionDeliveryDir).not.toStartWith(plan.input.projectPath);
      expect(plan.fileHandoff.compatLink).toBe(`${plan.input.projectPath}/.ahelpa/${plan.sessionId}`);
      expect(plan.launchCmd).toContain(shellEscape(plan.input.projectPath));
      expect(plan.launchCmd).toContain(`${source}/.ahelpa/${plan.sessionId}`);
    } finally {
      rmSync(`${TEST_PROJECT}-worktrees`, { recursive: true, force: true });
    }
  });

  test("planLaunch with --worktree on a source with no main checkout keeps results in the worktree", () => {
    mkdirSync(TEST_PROJECT, { recursive: true });
    db = new StateDB(TEST_DB);

    const plan = planLaunch({
      db, agentType: "codex", task: "isolated", projectPath: TEST_PROJECT, parentId: "test-parent", worktree: true,
    });

    expect(plan.deliveryRoot).toBeUndefined();
    expect(plan.fileHandoff.sessionDeliveryDir).toBe(`${plan.input.projectPath}/.ahelpa/${plan.sessionId}`);
    expect(plan.fileHandoff.compatLink).toBeNull();
  });

  test("planLaunch with --after links the previous hand and rejects an unknown one", () => {
    mkdirSync(TEST_PROJECT, { recursive: true });
    db = new StateDB(TEST_DB);
    db.createSession({ id: "codex-prev", parentId: "p", agentType: "codex", task: "first", ownerToken: "tok", projectPath: TEST_PROJECT });

    const plan = planLaunch({
      db, agentType: "codex", task: "second", projectPath: TEST_PROJECT, parentId: "test-parent", after: "codex-prev", check: "bun test",
    });
    expect(plan.handoffContext).toEqual({
      role: "worker",
      check: "bun test",
      previous: {
        sessionId: "codex-prev",
        taskCopyPath: `${TEST_PROJECT}/.ahelpa/codex-prev/task.md`,
        summaryPath: `${TEST_PROJECT}/.ahelpa/codex-prev/summary.md`,
        artifactsDir: `${TEST_PROJECT}/.ahelpa/codex-prev/artifacts`,
      },
    });

    expect(() => planLaunch({
      db, agentType: "codex", task: "second", projectPath: TEST_PROJECT, parentId: "test-parent", after: "codex-nope",
    })).toThrow("--after session not found: codex-nope");

    db.createSession({ id: "codex-legacy", parentId: "p", agentType: "codex", task: "old", ownerToken: "tok", projectPath: "." });
    expect(() => planLaunch({
      db, agentType: "codex", task: "second", projectPath: TEST_PROJECT, parentId: "test-parent", after: "codex-legacy",
    })).toThrow("stores a relative project path");
  });

  test("a worktree created for a launch is reclaimed when tmux creation fails", async () => {
    mkdirSync(TEST_PROJECT, { recursive: true });
    await $`git -C ${TEST_PROJECT} init -q`.quiet();
    await $`git -C ${TEST_PROJECT} -c user.email=t@t -c user.name=t commit -q --allow-empty -m init`.quiet();
    db = new StateDB(TEST_DB);
    const plan = planLaunch({ db, agentType: "kimi-code", task: "isolated", projectPath: TEST_PROJECT, parentId: "test-parent", worktree: true });
    spyOn(Tmux, "create").mockRejectedValue(new Error("tmux create failed"));

    try {
      await expect(executeLaunch(plan)).rejects.toThrow("tmux create failed");
      expect(existsSync(plan.input.projectPath)).toBe(false);
      expect((await $`git -C ${TEST_PROJECT} branch --list ${`ahelpa/${plan.sessionId}`}`.text()).trim()).toBe("");
      expect(await $`git -C ${TEST_PROJECT} worktree list`.text()).not.toContain(plan.sessionId);
    } finally {
      rmSync(`${TEST_PROJECT}-worktrees`, { recursive: true, force: true });
    }
  });

  test("a worktree whose checkout hook fails leaves no directory, registration, or branch behind", async () => {
    mkdirSync(`${TEST_PROJECT}/.git-hooks`, { recursive: true });
    await $`git -C ${TEST_PROJECT} init -q`.quiet();
    await $`git -C ${TEST_PROJECT} -c user.email=t@t -c user.name=t commit -q --allow-empty -m init`.quiet();
    writeFileSync(`${TEST_PROJECT}/.git/hooks/post-checkout`, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const path = worktreePathFor(TEST_PROJECT, "codex-hook");

    try {
      await expect(createWorktree(TEST_PROJECT, path, "codex-hook")).rejects.toThrow("git worktree add failed");
      expect(existsSync(path)).toBe(false);
      expect((await $`git -C ${TEST_PROJECT} branch --list ahelpa/codex-hook`.text()).trim()).toBe("");
      expect(await $`git -C ${TEST_PROJECT} worktree list`.text()).not.toContain("codex-hook");
    } finally {
      rmSync(`${TEST_PROJECT}-worktrees`, { recursive: true, force: true });
    }
  });

  test("createWorktree adds a branch-backed sibling worktree and removeWorktree reclaims it", async () => {
    mkdirSync(TEST_PROJECT, { recursive: true });
    await $`git -C ${TEST_PROJECT} init -q`.quiet();
    await $`git -C ${TEST_PROJECT} -c user.email=t@t -c user.name=t commit -q --allow-empty -m init`.quiet();
    const path = worktreePathFor(TEST_PROJECT, "codex-wt1");
    try {
      await createWorktree(TEST_PROJECT, path, "codex-wt1");
      expect(existsSync(`${path}/.git`)).toBe(true);
      expect((await $`git -C ${path} branch --show-current`.text()).trim()).toBe("ahelpa/codex-wt1");
      await expect(createWorktree(TEST_PROJECT, path, "codex-wt1")).rejects.toThrow("Worktree path already exists");
    } finally {
      await removeWorktree(TEST_PROJECT, path, "codex-wt1");
      rmSync(`${TEST_PROJECT}-worktrees`, { recursive: true, force: true });
    }
    expect(existsSync(path)).toBe(false);
    expect((await $`git -C ${TEST_PROJECT} branch --list ahelpa/codex-wt1`.text()).trim()).toBe("");
    await expect(createWorktree("/tmp", "/tmp/ahelpa-never", "x")).rejects.toThrow("--worktree requires a git repository");
  });

  test("planLaunch safe mode omits danger flags", () => {
    mkdirSync(TEST_PROJECT, { recursive: true });
    db = new StateDB(TEST_DB);

    const plan = planLaunch({
      db,
      agentType: "codex",
      task: "plan safe",
      projectPath: TEST_PROJECT,
      parentId: "test-parent",
      safe: true,
    });

    expect(plan.launchCmd).toContain(" -s workspace-write -a never");
    expect(plan.launchCmd).not.toContain("--dangerously-bypass");
    expect(plan.launchCmd).not.toContain("--dangerously-skip-permissions");
    // Results are inside the project here; nothing outside needs granting.
    expect(plan.launchCmd).not.toContain("--add-dir");
  });

  test("planLaunch passes model and effort to the driver launch command", () => {
    mkdirSync(TEST_PROJECT, { recursive: true });
    db = new StateDB(TEST_DB);

    const plan = planLaunch({
      db,
      agentType: "codex",
      task: "plan model",
      projectPath: TEST_PROJECT,
      parentId: "test-parent",
      model: "gpt-5.5",
      effort: "high",
    });

    expect(plan.launchCmd).toContain("--model 'gpt-5.5'");
    expect(plan.launchCmd).toContain("-c 'model_reasoning_effort=\"high\"'");
    expect(plan.input.model).toBe("gpt-5.5");
    expect(plan.input.effort).toBe("high");
  });

  test.each([
    { agentType: "codex", role: undefined, expectedRole: "worker", model: "gpt-6.3-astra", effort: "medium" },
    { agentType: "claude-code", role: undefined, expectedRole: "advisor", model: "claude-fable-5-2", effort: "medium" },
    { agentType: "claude-code", role: "worker" as const, expectedRole: "worker", model: "claude-sonnet-5-5", effort: "high" },
    { agentType: "kimi-code", role: undefined, expectedRole: undefined, model: undefined, effort: undefined },
  ])("launch persists and returns the effective $agentType profile ($role)", async ({ agentType, role, expectedRole, model, effort }) => {
    mkdirSync(TEST_PROJECT, { recursive: true });
    db = new StateDB(TEST_DB);
    const plan = planLaunch({ db, agentType, role, task: "task", projectPath: TEST_PROJECT, parentId: "test-parent" });
    const create = spyOn(Tmux, "create").mockResolvedValue();
    spyOn(Tmux, "capture").mockResolvedValue("");
    spyOn(Tmux, "sendKeys").mockResolvedValue();
    spyOn(plan.driver, "prepareForTask").mockResolvedValue();
    spyOn(plan.driver, "afterTaskSubmitted").mockResolvedValue(true);
    spyOn(FIFO, "create").mockResolvedValue();
    spyOn(daemon, "isDaemonRunning").mockReturnValue(true);

    const result = await executeLaunch(plan);

    expect(plan.input.role).toBe(expectedRole);
    expect(plan.input.model).toBe(model);
    expect(plan.input.effort).toBe(effort);
    expect(db.getSession(result.sessionId)).toMatchObject({ role: expectedRole ?? null, model: model ?? null, effort: effort ?? null });
    expect(result.role).toBe(expectedRole);
    expect(result.model).toBe(model);
    expect(result.effort).toBe(effort);
    if (model) expect(create.mock.calls[0]?.[1]).toContain(shellEscape(model));
    else {
      expect(create.mock.calls[0]?.[1]).not.toContain("--model");
      expect(result).not.toHaveProperty("role");
      expect(result).not.toHaveProperty("model");
      expect(result).not.toHaveProperty("effort");
    }
  });

  test("launch persists explicit model and effort overrides along with the chosen role", async () => {
    mkdirSync(TEST_PROJECT, { recursive: true });
    db = new StateDB(TEST_DB);
    const plan = planLaunch({ db, agentType: "claude-code", role: "worker", model: "custom-model", effort: "low",
      task: "task", projectPath: TEST_PROJECT, parentId: "test-parent" });
    spyOn(Tmux, "create").mockResolvedValue();
    spyOn(Tmux, "capture").mockResolvedValue("");
    spyOn(Tmux, "sendKeys").mockResolvedValue();
    spyOn(plan.driver, "prepareForTask").mockResolvedValue();
    spyOn(plan.driver, "afterTaskSubmitted").mockResolvedValue(true);
    spyOn(FIFO, "create").mockResolvedValue();
    spyOn(daemon, "isDaemonRunning").mockReturnValue(true);

    const result = await executeLaunch(plan);

    expect(result).toMatchObject({ role: "worker", model: "custom-model", effort: "low" });
    expect(db.getSession(result.sessionId)).toMatchObject({ role: "worker", model: "custom-model", effort: "low" });
    expect(plan.launchCmd).toContain("--model 'custom-model'");
    expect(plan.launchCmd).toContain("--effort 'low'");
  });

  test("nested helper launches inherit the active absolute runtime roots", () => {
    mkdirSync(TEST_PROJECT, { recursive: true });
    db = new StateDB(TEST_DB);
    const plan = planLaunch({
      db,
      agentType: "codex",
      task: "nested isolation",
      projectPath: TEST_PROJECT,
      parentId: "test-parent",
    });

    expect(plan.launchCmd).toContain(`AHELPA_HOME=${shellEscape(defaultRuntimeLayout.ahelpaHomeDir())}`);
    expect(plan.launchCmd).toContain(`AHELPA_TMP_DIR=${shellEscape(defaultRuntimeLayout.tmpDir)}`);
    const scratch = shellEscape(defaultRuntimeLayout.scratchDir(plan.sessionId));
    expect(plan.launchCmd).toContain(`AHELPA_SCRATCH=${scratch}`);
    expect(plan.launchCmd).toContain(`TMPDIR=${scratch}`);
  });

  test.each(["missing", "file"])("rejects a %s project before creating a terminal or handoff files", async (kind) => {
    mkdirSync(TEST_PROJECT, { recursive: true });
    db = new StateDB(TEST_DB);
    const projectPath = `${TEST_PROJECT}/${kind}`;
    if (kind === "file") writeFileSync(projectPath, "regular file");
    const create = spyOn(Tmux, "create").mockResolvedValue();

    await expect(launch({ db, agentType: "codex", task: "task", projectPath, parentId: "test-parent" }))
      .rejects.toThrow(kind === "missing" ? "ENOENT" : "must be a directory");

    expect(create).not.toHaveBeenCalled();
    expect(db.listSessions()).toHaveLength(0);
    expect(existsSync(`${TEST_PROJECT}/.ahelpa`)).toBe(false);
    if (kind === "missing") expect(existsSync(projectPath)).toBe(false);
  });

  test("relative project paths stay stable through launch and resume from another working directory", async () => {
    mkdirSync(`${TEST_PROJECT}/other`, { recursive: true });
    db = new StateDB(TEST_DB);
    const callerCwd = process.cwd();
    const projectPath = resolve(TEST_PROJECT);
    const plan = planLaunch({
      db, agentType: "codex", task: "task", projectPath: relative(callerCwd, TEST_PROJECT), parentId: "test-parent",
    });
    const create = spyOn(Tmux, "create").mockResolvedValue();
    spyOn(Tmux, "capture").mockResolvedValue("");
    spyOn(Tmux, "sendKeys").mockResolvedValue();
    spyOn(plan.driver, "prepareForTask").mockResolvedValue();
    spyOn(plan.driver, "prepareForResume").mockResolvedValue();
    spyOn(plan.driver, "afterTaskSubmitted").mockResolvedValue(true);
    spyOn(FIFO, "create").mockResolvedValue();
    spyOn(daemon, "isDaemonRunning").mockReturnValue(true);

    try {
      process.chdir(`${TEST_PROJECT}/other`);
      const launched = await executeLaunch(plan);
      expect(db.getSession(launched.sessionId)?.projectPath).toBe(projectPath);
      expect(create.mock.calls[0]?.[1]).toContain(`cd ${shellEscape(projectPath)} &&`);
      expect(plan.fileHandoff.summaryPath).toBe(`${projectPath}/.ahelpa/${launched.sessionId}/summary.md`);
      expect(resolve(projectPath, plan.fileHandoff.summaryPath)).toBe(plan.fileHandoff.summaryPath);
      db.updateStatus(launched.sessionId, "dead");
      db.updateResumeId(launched.sessionId, "synthetic-resume-token");

      const resumed = await resume({ db, sessionId: launched.sessionId, ownerToken: launched.ownerToken });

      expect(db.getSession(resumed.sessionId)?.projectPath).toBe(projectPath);
      expect(create.mock.calls[1]?.[1]).toContain(`cd ${shellEscape(projectPath)} &&`);
    } finally {
      process.chdir(callerCwd);
    }
  });

  test("captures a Kimi resume token after the first task creates it", async () => {
    mkdirSync(TEST_PROJECT, { recursive: true });
    db = new StateDB(TEST_DB);

    spyOn(daemon, "isDaemonRunning").mockReturnValue(true);
    spyOn(Tmux, "create").mockResolvedValue();
    let taskSent = false;
    const sendKeysSpy = spyOn(Tmux, "sendKeys").mockImplementation(async (_id, text) => {
      if (text.includes("Please read and complete")) taskSent = true;
    });
    spyOn(Tmux, "capture").mockImplementation(async () => taskSent
      ? [
          "Welcome to Kimi Code!",
          "│  Session:   session_bce9aed7-8ee0-42ba-8ee8-5326e673db72  │",
          "✨ Please read and complete the task described in /tmp/task.md.",
        ].join("\n")
      : [
          "Welcome to Kimi Code!",
          "│  Session:   │",
          "│ >   │",
          "context: 0% (0/977k)",
        ].join("\n"));
    spyOn(FIFO, "create").mockResolvedValue();
    spyOn(Bun, "sleep").mockResolvedValue();

    const result = await launch({
      db,
      agentType: "kimi-code",
      task: "echo hello",
      projectPath: TEST_PROJECT,
      parentId: "test-parent",
    });

    expect(result.sessionId).toMatch(/^kimi-code-/);
    expect(db.getSession(result.sessionId)?.agentResumeId)
      .toBe("session_bce9aed7-8ee0-42ba-8ee8-5326e673db72");
    expect(sendKeysSpy).toHaveBeenCalledTimes(1);
  });

  test("does not fail launch when post-submit resume-token capture fails", async () => {
    mkdirSync(TEST_PROJECT, { recursive: true });
    db = new StateDB(TEST_DB);

    spyOn(daemon, "isDaemonRunning").mockReturnValue(true);
    spyOn(Tmux, "create").mockResolvedValue();
    let taskSent = false;
    spyOn(Tmux, "sendKeys").mockImplementation(async (_id, text) => {
      if (text.includes("Please read and complete")) taskSent = true;
    });
    let captures = 0;
    spyOn(Tmux, "capture").mockImplementation(async () => {
      captures++;
      if (!taskSent) {
        return "Welcome to Kimi Code!\n│  Session:   │\n│ >   │";
      }
      if (captures === 3) {
        return "Welcome to Kimi Code!\n│  Session:   session_early-token  │\n✨ task";
      }
      throw new Error("capture failed");
    });
    spyOn(FIFO, "create").mockResolvedValue();
    spyOn(Bun, "sleep").mockResolvedValue();

    const result = await launch({
      db,
      agentType: "kimi-code",
      task: "echo hello",
      projectPath: TEST_PROJECT,
      parentId: "test-parent",
    });

    expect(db.getSession(result.sessionId)?.agentResumeId).toBeNull();
  });

  test("cleans up a new tmux session when Kimi never becomes ready", async () => {
    mkdirSync(TEST_PROJECT, { recursive: true });
    db = new StateDB(TEST_DB);

    spyOn(Tmux, "create").mockResolvedValue();
    spyOn(Tmux, "capture").mockResolvedValue(
      "  Trust this folder?\n   ❯ Trust and continue\n     Exit",
    );
    spyOn(Tmux, "sendKey").mockResolvedValue();
    spyOn(Tmux, "sendKeys").mockResolvedValue();
    const killSpy = spyOn(Tmux, "kill").mockResolvedValue();
    spyOn(Bun, "sleep").mockResolvedValue();

    const plan = planLaunch({
      db,
      agentType: "kimi-code",
      task: "echo hello",
      projectPath: TEST_PROJECT,
      parentId: "test-parent",
    });
    const failure: Error = await executeLaunch(plan).then(() => { throw new Error("launch succeeded"); }, (error) => error);
    expect(failure.message).toContain("did not reach its input prompt");

    // The last screen survives the rollback, and the error says where.
    const screenPath = defaultRuntimeLayout.launchFailurePath(plan.sessionId);
    expect(failure.message).toContain(screenPath);
    expect(readFileSync(screenPath, "utf8")).toContain("Trust this folder?");
    // Beside it: what the error said, for which harness, on which versions.
    const recordPath = defaultRuntimeLayout.launchFailureRecordPath(plan.sessionId);
    const record = JSON.parse(readFileSync(recordPath, "utf8"));
    expect(record).toMatchObject({ sessionId: plan.sessionId, phase: "launch", harness: plan.driver.name, ahelpaVersion: VERSION });
    expect(record.error).toContain("did not reach its input prompt");
    expect(record.error).not.toContain("last screen");
    expect("cliVersion" in record && !Number.isNaN(Date.parse(record.failedAt))).toBe(true);
    rmSync(recordPath, { force: true });

    expect(killSpy).toHaveBeenCalledTimes(1);
    expect(db.listSessions()).toHaveLength(0);
    expect(existsSync(plan.fileHandoff.taskFilePath)).toBe(false);
    rmSync(screenPath, { force: true });
  });

  test("does not reclaim unowned resources when tmux creation fails", async () => {
    mkdirSync(TEST_PROJECT, { recursive: true });
    db = new StateDB(TEST_DB);
    const plan = planLaunch({
      db,
      agentType: "kimi-code",
      task: "echo hello",
      projectPath: TEST_PROJECT,
      parentId: "test-parent",
    });

    spyOn(Tmux, "create").mockRejectedValue(new Error("tmux create failed"));
    const killSpy = spyOn(Tmux, "kill").mockResolvedValue();

    await expect(executeLaunch(plan)).rejects.toThrow("tmux create failed");

    expect(killSpy).not.toHaveBeenCalled();
    expect(existsSync(plan.fileHandoff.taskFilePath)).toBe(false);
    expect(existsSync(plan.fileHandoff.sessionDeliveryDir)).toBe(false);
    expect(db.getSession(plan.sessionId)).toBeNull();
  });

  test("preserves a conflicting wakeup path when launch rolls back", async () => {
    mkdirSync(TEST_PROJECT, { recursive: true });
    mkdirSync(defaultRuntimeLayout.tmpDir, { recursive: true });
    db = new StateDB(TEST_DB);
    const plan = planLaunch({
      db, agentType: "codex", task: "task", projectPath: TEST_PROJECT, parentId: "test-parent",
    });
    const conflict = defaultRuntimeLayout.fifoPath(plan.sessionId);
    writeFileSync(conflict, "unowned file");
    spyOn(Tmux, "create").mockResolvedValue();
    spyOn(Tmux, "capture").mockResolvedValue("");
    spyOn(Tmux, "sendKeys").mockResolvedValue();
    const killSpy = spyOn(Tmux, "kill").mockResolvedValue();
    spyOn(plan.driver, "prepareForTask").mockResolvedValue();
    spyOn(plan.driver, "afterTaskSubmitted").mockResolvedValue(true);

    try {
      await expect(executeLaunch(plan)).rejects.toThrow("non-FIFO path");

      expect(readFileSync(conflict, "utf8")).toBe("unowned file");
      expect(killSpy).toHaveBeenCalledWith(plan.sessionId);
      expect(db.getSession(plan.sessionId)).toBeNull();
      expect(existsSync(plan.fileHandoff.taskFilePath)).toBe(false);
      expect(existsSync(plan.fileHandoff.sessionDeliveryDir)).toBe(false);
    } finally {
      try { unlinkSync(conflict); } catch {}
    }
  });

  test("refuses to overwrite pre-existing handoff resources", async () => {
    mkdirSync(TEST_PROJECT, { recursive: true });
    db = new StateDB(TEST_DB);
    const plan = planLaunch({
      db,
      agentType: "kimi-code",
      task: "new task",
      projectPath: TEST_PROJECT,
      parentId: "test-parent",
    });
    mkdirSync(plan.fileHandoff.sessionDeliveryDir, { recursive: true });
    mkdirSync(defaultRuntimeLayout.tmpDir, { recursive: true });
    writeFileSync(plan.fileHandoff.taskFilePath, "existing task");
    writeFileSync(plan.fileHandoff.summaryPath, "existing summary");
    const createSpy = spyOn(Tmux, "create").mockResolvedValue();
    const killSpy = spyOn(Tmux, "kill").mockResolvedValue();

    try {
      await expect(executeLaunch(plan)).rejects.toThrow("Refusing to overwrite");

      expect(createSpy).not.toHaveBeenCalled();
      expect(killSpy).not.toHaveBeenCalled();
      expect(readFileSync(plan.fileHandoff.taskFilePath, "utf-8")).toBe("existing task");
      expect(readFileSync(plan.fileHandoff.summaryPath, "utf-8")).toBe("existing summary");
    } finally {
      try { unlinkSync(plan.fileHandoff.taskFilePath); } catch {}
      rmSync(plan.fileHandoff.sessionDeliveryDir, { recursive: true, force: true });
    }
  });

  test("cleans up when the helper never acknowledges the submitted task", async () => {
    mkdirSync(TEST_PROJECT, { recursive: true });
    db = new StateDB(TEST_DB);

    spyOn(Tmux, "create").mockResolvedValue();
    let taskSent = false;
    spyOn(Tmux, "sendKeys").mockImplementation(async (_id, text) => {
      if (text.includes("Please read and complete")) taskSent = true;
    });
    spyOn(Tmux, "capture").mockImplementation(async () => taskSent
      ? "❯ queued task with inline [AHELPA:DONE] text\n123 tokens"
      : "0 tokens\n❯ Try asking about this codebase");
    const killSpy = spyOn(Tmux, "kill").mockResolvedValue();
    spyOn(Bun, "sleep").mockResolvedValue();

    await expect(launch({
      db,
      agentType: "claude-code",
      task: "echo hello",
      projectPath: TEST_PROJECT,
      parentId: "test-parent",
    })).rejects.toThrow("did not expose the submitted task as a new turn");

    expect(killSpy).toHaveBeenCalledTimes(1);
    expect(db.listSessions()).toHaveLength(0);
  });

  test("keeps a delivered-but-unconfirmed task alive as needs_attention", async () => {
    mkdirSync(TEST_PROJECT, { recursive: true });
    db = new StateDB(TEST_DB);

    spyOn(daemon, "isDaemonRunning").mockReturnValue(true);
    spyOn(Tmux, "create").mockResolvedValue();
    let taskSent = false;
    spyOn(Tmux, "sendKeys").mockImplementation(async (_id, text) => {
      if (text.includes("Please read and complete")) taskSent = true;
    });
    // Echo visible, no turn evidence: afterTaskSubmitted returns false.
    spyOn(Tmux, "capture").mockImplementation(async () => taskSent
      ? "› Please read and complete the task described in /tmp/ahelpa/task.md."
      : "› Implement {feature}");
    spyOn(FIFO, "create").mockResolvedValue();
    const killSpy = spyOn(Tmux, "kill").mockResolvedValue();
    spyOn(Bun, "sleep").mockResolvedValue();

    const result = await launch({
      db,
      agentType: "codex",
      task: "echo hello",
      projectPath: TEST_PROJECT,
      parentId: "test-parent",
    });

    expect(result.warning).toContain("needs_attention");
    expect(db.getSession(result.sessionId)?.status).toBe("needs_attention");
    expect(killSpy).not.toHaveBeenCalled();
    expect(existsSync(`${TEST_PROJECT}/.ahelpa/${result.sessionId}/artifacts`)).toBe(true);
  });

  test("planLaunch rejects beyond max nesting depth without side effects", () => {
    db = new StateDB(TEST_DB);
    mkdirSync(TEST_PROJECT, { recursive: true });

    db.createSession({ id: "r", parentId: "cli", agentType: "claude-code", task: "t", ownerToken: "tok", projectPath: TEST_PROJECT, depth: 1 });
    db.createSession({ id: "c1", parentId: "r", agentType: "codex", task: "t", ownerToken: "tok", projectPath: TEST_PROJECT, depth: 2 });
    db.createSession({ id: "c2", parentId: "c1", agentType: "codex", task: "t", ownerToken: "tok", projectPath: TEST_PROJECT, depth: 3 });
    db.createSession({ id: "c3", parentId: "c2", agentType: "codex", task: "t", ownerToken: "tok", projectPath: TEST_PROJECT, depth: 4 });

    expect(() => planLaunch({
      db,
      agentType: "codex",
      task: "too deep",
      projectPath: TEST_PROJECT,
      parentId: "c3",
    })).toThrow(/Max nesting depth exceeded/);
  });

  test("planLaunch refuses a launch from a reviewer session", () => {
    db = new StateDB(TEST_DB);
    mkdirSync(TEST_PROJECT, { recursive: true });
    db.createSession({ id: "rev", parentId: "cli", agentType: "claude-code", task: "review", ownerToken: "tok", projectPath: TEST_PROJECT, role: "reviewer" });
    db.createSession({ id: "wrk", parentId: "cli", agentType: "codex", task: "implement", ownerToken: "tok", projectPath: TEST_PROJECT, role: "worker" });

    expect(() => planLaunch({ db, agentType: "codex", task: "fix it", projectPath: TEST_PROJECT, parentId: "rev" }))
      .toThrow(/reviewer and may not launch helpers/);
    expect(() => planLaunch({ db, agentType: "codex", task: "fix it", projectPath: TEST_PROJECT, parentId: "wrk" }))
      .not.toThrow();
  });

  test("planLaunch bounds the number of active helpers in one tree", () => {
    db = new StateDB(TEST_DB);
    mkdirSync(TEST_PROJECT, { recursive: true });
    db.createSession({ id: "root", parentId: "cli", agentType: "claude-code", task: "t", ownerToken: "tok", projectPath: TEST_PROJECT, depth: 1 });
    for (let i = 1; i <= 7; i++) {
      db.createSession({ id: `c${i}`, parentId: "root", agentType: "codex", task: "t", ownerToken: "tok", projectPath: TEST_PROJECT, depth: 2 });
    }
    // A sibling tree does not count against this one.
    db.createSession({ id: "other-root", parentId: "cli", agentType: "claude-code", task: "t", ownerToken: "tok", projectPath: TEST_PROJECT, depth: 1 });

    // root + 7 children = 8 active: a launch from a grandchild position is refused.
    expect(() => planLaunch({ db, agentType: "codex", task: "one more", projectPath: TEST_PROJECT, parentId: "c1" }))
      .toThrow(/Max active helpers per tree exceeded \(8\/8 under root\)/);
    // The host's own direct launches are not part of any tree.
    expect(() => planLaunch({ db, agentType: "codex", task: "host launch", projectPath: TEST_PROJECT, parentId: "cli" }))
      .not.toThrow();

    // A settled sibling frees a slot.
    db.updateStatus("c7", "idle");
    expect(() => planLaunch({ db, agentType: "codex", task: "one more", projectPath: TEST_PROJECT, parentId: "c1" }))
      .not.toThrow();
  });

  test("rejects launch beyond max nesting depth", async () => {
    mkdirSync(TEST_PROJECT, { recursive: true });
    db = new StateDB(TEST_DB);

    db.createSession({
      id: "root-session",
      parentId: "cli-root",
      agentType: "claude-code",
      task: "root",
      ownerToken: "tok-root",
      projectPath: TEST_PROJECT,
      depth: 1,
    });
    db.createSession({
      id: "child-session",
      parentId: "root-session",
      agentType: "codex",
      task: "child",
      ownerToken: "tok-child",
      projectPath: TEST_PROJECT,
      depth: 2,
    });
    db.createSession({
      id: "grandchild-session",
      parentId: "child-session",
      agentType: "codex",
      task: "grandchild",
      ownerToken: "tok-grandchild",
      projectPath: TEST_PROJECT,
      depth: 3,
    });
    db.createSession({
      id: "greatgrandchild-session",
      parentId: "grandchild-session",
      agentType: "codex",
      task: "greatgrandchild",
      ownerToken: "tok-greatgrandchild",
      projectPath: TEST_PROJECT,
      depth: 4,
    });

    const tmuxCreateSpy = spyOn(Tmux, "create").mockResolvedValue();

    await expect(launch({
      db,
      agentType: "codex",
      task: "too deep",
      projectPath: TEST_PROJECT,
      parentId: "greatgrandchild-session",
    })).rejects.toThrow(/Max nesting depth exceeded/);

    expect(tmuxCreateSpy).not.toHaveBeenCalled();
  });
});
