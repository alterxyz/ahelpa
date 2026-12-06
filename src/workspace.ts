// What happens to a helper's workspace once its work is out. The task and
// the result (ask.md, task.md, summary.md) are copied into the runtime archive
// when the session settles; everything else a helper leaves is working space:
// - scratch is removed when the helper is done;
// - a worktree ahelpa created for --worktree is removed once it is clean and
//   every commit on its branch is also on another branch or a remote;
// - the result directory in the project goes to the system Trash a day after
//   the session ended, once its archived copy matches.
// Nothing here deletes a file of the project's own, and nothing touches a
// session that is still active.

import { existsSync, lstatSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, symlinkSync, unlinkSync } from "fs";
import { basename, dirname, join } from "path";
import type { SessionRecord, StateDB } from "./state";
import { Archive, HANDOFF_FILES } from "./archive";
import { Tmux } from "./tmux";
import { defaultRuntimeLayout } from "./runtime-layout";
import { planSessionHandoff } from "./file-handoff";
import { currentLock, linkedWorktreeOf, releaseWorktreeLock } from "./worktree-lock";

// How long a result directory stays in the project after its session ended.
export const RESULT_TTL_MS = 24 * 3_600_000;
const FINAL = new Set(["idle", "dead", "error"]);
// At most this many directories per reclaim, so one pass stays short.
const RECLAIM_LIMIT = 20;

type Session = Pick<SessionRecord, "id" | "projectPath" | "deliveryRoot">;

function isRealDirectory(path: string): boolean {
  try { return lstatSync(path).isDirectory(); } catch { return false; }
}

// Scratch is ahelpa's temporary space for the helper (its TMPDIR); never evidence.
export function removeScratch(sessionId: string): void {
  const dir = defaultRuntimeLayout.scratchDir(sessionId);
  if (isRealDirectory(dir)) rmSync(dir, { recursive: true, force: true });
}

async function git(cwd: string, args: string[], timeoutMs = 5_000): Promise<{ code: number; out: string } | null> {
  try {
    const proc = Bun.spawn(["git", "-C", cwd, ...args], { stdout: "pipe", stderr: "ignore", stdin: "ignore", env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } });
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; try { proc.kill("SIGKILL"); } catch {} }, timeoutMs);
    try {
      const code = await proc.exited;
      if (timedOut) return null;
      let grace: ReturnType<typeof setTimeout> | undefined;
      const out = await Promise.race([new Response(proc.stdout).text(), new Promise<string>((done) => { grace = setTimeout(() => done(""), 1_000); })]);
      clearTimeout(grace);
      return { code, out };
    } finally { clearTimeout(timer); }
  } catch { return null; }
}

// A worktree ahelpa made for --worktree: <main>-worktrees/<id> on branch
// ahelpa/<id>. Never one the host made and passed with --project.
export function ownWorktree(session: Session): { path: string; main: string } | null {
  const { id, projectPath, deliveryRoot } = session;
  if (!deliveryRoot || basename(projectPath) !== id) return null;
  if (dirname(projectPath) !== join(dirname(deliveryRoot), `${basename(deliveryRoot)}-worktrees`)) return null;
  const worktree = linkedWorktreeOf(projectPath);
  if (!worktree || worktree.root !== projectPath) return null;
  try {
    if (readFileSync(join(worktree.gitdir, "HEAD"), "utf8").trim() !== `ref: refs/heads/ahelpa/${id}`) return null;
  } catch { return null; }
  return { path: projectPath, main: deliveryRoot };
}

// Removed with `git worktree remove`, without --force, when it is unlocked,
// has no uncommitted change, and every commit on its branch is also on another
// branch or a remote-tracking ref: pushed, or merged. The branch stays.
// Otherwise it stays where it is. Never throws.
export async function collectWorktree(session: Session): Promise<boolean> {
  try {
    const own = ownWorktree(session);
    if (!own) return false;
    const worktree = linkedWorktreeOf(own.path);
    if (!worktree || currentLock(worktree) !== null) return false;
    const status = await git(own.path, ["status", "--porcelain", "-z", "--untracked-files=all"]);
    if (!status || status.code !== 0) return false;
    if (status.out.split("\0").some((entry) => entry && !/^.. \.ahelpa(\/|$)/.test(entry))) return false;
    const unique = await git(own.path, ["rev-list", "--count", "HEAD", "--not", `--exclude=ahelpa/${session.id}`, "--branches", "--remotes"]);
    if (!unique || unique.code !== 0 || unique.out.trim() !== "0") return false;
    // ahelpa's own link into the main checkout's results would leave the worktree untracked content.
    const link = join(own.path, ".ahelpa", session.id);
    let target: string | null = null;
    try { if (lstatSync(link).isSymbolicLink()) { target = readlinkSync(link); unlinkSync(link); } } catch {}
    const removed = await git(own.main, ["worktree", "remove", own.path], 15_000);
    if (removed && removed.code === 0) return true;
    if (target) try { symlinkSync(target, link); } catch {}
    return false;
  } catch { return false; }
}

// The helper is done for good (it ended dead, was killed, or finished draining):
// its worktree lock, its scratch and, when nothing in it is unique, its worktree go.
export async function endSession(session: Session): Promise<void> {
  await releaseWorktreeLock(session.projectPath, session.id);
  try { removeScratch(session.id); } catch {}
  await collectWorktree(session);
}

export function trashCommand(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string[] | null {
  const custom = env.AHELPA_TRASH_COMMAND?.trim();
  if (custom) return [custom];
  if (platform === "darwin") return existsSync("/usr/bin/trash") ? ["/usr/bin/trash"] : null;
  const gio = Bun.which("gio", { PATH: env.PATH ?? "" });
  if (gio) return [gio, "trash"];
  const put = Bun.which("trash-put", { PATH: env.PATH ?? "" });
  return put ? [put] : null;
}

// Every handoff file in the result directory has a byte-identical archived copy.
function handoffArchived(archive: Archive, sessionDir: string, sessionId: string): boolean {
  let any = false;
  for (const name of HANDOFF_FILES) {
    const source = join(sessionDir, name);
    try { if (!lstatSync(source).isFile()) continue; } catch { continue; }
    const copy = archive.handoffPath(sessionId, name);
    try { if (!copy || !readFileSync(source).equals(readFileSync(copy))) return false; } catch { return false; }
    any = true;
  }
  return any;
}

async function moveToTrash(command: string[], path: string): Promise<boolean> {
  try {
    const proc = Bun.spawn([...command, path], { stdout: "ignore", stderr: "ignore", stdin: "ignore" });
    const timer = setTimeout(() => { try { proc.kill("SIGKILL"); } catch {} }, 30_000);
    await proc.exited;
    clearTimeout(timer);
  } catch {}
  return !existsSync(path);
}

// A project that keeps its .ahelpa/ under version control has chosen to keep
// it: reclaiming there would show up as deleted files in its repository. True
// also when git cannot say in time.
async function projectTracksResults(root: string): Promise<boolean> {
  const tracked = await git(root, ["ls-files", "-z", "--", ".ahelpa"]);
  if (tracked === null) return true;
  return tracked.code === 0 && tracked.out.length > 0;
}

// A file named KEEP in a result directory keeps it: write why in it.
export const KEEP_MARKER = "KEEP";

// Result directories in <root>/.ahelpa/ of sessions this runtime archived as
// ended more than a day ago go to the Trash, each renamed first to
// ahelpa-reclaimed-<id>-<time> so it is easy to find there. Skipped: an
// active session (database or tmux), a directory holding a KEEP file, and
// every directory of a project whose .ahelpa/ is tracked by git. Just before
// a directory goes, its ask.md, task.md and summary.md are (re)copied into
// the archive and compared byte for byte; a directory with none of them, or
// whose copy does not match, stays. That also covers directories from before
// this behavior, which have no copy yet. Also collects the project's finished
// --worktrees. Returns the ids moved. Never throws.
export async function reclaimResults(db: StateDB, root: string, now: number = Date.now()): Promise<string[]> {
  const moved: string[] = [];
  try {
    const ahelpa = join(root, ".ahelpa");
    if (!isRealDirectory(ahelpa)) return moved;
    const archive = new Archive(defaultRuntimeLayout.archiveDir());
    for (const row of db.listSessions()) {
      if (row.deliveryRoot === root && FINAL.has(row.status) && !await Tmux.hasSession(row.id)) await collectWorktree(row);
    }
    const command = trashCommand();
    if (!command) return moved;
    if (await projectTracksResults(root)) return moved;
    const stamp = new Date(now).toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
    for (const entry of readdirSync(ahelpa, { withFileTypes: true })) {
      if (moved.length >= RECLAIM_LIMIT) break;
      const id = entry.name;
      if (!entry.isDirectory() || id === "jobs" || id.startsWith(".") || id.startsWith("ahelpa-reclaimed-")) continue;
      try {
        const row = db.getSession(id);
        if (row && (!FINAL.has(row.status) || row.launchPid)) continue;
        const ended = archive.get(id);
        if (!ended || !FINAL.has(ended.status) || !(now - Date.parse(ended.archivedAt ?? "") >= RESULT_TTL_MS)) continue;
        if (await Tmux.hasSession(id)) continue;
        const dir = join(ahelpa, id);
        if (existsSync(join(dir, KEEP_MARKER))) continue;
        archive.saveHandoff(id, dir);
        if (!handoffArchived(archive, dir, id)) continue;
        const holder = join(ahelpa, `ahelpa-reclaimed-${id}-${stamp}`);
        renameSync(dir, holder);
        if (await moveToTrash(command, holder)) moved.push(id);
        else try { renameSync(holder, dir); } catch {}
      } catch {}
    }
  } catch {}
  return moved;
}

// The project a session's results live in, for reclaiming after it settles.
export function resultRoot(session: SessionRecord): string {
  return dirname(planSessionHandoff(session).projectDeliveryDir);
}
