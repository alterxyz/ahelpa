import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, unlinkSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { send, sendTask, kill } from "../src/commands/session-ops";
import { StateDB } from "../src/state";
import { Tmux } from "../src/tmux";
import { FIFO } from "../src/fifo";
import * as daemon from "../src/daemon";
import { getDriver } from "../src/drivers/registry";
import { defaultWakeup } from "../src/wakeup";
import { defaultRuntimeLayout } from "../src/runtime-layout";

let TEST_DB: string;
let TEST_TASK: string;
let TEST_PROJECT: string;
let scratch: string;

describe("session operations", () => {
  let db: StateDB;

  beforeEach(() => {
    scratch = mkdtempSync(join(realpathSync(tmpdir()), "ahelpa-session-ops-"));
    TEST_DB = join(scratch, "state.db");
    TEST_TASK = join(scratch, "task.md");
    TEST_PROJECT = join(scratch, "project");
  });

  afterEach(() => {
    mock.restore();
    try { db.close(); } catch {}
    rmSync(scratch, { recursive: true, force: true });
  });

  test("sending a follow-up resumes daemon monitoring", async () => {
    db = new StateDB(TEST_DB);
    db.createSession({
      id: "codex-follow-up",
      parentId: "p",
      agentType: "codex",
      task: "(resumed)",
      ownerToken: "tok",
      projectPath: "/tmp",
    });
    db.updateStatus("codex-follow-up", "needs_attention");
    const sendSpy = spyOn(Tmux, "sendKeys").mockResolvedValue();
    let captures = 0;
    spyOn(Tmux, "capture").mockImplementation(async () => {
      captures++;
      return captures === 1 ? "› Earlier turn" : "› Continue the review\nWorking (1s)";
    });
    spyOn(FIFO, "create").mockResolvedValue();
    spyOn(daemon, "isDaemonRunning").mockReturnValue(true);

    await send(db, "codex-follow-up", "tok", "Continue the review");

    expect(sendSpy).toHaveBeenCalledWith("codex-follow-up", "Continue the review");
    expect(db.getSession("codex-follow-up")?.status).toBe("running");
  });

  test.each([
    ["codex", "Continue the review\nwith the second file"],
    ["kimi", "  Continue the review\r\nwith the second file \n"],
  ])("send types the normalized message for a hook-capable helper only (%s)", async (agentType, typed) => {
    db = new StateDB(TEST_DB);
    const id = `${agentType}-typed-input`;
    db.createSession({ id, parentId: "p", agentType, task: "t", ownerToken: "tok", projectPath: "/tmp" });
    spyOn(Tmux, "capture").mockResolvedValue("working");
    const sendSpy = spyOn(Tmux, "sendKeys").mockResolvedValue();

    // The turn hook reports the prompt the CLI received; only the normalized
    // text matches the digest recorded for the turn.
    await send(db, id, "tok", "  Continue the review\r\nwith the second file \n");

    expect(sendSpy.mock.calls).toEqual([[id, typed]]);
  });

  test.each(["codex", "kimi"])("%s keeps attention when follow-up reveals only historical DONE", async (agentType) => {
    db = new StateDB(TEST_DB);
    const id = `${agentType}-unchanged-history`;
    db.createSession({ id, parentId: "p", agentType, task: "(resumed)", ownerToken: "tok", projectPath: "/tmp" });
    db.updateStatus(id, "needs_attention");
    const oldTurn = agentType === "kimi"
      ? "│ Session: session_old-123 │\n✨ Earlier task\n● [AHELPA:DONE]\n│ > │"
      : "› Earlier task\n[AHELPA:DONE]\n› Explain this codebase";
    spyOn(Tmux, "capture").mockResolvedValue(oldTurn);
    spyOn(Tmux, "sendKeys").mockResolvedValue();
    spyOn(Bun, "sleep").mockResolvedValue();
    const fifoSpy = spyOn(FIFO, "create").mockResolvedValue();
    const daemonSpy = spyOn(daemon, "startDaemon").mockImplementation(() => {});

    await expect(send(db, id, "tok", "Follow-up task")).rejects.toThrow("did not expose a new turn");

    expect(db.getSession(id)?.status).toBe("needs_attention");
    expect(fifoSpy).not.toHaveBeenCalled();
    expect(daemonSpy).not.toHaveBeenCalled();
  });

  test("answering a Kimi approval resumes monitoring within the same turn", async () => {
    db = new StateDB(TEST_DB);
    db.createSession({
      id: "kimi-approval-answer",
      parentId: "p",
      agentType: "kimi",
      task: "inspect repository",
      ownerToken: "tok",
      projectPath: "/tmp",
    });
    db.updateStatus("kimi-approval-answer", "needs_attention");
    const waiting = [
      "│  Session:   session_abc-123   │",
      "✨ Inspect the repository",
      "▶ Run this command?",
      "1. Approve once",
    ].join("\n");
    let captures = 0;
    spyOn(Tmux, "capture").mockImplementation(async () => {
      captures++;
      return captures === 1 ? waiting : `${waiting}\n⠏ working...`;
    });
    const sendSpy = spyOn(Tmux, "sendKeys").mockResolvedValue();
    const fifoSpy = spyOn(FIFO, "create").mockResolvedValue();
    spyOn(daemon, "isDaemonRunning").mockReturnValue(true);

    await send(db, "kimi-approval-answer", "tok", "1");

    expect(sendSpy).toHaveBeenCalledWith("kimi-approval-answer", "1");
    expect(fifoSpy).toHaveBeenCalled();
    expect(db.getSession("kimi-approval-answer")?.status).toBe("running");
  });

  test("sending after NEED_HELP restores FIFO monitoring and restarts the daemon", async () => {
    db = new StateDB(TEST_DB);
    db.createSession({
      id: "codex-needs-help",
      parentId: "p",
      agentType: "codex",
      task: "blocked task",
      ownerToken: "tok",
      projectPath: "/tmp",
    });
    db.updateStatus("codex-needs-help", "error");
    let captures = 0;
    spyOn(Tmux, "capture").mockImplementation(async () => {
      captures++;
      return captures === 1
        ? "› Blocked task\n[AHELPA:NEED_HELP]"
        : "› Here is the missing detail\nWorking (1s)";
    });
    spyOn(Tmux, "sendKeys").mockResolvedValue();
    const fifoSpy = spyOn(FIFO, "create").mockResolvedValue();
    spyOn(daemon, "isDaemonRunning").mockReturnValue(false);
    const startSpy = spyOn(daemon, "startDaemon").mockImplementation(() => {});

    await send(db, "codex-needs-help", "tok", "Here is the missing detail");

    expect(fifoSpy).toHaveBeenCalled();
    expect(startSpy).toHaveBeenCalledTimes(1);
    expect(db.getSession("codex-needs-help")?.status).toBe("running");
  });

  test("sending a task file can recover an attention state", async () => {
    db = new StateDB(TEST_DB);
    db.createSession({
      id: "codex-task-follow-up",
      parentId: "p",
      agentType: "codex",
      task: "first task",
      ownerToken: "tok",
      projectPath: TEST_PROJECT,
    });
    db.updateStatus("codex-task-follow-up", "needs_attention");
    writeFileSync(TEST_TASK, "Follow-up task body");
    const sendSpy = spyOn(Tmux, "sendKeys").mockResolvedValue();
    let captures = 0;
    spyOn(Tmux, "capture").mockImplementation(async () => {
      captures++;
      return captures === 1
        ? "› First task"
        : "› Please read and complete the task described in a file.\nWorking (1s)";
    });
    spyOn(FIFO, "create").mockResolvedValue();
    spyOn(daemon, "isDaemonRunning").mockReturnValue(true);

    await sendTask(db, "codex-task-follow-up", "tok", TEST_TASK);

    expect(sendSpy.mock.calls[0]?.[1]).toContain("Please read and complete the task described in");
    expect(db.getSession("codex-task-follow-up")?.status).toBe("running");
  });

  test.each(["empty", "directory", "missing"])("sendTask rejects a %s input before replacing the handoff or typing a message", async (kind) => {
    db = new StateDB(TEST_DB);
    mkdirSync(TEST_PROJECT, { recursive: true });
    const id = `invalid-task-${kind}`;
    db.createSession({ id, parentId: "p", agentType: "codex", task: "original", ownerToken: "tok", projectPath: TEST_PROJECT });
    mkdirSync(defaultRuntimeLayout.tmpDir, { recursive: true });
    const handoff = defaultRuntimeLayout.taskFilePath(id);
    writeFileSync(handoff, "previous task");
    writeFileSync(TEST_TASK, " \n ");
    const filePath = kind === "directory" ? TEST_PROJECT : kind === "missing" ? `${TEST_PROJECT}/missing.md` : TEST_TASK;
    const send = spyOn(Tmux, "sendKeys").mockResolvedValue();

    try {
      await expect(sendTask(db, id, "tok", filePath)).rejects.toThrow();

      expect(send).not.toHaveBeenCalled();
      expect(readFileSync(handoff, "utf8")).toBe("previous task");
      expect(db.getSession(id)?.status).toBe("running");
      expect(existsSync(`${TEST_PROJECT}/.ahelpa`)).toBe(false);
    } finally {
      unlinkSync(handoff);
    }
  });

  test("send and task never type into a trust dialog: hooks menu, hooks table, folder trust", async () => {
    const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8").trimEnd();
    const hooksMenu = "  Hooks need review\n  9 hooks are new or changed.\n  Hooks can run outside the sandbox after you trust them.\n\n› 1. Review hooks\n  2. Trust all and continue\n  3. Continue without trusting (hooks won't run)\n\n  enter confirm · esc skip";
    const claudeTrust = JSON.parse(fixture("claude-trust.json"))["wide-with-source-padding"];
    db = new StateDB(TEST_DB);
    writeFileSync(TEST_TASK, "Next task");
    mkdirSync(TEST_PROJECT, { recursive: true });
    for (const [agentType, screen, shown] of [
      ["codex", hooksMenu, "Codex's hooks review"],
      ["codex", fixture("codex/hooks-table-0172.txt"), "Codex's hooks review"],
      ["claude-code", claudeTrust, "Claude's folder trust dialog"],
    ] as const) {
      const id = `${agentType}-trust-${Math.random().toString(16).slice(2, 8)}`;
      db.createSession({ id, parentId: "p", agentType, task: "t", ownerToken: "tok", projectPath: TEST_PROJECT });
      db.updateStatus(id, "needs_attention");
      mock.restore();
      spyOn(Tmux, "capture").mockResolvedValue(screen);
      const typed = spyOn(Tmux, "sendKeys").mockResolvedValue();
      await expect(send(db, id, "tok", "continue with step 2")).rejects.toThrow(`Not sent: ${id} is showing ${shown}`);
      await expect(sendTask(db, id, "tok", TEST_TASK)).rejects.toThrow("Nothing was typed");
      expect(typed).not.toHaveBeenCalled();
      expect(db.getSession(id)?.status).toBe("needs_attention");
      expect(existsSync(join(TEST_PROJECT, ".ahelpa", id, "task.md"))).toBe(false);
    }
  });

  test("trust wording in a reply above a ready Codex composer does not block send; an unreadable pane does", async () => {
    db = new StateDB(TEST_DB);
    db.createSession({ id: "codex-quoted", parentId: "p", agentType: "codex", task: "t", ownerToken: "tok", projectPath: "/tmp" });
    db.updateStatus("codex-quoted", "needs_attention");
    const quoted = "• The old prompt said: Press t to trust all, then Press space or enter to toggle.\n\n› Ask Codex to do anything\n\n  gpt-example · 80% context left";
    spyOn(Tmux, "capture").mockResolvedValue(quoted);
    const typed = spyOn(Tmux, "sendKeys").mockResolvedValue();
    spyOn(FIFO, "create").mockResolvedValue();
    spyOn(daemon, "isDaemonRunning").mockReturnValue(true);
    await send(db, "codex-quoted", "tok", "Go on");
    expect(typed).toHaveBeenCalledWith("codex-quoted", "Go on");
    mock.restore();
    spyOn(Tmux, "capture").mockRejectedValue(new Error("no pane"));
    const blocked = spyOn(Tmux, "sendKeys").mockResolvedValue();
    await expect(send(db, "codex-quoted", "tok", "Go on")).rejects.toThrow("could not read codex-quoted's screen");
    expect(blocked).not.toHaveBeenCalled();
  });

  test("sendTask rejects a legacy relative project instead of writing results under the caller directory", async () => {
    db = new StateDB(TEST_DB);
    db.createSession({ id: "relative-project", parentId: "p", agentType: "codex", task: "original", ownerToken: "tok", projectPath: "." });
    writeFileSync(TEST_TASK, "Follow-up task");
    const send = spyOn(Tmux, "sendKeys").mockResolvedValue();

    await expect(sendTask(db, "relative-project", "tok", TEST_TASK))
      .rejects.toThrow("original working directory is unknown");

    expect(send).not.toHaveBeenCalled();
    expect(db.getSession("relative-project")?.projectPath).toBe(".");
  });

  test.each(["send", "sendTask"])("%s cannot revive a session killed while preparing its wakeup pipe", async (operation) => {
    db = new StateDB(TEST_DB);
    const id = `killed-during-${operation}`;
    db.createSession({ id, parentId: "p", agentType: "codex", task: "t", ownerToken: "tok", projectPath: TEST_PROJECT });
    db.updateStatus(id, "needs_attention");
    writeFileSync(TEST_TASK, "Follow-up task body");
    spyOn(Tmux, "capture").mockResolvedValue("synthetic turn");
    spyOn(Tmux, "sendKeys").mockResolvedValue();
    spyOn(Tmux, "kill").mockResolvedValue();
    spyOn(getDriver("codex"), "afterTaskSubmitted").mockResolvedValue(true);
    let started!: () => void;
    const preparing = new Promise<void>((resolve) => { started = resolve; });
    let release!: () => void;
    const paused = new Promise<void>((resolve) => { release = resolve; });
    spyOn(FIFO, "create").mockImplementation(async () => {
      started();
      await paused;
    });
    const cleanup = spyOn(defaultWakeup, "cleanup").mockImplementation(() => {});
    const startDaemon = spyOn(daemon, "startDaemon").mockImplementation(() => {});
    const sending = operation === "send"
      ? send(db, id, "tok", "Follow-up task")
      : sendTask(db, id, "tok", TEST_TASK);

    await preparing;
    await kill(db, id, "tok");
    expect(db.getSession(id)?.status).toBe("dead");
    release();
    await expect(sending).rejects.toThrow("monitoring was not resumed");

    expect(db.getSession(id)?.status).toBe("dead");
    expect(cleanup).toHaveBeenCalledTimes(2);
    expect(startDaemon).not.toHaveBeenCalled();
  });

  test("a confirmed delivery can share an independently rearmed row and keeps its wakeup pipe", async () => {
    db = new StateDB(TEST_DB);
    const id = "concurrent-intervention";
    db.createSession({ id, parentId: "p", agentType: "codex", task: "t", ownerToken: "tok", projectPath: TEST_PROJECT });
    db.updateStatus(id, "needs_attention");
    spyOn(Tmux, "capture").mockResolvedValue("synthetic turn");
    spyOn(Tmux, "sendKeys").mockResolvedValue();
    spyOn(getDriver("codex"), "afterTaskSubmitted").mockResolvedValue(true);
    spyOn(FIFO, "create").mockImplementation(async () => {
      db.updateStatus(id, "running");
    });
    const cleanup = spyOn(defaultWakeup, "cleanup").mockImplementation(() => {});
    spyOn(daemon, "isDaemonRunning").mockReturnValue(true);

    await send(db, id, "tok", "Follow-up task");

    expect(db.getSession(id)?.status).toBe("running");
    expect(cleanup).not.toHaveBeenCalled();
  });

  test("another running row cannot confirm a delivery whose driver saw no new turn", async () => {
    db = new StateDB(TEST_DB);
    const id = "unconfirmed-intervention";
    db.createSession({ id, parentId: "p", agentType: "codex", task: "t", ownerToken: "tok", projectPath: TEST_PROJECT });
    db.updateStatus(id, "needs_attention");
    spyOn(Tmux, "capture").mockResolvedValue("historical output");
    spyOn(Tmux, "sendKeys").mockResolvedValue();
    spyOn(getDriver("codex"), "afterTaskSubmitted").mockImplementation(async () => {
      db.updateStatus(id, "running");
      return false;
    });
    const prepare = spyOn(defaultWakeup, "prepare").mockResolvedValue();
    await expect(send(db, id, "tok", "new message")).rejects.toThrow("did not expose a new turn");
    expect(prepare).not.toHaveBeenCalled();
    expect(db.getSession(id)?.status).toBe("running");
  });
});
