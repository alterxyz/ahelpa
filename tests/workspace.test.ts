import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { $ } from "bun";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { StateDB } from "../src/state";
import { Tmux } from "../src/tmux";
import { Archive } from "../src/archive";
import { settle } from "../src/settle";
import { defaultWakeup } from "../src/wakeup";
import { defaultRuntimeLayout } from "../src/runtime-layout";
import { planFileHandoff } from "../src/file-handoff";
import { createWorktree, restoreOwnWorktree, worktreePathFor } from "../src/commands/launch";
import { collectWorktree, reclaimResults, releaseLock, RESULT_TTL_MS } from "../src/workspace";
import { currentLock, linkedWorktreeOf, lockReason, lockWorktree, releaseWorktreeLock, unlockWorktree } from "../src/worktree-lock";
import { clean, kill } from "../src/commands/session-ops";

let bin: string;
let scratch: string;
let project: string;
let trash: string;
let db: StateDB;
let archive: Archive;
let savedTrash: string | undefined;
const live = new Set<string>();

beforeAll(() => {
  bin = mkdtempSync(join(realpathSync(tmpdir()), "ahelpa-workspace-bin-"));
  writeFileSync(join(bin, "fake-trash"), '#!/bin/sh\nexec mv "$1" "$(cat "$(dirname "$0")/target")/"\n');
  chmodSync(join(bin, "fake-trash"), 0o755);
});
afterAll(() => rmSync(bin, { recursive: true, force: true }));

beforeEach(() => {
  scratch = mkdtempSync(join(realpathSync(tmpdir()), "ahelpa-workspace-"));
  project = join(scratch, "project");
  trash = join(scratch, "trash");
  mkdirSync(project);
  mkdirSync(trash);
  writeFileSync(join(bin, "target"), trash);
  db = new StateDB(join(scratch, "state.db"));
  archive = new Archive(defaultRuntimeLayout.archiveDir());
  live.clear();
  spyOn(Tmux, "hasSession").mockImplementation(async (id: string) => live.has(id));
  savedTrash = process.env.AHELPA_TRASH_COMMAND;
  process.env.AHELPA_TRASH_COMMAND = join(bin, "fake-trash");
});

afterEach(() => {
  if (savedTrash === undefined) delete process.env.AHELPA_TRASH_COMMAND; else process.env.AHELPA_TRASH_COMMAND = savedTrash;
  mock.restore();
  try { db.close(); } catch {}
  rmSync(scratch, { recursive: true, force: true });
});

const DAY = 86_400_000;

// A result directory as a finished helper leaves it, settled `daysAgo`.
async function finished(id: string, status: "idle" | "dead" | "error" | "needs_attention" | "running", daysAgo: number, projectPath = project): Promise<string> {
  db.createSession({ id, parentId: "host", agentType: "codex", task: "t", ownerToken: "tok", projectPath, deliveryRoot: projectPath === project ? undefined : project });
  const plan = planFileHandoff(projectPath, id, undefined, projectPath === project ? undefined : project);
  mkdirSync(plan.artifactsDir, { recursive: true });
  writeFileSync(plan.taskCopyPath, "the task");
  writeFileSync(plan.askPath, "the ask");
  writeFileSync(plan.summaryPath, "the summary");
  writeFileSync(join(plan.artifactsDir, "log.txt"), "log");
  if (status !== "running") {
    archive.save(id, { status });
    archive.saveHandoff(id, plan.sessionDeliveryDir);
    const path = join(defaultRuntimeLayout.archiveDir(), id, "message.json");
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), archivedAt: new Date(Date.now() - daysAgo * DAY).toISOString() }));
  }
  db.updateStatus(id, status);
  return plan.sessionDeliveryDir;
}

describe("reclaiming result directories", () => {
  test("only a finished, inactive session past a day goes, as one folder in the Trash, its handoff archived first", async () => {
    const gone = await finished("codex-000000000001", "idle", 2);
    const killed = await finished("codex-000000000002", "dead", 2);
    const fresh = await finished("codex-000000000003", "idle", 0.5);
    const running = await finished("codex-000000000004", "running", 2);
    const waiting = await finished("codex-000000000005", "needs_attention", 2);
    const live1 = await finished("codex-000000000006", "idle", 2);
    live.add("codex-000000000006");
    const edited = await finished("codex-000000000007", "idle", 2);
    writeFileSync(join(edited, "summary.md"), "edited after the snapshot");
    // From before this behavior: the archive has its end, but no copy of its task or summary yet.
    const legacy = join(project, ".ahelpa", "codex-000000000008");
    mkdirSync(legacy, { recursive: true });
    writeFileSync(join(legacy, "summary.md"), "old");
    const legacyPath = join(defaultRuntimeLayout.archiveDir(), "codex-000000000008", "message.json");
    archive.save("codex-000000000008", { status: "idle" });
    writeFileSync(legacyPath, JSON.stringify({ status: "idle", archivedAt: new Date(Date.now() - 30 * DAY).toISOString() }));
    // Nothing to archive: no task, ask or summary.
    const empty = join(project, ".ahelpa", "codex-000000000009");
    mkdirSync(join(empty, "artifacts"), { recursive: true });
    archive.save("codex-000000000009", { status: "dead" });
    writeFileSync(join(defaultRuntimeLayout.archiveDir(), "codex-000000000009", "message.json"), JSON.stringify({ status: "dead", archivedAt: new Date(Date.now() - 30 * DAY).toISOString() }));
    // Kept on purpose.
    const kept = await finished("codex-000000000010", "idle", 2);
    writeFileSync(join(kept, "KEEP"), "cited in a design note\n");
    // Not an ahelpa session at all (no archive entry): something else put it there.
    const foreign = join(project, ".ahelpa", "install-abc-1001");
    mkdirSync(foreign, { recursive: true });
    writeFileSync(join(foreign, "summary.md"), "not ours");
    mkdirSync(join(project, ".ahelpa", "jobs", "j1"), { recursive: true });

    const moved = await reclaimResults(db, project, Date.now());
    expect(moved.sort()).toEqual(["codex-000000000001", "codex-000000000002", "codex-000000000007", "codex-000000000008"]);
    for (const dir of [gone, killed, edited, legacy]) expect(existsSync(dir)).toBe(false);
    for (const dir of [fresh, running, waiting, live1, empty, kept, foreign, join(project, ".ahelpa", "jobs")]) expect(existsSync(dir)).toBe(true);
    expect(readdirSync(trash).sort().map((name) => name.replace(/-\d{8}T\d{6}Z$/, ""))).toEqual(
      ["codex-000000000001", "codex-000000000002", "codex-000000000007", "codex-000000000008"].map((id) => `ahelpa-reclaimed-${id}`));
    // The archive holds the latest summary, and the legacy one was archived before it went.
    expect(readFileSync(archive.handoffPath("codex-000000000007", "summary.md")!, "utf8")).toBe("edited after the snapshot");
    expect(readFileSync(archive.handoffPath("codex-000000000008", "summary.md")!, "utf8")).toBe("old");
    // The task and the result stay in the archive.
    expect(readFileSync(archive.handoffPath("codex-000000000001", "summary.md")!, "utf8")).toBe("the summary");
  });

  test("a row cleaned from the database does not stop it; without a Trash command nothing moves", async () => {
    const dir = await finished("codex-000000000001", "idle", 2);
    db.deleteSession("codex-000000000001");
    delete process.env.AHELPA_TRASH_COMMAND;
    spyOn(Bun, "which").mockReturnValue(null);
    if (process.platform !== "darwin") expect(await reclaimResults(db, project)).toEqual([]);
    process.env.AHELPA_TRASH_COMMAND = join(bin, "fake-trash");
    expect(await reclaimResults(db, project)).toEqual(["codex-000000000001"]);
    expect(existsSync(dir)).toBe(false);
  });

  test("a project that tracks its .ahelpa/ in git is left alone", async () => {
    await repo();
    const dir = await finished("codex-000000000001", "idle", 2);
    await $`git -C ${project} add -f .ahelpa/codex-000000000001/summary.md`.quiet();
    await $`git -C ${project} -c user.email=t@t -c user.name=t commit -q -m results`.quiet();
    const untracked = await finished("codex-000000000002", "idle", 2);
    expect(await reclaimResults(db, project)).toEqual([]);
    for (const path of [dir, untracked]) expect(existsSync(path)).toBe(true);
    expect((await $`git -C ${project} status --porcelain`.text()).trim()).toBe("");
  });

  test("a failed Trash command puts the directory back and ends the pass", async () => {
    const failing = join(scratch, "failing");
    writeFileSync(failing, `#!/bin/sh\necho x >> ${JSON.stringify(join(scratch, "calls"))}\nexit 3\n`);
    chmodSync(failing, 0o755);
    process.env.AHELPA_TRASH_COMMAND = failing;
    const dirs = [await finished("codex-000000000001", "idle", 2), await finished("codex-000000000002", "idle", 2)];
    expect(await reclaimResults(db, project)).toEqual([]);
    for (const dir of dirs) expect(readFileSync(join(dir, "summary.md"), "utf8")).toBe("the summary");
    expect(readdirSync(join(project, ".ahelpa")).sort()).toEqual(["codex-000000000001", "codex-000000000002"]);
    expect(readFileSync(join(scratch, "calls"), "utf8")).toBe("x\n");
  });

  test("a git that fails for another reason than 'not a repository' counts as tracked", async () => {
    await repo();
    const dir = await finished("codex-000000000001", "idle", 2);
    // A repository format this git does not understand.
    await $`git -C ${project} config core.repositoryformatversion 1`.quiet();
    await $`git -C ${project} config extensions.notknownbyanygit true`.quiet();
    expect(await reclaimResults(db, project)).toEqual([]);
    expect(existsSync(dir)).toBe(true);
  });

  test("a directory a running session still reads (--after, resume) stays", async () => {
    const dir = await finished("codex-000000000001", "idle", 2);
    db.createSession({ id: "codex-000000000002", parentId: "host", agentType: "codex", task: "review", ownerToken: "tok", projectPath: project, afterId: "codex-000000000001" });
    expect(await reclaimResults(db, project)).toEqual([]);
    expect(existsSync(dir)).toBe(true);
    // Waiting for the host, it may still continue and read.
    db.updateStatus("codex-000000000002", "error");
    expect(await reclaimResults(db, project)).toEqual([]);
    db.updateStatus("codex-000000000002", "idle");
    expect(await reclaimResults(db, project)).toEqual(["codex-000000000001"]);
  });

  test("the database row and the archive each keep an unfinished session on their own", async () => {
    // The archive says it ended, but the row says it runs again (rearmed by send).
    const rearmed = await finished("codex-000000000001", "idle", 2);
    db.updateStatus("codex-000000000001", "running");
    // No row left (cleaned), and the archive's last word is not an end.
    const flagged = await finished("codex-000000000002", "idle", 2);
    db.deleteSession("codex-000000000002");
    writeFileSync(join(defaultRuntimeLayout.archiveDir(), "codex-000000000002", "message.json"),
      JSON.stringify({ status: "needs_attention", archivedAt: new Date(Date.now() - 2 * DAY).toISOString() }));
    expect(await reclaimResults(db, project)).toEqual([]);
    for (const dir of [rearmed, flagged]) expect(existsSync(dir)).toBe(true);
  });

  test("a directory a stopped pass left renamed in place goes to the Trash in the next pass", async () => {
    const dir = await finished("codex-000000000001", "idle", 2);
    const leftover = join(project, ".ahelpa", "ahelpa-reclaimed-codex-000000000001-20261130T101500Z");
    renameSync(dir, leftover);
    expect(await reclaimResults(db, project, Date.now())).toEqual(["codex-000000000001"]);
    expect(existsSync(leftover)).toBe(false);
    // Not renamed again: it is in the Trash under the name it already had.
    expect(readdirSync(trash)).toEqual(["ahelpa-reclaimed-codex-000000000001-20261130T101500Z"]);
  });

  test("a renamed leftover whose checks fail stays where it is", async () => {
    const kept = await finished("codex-000000000001", "idle", 2);
    writeFileSync(join(kept, "KEEP"), "cited in a design note\n");
    const keptLeftover = join(project, ".ahelpa", "ahelpa-reclaimed-codex-000000000001-20261130T101500Z");
    renameSync(kept, keptLeftover);
    // An id the archive does not know.
    const foreign = join(project, ".ahelpa", "ahelpa-reclaimed-codex-000000000002-20261130T101500Z");
    mkdirSync(foreign, { recursive: true });
    writeFileSync(join(foreign, "summary.md"), "the summary");
    // Changed after it was renamed: its handoff no longer matches the archive.
    const edited = await finished("codex-000000000003", "idle", 2);
    const editedLeftover = join(project, ".ahelpa", "ahelpa-reclaimed-codex-000000000003-20261130T101500Z");
    renameSync(edited, editedLeftover);
    writeFileSync(join(editedLeftover, "summary.md"), "edited after the rename");
    // Not a name a pass ever gives a directory.
    const unparsed = join(project, ".ahelpa", "ahelpa-reclaimed-codex-000000000004");
    mkdirSync(unparsed, { recursive: true });
    expect(await reclaimResults(db, project, Date.now())).toEqual([]);
    for (const dir of [keptLeftover, foreign, editedLeftover, unparsed]) expect(existsSync(dir)).toBe(true);
    expect(readdirSync(trash)).toEqual([]);
  });
});

async function repo(): Promise<void> {
  await $`git -C ${project} init -q -b main`.quiet();
  writeFileSync(join(project, ".gitignore"), ".ahelpa/\n");
  await $`git -C ${project} add .gitignore`.quiet();
  await $`git -C ${project} -c user.email=t@t -c user.name=t commit -q -m init`.quiet();
}

describe("collecting a --worktree", () => {
  test("moved whole to the Trash, ignored files included, when clean and nothing on its branch is missing elsewhere", async () => {
    await repo();
    const path = worktreePathFor(project, "codex-000000000001");
    await createWorktree(project, path, "codex-000000000001");
    // Ignored by the project: git worktree remove would delete these for good.
    writeFileSync(join(path, ".gitignore"), "out/\n.env\n");
    await $`git -C ${path} add .gitignore`.quiet();
    await $`git -C ${path} -c user.email=t@t -c user.name=t commit -q -m ignore`.quiet();
    await $`git -C ${project} merge -q --ff-only ahelpa/codex-000000000001`.quiet();
    mkdirSync(join(path, "out"));
    writeFileSync(join(path, "out", "report.html"), "results");
    writeFileSync(join(path, ".env"), "LOCAL=1");
    expect(await collectWorktree(db, { id: "codex-000000000001", projectPath: path, deliveryRoot: project })).toBe(true);
    expect(existsSync(path)).toBe(false);
    const [moved] = readdirSync(trash);
    expect(moved).toMatch(/^ahelpa-worktree-codex-000000000001-\d{8}T\d{6}Z$/);
    expect(readFileSync(join(trash, moved, "out", "report.html"), "utf8")).toBe("results");
    expect(readFileSync(join(trash, moved, ".env"), "utf8")).toBe("LOCAL=1");
    // git forgot only this worktree; the branch stays.
    expect(await $`git -C ${project} worktree list`.text()).not.toContain("codex-000000000001");
    expect((await $`git -C ${project} branch --list ahelpa/codex-000000000001`.text()).trim()).not.toBe("");
  });

  test("kept while another session works in it (a resumed helper), which then gets the lock", async () => {
    await repo();
    const path = worktreePathFor(project, "codex-000000000001");
    await createWorktree(project, path, "codex-000000000001");
    db.createSession({ id: "codex-000000000001", parentId: "host", agentType: "codex", task: "t", ownerToken: "tok", projectPath: path, deliveryRoot: project });
    db.updateStatus("codex-000000000001", "idle");
    // The resumed helper: a new id, the same worktree, still draining with its terminal alive.
    db.createSession({ id: "codex-000000000002", parentId: "host", agentType: "codex", task: "t", ownerToken: "tok", projectPath: path, deliveryRoot: project, resumedFrom: "codex-000000000001" });
    db.updateStatus("codex-000000000002", "draining");
    live.add("codex-000000000002");
    await lockWorktree(path, "codex-000000000001");
    await releaseLock(db, { id: "codex-000000000001", projectPath: path, deliveryRoot: project });
    expect(currentLock(linkedWorktreeOf(path)!)).toBe(lockReason("codex-000000000002"));
    await releaseWorktreeLock(path, "codex-000000000002");
    expect(await collectWorktree(db, { id: "codex-000000000001", projectPath: path, deliveryRoot: project })).toBe(false);
    expect(existsSync(path)).toBe(true);
    expect(await reclaimResults(db, project)).toEqual([]);
    expect(existsSync(path)).toBe(true);
  });

  test("kept when dirty, holding a commit found nowhere else, locked, or made by the host", async () => {
    await repo();
    const dirty = worktreePathFor(project, "codex-000000000001");
    await createWorktree(project, dirty, "codex-000000000001");
    writeFileSync(join(dirty, "draft.txt"), "wip");
    const unpushed = worktreePathFor(project, "codex-000000000002");
    await createWorktree(project, unpushed, "codex-000000000002");
    writeFileSync(join(unpushed, "f.txt"), "f");
    await $`git -C ${unpushed} add f.txt`.quiet();
    await $`git -C ${unpushed} -c user.email=t@t -c user.name=t commit -q -m f`.quiet();
    const locked = worktreePathFor(project, "codex-000000000003");
    await createWorktree(project, locked, "codex-000000000003");
    await $`git -C ${locked} worktree lock --reason ${"kept by hand"} ${locked}`.quiet();
    const hostMade = join(scratch, "host-wt");
    await $`git -C ${project} worktree add -q -b host-wt ${hostMade}`.quiet();
    // A submodule initialized in the worktree keeps its repository in git's
    // record of the worktree; its own commits may be nowhere else.
    const lib = join(scratch, "lib");
    mkdirSync(lib);
    await $`git -C ${lib} init -q -b main`.quiet();
    await $`git -C ${lib} -c user.email=t@t -c user.name=t commit -q --allow-empty -m lib`.quiet();
    const withSubmodule = worktreePathFor(project, "codex-000000000005");
    await createWorktree(project, withSubmodule, "codex-000000000005");
    await $`git -C ${withSubmodule} -c protocol.file.allow=always submodule add -q ${lib} lib`.quiet();
    await $`git -C ${withSubmodule} -c user.email=t@t -c user.name=t commit -q -m lib`.quiet();
    await $`git -C ${join(withSubmodule, "lib")} -c user.email=t@t -c user.name=t commit -q --allow-empty -m local-fix`.quiet();
    await $`git -C ${withSubmodule} -c user.email=t@t -c user.name=t commit -q -am pointer`.quiet();
    await $`git -C ${project} merge -q --ff-only ahelpa/codex-000000000005`.quiet();
    expect((await $`git -C ${withSubmodule} status --porcelain`.text()).trim()).toBe("");
    for (const [id, path] of [["codex-000000000001", dirty], ["codex-000000000002", unpushed], ["codex-000000000003", locked], ["codex-000000000004", hostMade], ["codex-000000000005", withSubmodule]]) {
      expect({ id, removed: await collectWorktree(db, { id, projectPath: path, deliveryRoot: project }) }).toEqual({ id, removed: false });
      expect(existsSync(path)).toBe(true);
    }
    // Merged into main, the unpushed one is removable.
    await $`git -C ${project} -c user.email=t@t -c user.name=t merge -q --no-edit ahelpa/codex-000000000002`.quiet();
    expect(await collectWorktree(db, { id: "codex-000000000002", projectPath: unpushed, deliveryRoot: project })).toBe(true);
  });

  test("resume checks it out again after a collection cut off between the move and git", async () => {
    await repo();
    const path = worktreePathFor(project, "codex-000000000001");
    await createWorktree(project, path, "codex-000000000001");
    const session = { id: "codex-000000000001", projectPath: path, deliveryRoot: project };
    renameSync(path, join(scratch, "moved-away"));
    await restoreOwnWorktree(session);
    expect((await $`git -C ${path} symbolic-ref HEAD`.text()).trim()).toBe("refs/heads/ahelpa/codex-000000000001");
    // Something there is never replaced.
    writeFileSync(join(path, "notes.txt"), "mine");
    await restoreOwnWorktree(session);
    expect(readFileSync(join(path, "notes.txt"), "utf8")).toBe("mine");
  });
});

describe("the worktree lock", () => {
  test("lock and unlock only ever touch this session's own lock", async () => {
    await repo();
    const worktree = join(scratch, "wt");
    await $`git -C ${project} worktree add -q -b wt ${worktree}`.quiet();
    expect(await lockWorktree(project, "a")).toBeNull();
    expect(await lockWorktree(worktree, "a")).toEqual({ path: worktree, state: "locked" });
    expect(await lockWorktree(worktree, "b")).toMatchObject({ state: "held-by-other", detail: lockReason("a") });
    expect(await unlockWorktree(worktree, "b")).toMatchObject({ state: "not-ours" });
    expect(currentLock(linkedWorktreeOf(worktree)!)).toBe(lockReason("a"));
    expect(await unlockWorktree(worktree, "a")).toEqual({ path: worktree, state: "released" });
    expect(await unlockWorktree(worktree, "a")).toMatchObject({ state: "not-locked" });
  });

  test("settling keeps the lock while the helper may continue, and releases it once done or killed", async () => {
    await repo();
    const worktree = join(scratch, "wt");
    await $`git -C ${project} worktree add -q -b wt ${worktree}`.quiet();
    await finished("codex-000000000001", "running", 0, worktree);
    await lockWorktree(worktree, "codex-000000000001");
    const archive2 = new Archive(join(scratch, "archive"));
    await settle(db, archive2, defaultWakeup, "codex-000000000001", "error", { status: "error" });
    expect(currentLock(linkedWorktreeOf(worktree)!)).toBe(lockReason("codex-000000000001"));
    await settle(db, archive2, defaultWakeup, "codex-000000000001", "idle", { status: "idle" });
    expect(currentLock(linkedWorktreeOf(worktree)!)).toBeNull();

    await finished("codex-000000000002", "running", 0, worktree);
    await lockWorktree(worktree, "codex-000000000002");
    spyOn(Tmux, "capture").mockResolvedValue("last screen");
    spyOn(Tmux, "kill").mockResolvedValue(undefined);
    await kill(db, "codex-000000000002", "tok");
    expect(currentLock(linkedWorktreeOf(worktree)!)).toBeNull();
  });

  test("settling as dead ends the session at once: scratch removed, lock released", async () => {
    await repo();
    const worktree = join(scratch, "wt");
    await $`git -C ${project} worktree add -q -b wt ${worktree}`.quiet();
    await finished("codex-000000000001", "running", 0, worktree);
    await lockWorktree(worktree, "codex-000000000001");
    const scratchDir = defaultRuntimeLayout.scratchDir("codex-000000000001");
    mkdirSync(join(scratchDir, "cache"), { recursive: true });
    writeFileSync(join(scratchDir, "cache", "x"), "x");
    await settle(db, new Archive(join(scratch, "archive")), defaultWakeup, "codex-000000000001", "dead", { status: "dead" });
    expect(existsSync(scratchDir)).toBe(false);
    expect(currentLock(linkedWorktreeOf(worktree)!)).toBeNull();
  });

  test("clean releases the lock and scratch an error session kept", async () => {
    await repo();
    const worktree = join(scratch, "wt");
    await $`git -C ${project} worktree add -q -b wt ${worktree}`.quiet();
    await finished("codex-000000000001", "error", 0, worktree);
    await lockWorktree(worktree, "codex-000000000001");
    mkdirSync(defaultRuntimeLayout.scratchDir("codex-000000000001"), { recursive: true });
    expect((await clean(db)).removed).toBe(1);
    expect(currentLock(linkedWorktreeOf(worktree)!)).toBeNull();
    expect(existsSync(defaultRuntimeLayout.scratchDir("codex-000000000001"))).toBe(false);
  });

  test("a lock someone else holds survives settlement", async () => {
    await repo();
    const worktree = join(scratch, "wt");
    await $`git -C ${project} worktree add -q -b wt ${worktree}`.quiet();
    await finished("codex-000000000001", "running", 0, worktree);
    await $`git -C ${worktree} worktree lock --reason ${"kept by hand"} ${worktree}`.quiet();
    await settle(db, new Archive(join(scratch, "archive")), defaultWakeup, "codex-000000000001", "dead", { status: "dead" });
    expect(currentLock(linkedWorktreeOf(worktree)!)).toBe("kept by hand");
  });

  test("a stalled unlock is reported as failed after 5 s", async () => {
    await repo();
    const worktree = join(scratch, "wt");
    await $`git -C ${project} worktree add -q -b wt ${worktree}`.quiet();
    await lockWorktree(worktree, "a");
    const stall = join(scratch, "stall-bin");
    mkdirSync(stall);
    writeFileSync(join(stall, "git"), `#!/bin/sh\ncase "$*" in *unlock*) exec sleep 8;; esac\nexec "${Bun.which("git")}" "$@"\n`);
    chmodSync(join(stall, "git"), 0o755);
    const previous = process.env.PATH;
    process.env.PATH = `${stall}:${previous}`;
    const start = Date.now();
    let outcome;
    try { outcome = await releaseWorktreeLock(worktree, "a"); } finally { process.env.PATH = previous; }
    expect(Date.now() - start).toBeGreaterThan(4_500);
    expect(Date.now() - start).toBeLessThan(7_000);
    expect(outcome).toMatchObject({ state: "failed", detail: expect.stringContaining("did not finish") });
  }, 15_000);
});

test("RESULT_TTL_MS is one day", () => {
  expect(RESULT_TTL_MS).toBe(DAY);
});
