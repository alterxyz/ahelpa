// What happens to a helper's workspace once its work is out. The task and
// the result (ask.md, task.md, summary.md) are copied into the runtime archive
// when the session settles; everything else a helper leaves is working space:
// - scratch is removed when the helper is done;
// - a worktree ahelpa created for --worktree goes to the system Trash once
//   nobody works in it, it is clean, and every commit on its branch is also on
//   another branch or a remote;
// - the result directory in the project goes to the system Trash a day after
//   the session ended, once its handoff is archived.
// Nothing of an active session is touched, and apart from scratch nothing is
// deleted outright.

import { existsSync, lstatSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, symlinkSync, unlinkSync } from "fs";
import { rm } from "fs/promises";
import { basename, dirname, join } from "path";
import type { SessionRecord, StateDB } from "./state";
import { Archive, HANDOFF_FILES } from "./archive";
import { Tmux } from "./tmux";
import { defaultRuntimeLayout } from "./runtime-layout";
import { planSessionHandoff } from "./file-handoff";
import { currentLock, linkedWorktreeOf, lockWorktree, releaseWorktreeLock } from "./worktree-lock";

// How long a result directory stays in the project after its session ended.
export const RESULT_TTL_MS = 24 * 3_600_000;
// A file of this name in a result directory keeps it.
export const KEEP_MARKER = "KEEP";
const FINAL = new Set(["idle", "dead", "error"]);
const ACTIVE = new Set(["running", "draining", "needs_attention"]);
// One reclaim pass moves at most this many directories and runs at most this long.
const RECLAIM_LIMIT = 20;
const RECLAIM_BUDGET_MS = 10_000;
const TRASH_TIMEOUT_MS = 10_000;
// A directory a pass renamed but did not get to move to the Trash.
const RECLAIMED = /^ahelpa-reclaimed-(.+)-\d{8}T\d{6}Z$/;

type Session = Pick<SessionRecord, "id" | "projectPath" | "deliveryRoot">;

function isRealDirectory(path: string): boolean {
  try { return lstatSync(path).isDirectory(); } catch { return false; }
}

function exists(path: string): boolean {
  try { lstatSync(path); return true; } catch { return false; }
}

function stamp(now = Date.now()): string {
  return new Date(now).toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
}

// Scratch is ahelpa's temporary space for the helper (its TMPDIR); never
// evidence. Removed without blocking the caller's event loop.
export async function removeScratch(sessionId: string): Promise<void> {
  const dir = defaultRuntimeLayout.scratchDir(sessionId);
  if (isRealDirectory(dir)) await rm(dir, { recursive: true, force: true });
}

// Git with none of the caller's GIT_* variables (a daemon started from a hook
// would otherwise inherit GIT_DIR), untranslated messages, read-only locking,
// and a deadline. Null when it timed out or its output could not be read in time.
async function git(cwd: string, args: string[], timeoutMs = 5_000): Promise<{ code: number; out: string; err: string } | null> {
  try {
    const env: Record<string, string | undefined> = { ...process.env, GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" };
    for (const key of Object.keys(env)) if (key.startsWith("GIT_") && key !== "GIT_OPTIONAL_LOCKS") delete env[key];
    const proc = Bun.spawn(["git", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe", stdin: "ignore", env });
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; try { proc.kill("SIGKILL"); } catch {} }, timeoutMs);
    try {
      const code = await proc.exited;
      if (timedOut) return null;
      let grace: ReturnType<typeof setTimeout> | undefined;
      const read = await Promise.race([
        Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]),
        new Promise<null>((done) => { grace = setTimeout(() => done(null), 1_000); }),
      ]);
      clearTimeout(grace);
      return read ? { code, out: read[0], err: read[1] } : null;
    } finally { clearTimeout(timer); }
  } catch { return null; }
}

async function moveToTrash(command: string[], path: string): Promise<boolean> {
  try {
    const proc = Bun.spawn([...command, path], { stdout: "ignore", stderr: "ignore", stdin: "ignore" });
    const timer = setTimeout(() => { try { proc.kill("SIGKILL"); } catch {} }, TRASH_TIMEOUT_MS);
    await proc.exited;
    clearTimeout(timer);
  } catch {}
  return !exists(path);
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

// Renamed first, so it is easy to find in the Trash; renamed back if the
// Trash command fails. True when it left.
async function trashUnder(path: string, name: string, command: string[]): Promise<boolean> {
  const holder = join(dirname(path), name);
  if (exists(holder)) return false;
  try { renameSync(path, holder); } catch { return false; }
  if (await moveToTrash(command, holder)) return true;
  try { renameSync(holder, path); } catch {}
  return false;
}

function inside(path: string, dir: string): boolean {
  return path === dir || path.startsWith(`${dir}/`);
}

function realOr(path: string): string {
  try { return realpathSync(path); } catch { return path; }
}

// Another session that works in this directory and is not done: active in
// the database, being launched, or with a live terminal.
export async function otherSessionIn(db: StateDB, dir: string, except: string): Promise<SessionRecord | null> {
  const real = realOr(dir);
  for (const row of db.listSessions()) {
    if (row.id === except) continue;
    if (!inside(row.projectPath, dir) && !inside(realOr(row.projectPath), real)) continue;
    if (ACTIVE.has(row.status) || row.launchPid || await Tmux.hasSession(row.id)) return row;
  }
  return null;
}

// This session no longer needs its worktree lock. If another session still
// works there (a resumed helper reuses the worktree), the lock passes to it.
export async function releaseLock(db: StateDB, session: Session): Promise<void> {
  const outcome = await releaseWorktreeLock(session.projectPath, session.id);
  if (!outcome || outcome.state !== "released") return;
  const other = await otherSessionIn(db, outcome.path, session.id);
  if (other) await lockWorktree(outcome.path, other.id);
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

// A worktree ahelpa made goes to the Trash, whole and with its ignored files,
// when no other session works in it, it is unlocked, has no submodule
// repository, has no uncommitted change, and every commit on its branch is
// also on another branch or a remote-tracking ref (pushed, or merged). git
// then forgets it; the branch stays. Otherwise it stays where it is. Never throws.
export async function collectWorktree(db: StateDB, session: Session, now = Date.now()): Promise<boolean> {
  try {
    const own = ownWorktree(session);
    if (!own) return false;
    const worktree = linkedWorktreeOf(own.path);
    if (!worktree || currentLock(worktree) !== null) return false;
    // As git itself refuses: a linked worktree's submodule repositories live in
    // git's record of it (<gitdir>/modules), which goes when git forgets it.
    if (exists(join(worktree.gitdir, "modules"))) return false;
    if (await otherSessionIn(db, own.path, session.id)) return false;
    const status = await git(own.path, ["status", "--porcelain", "-z", "--untracked-files=all"]);
    if (!status || status.code !== 0) return false;
    if (status.out.split("\0").some((entry) => entry && !/^.. \.ahelpa(\/|$)/.test(entry))) return false;
    const unique = await git(own.path, ["rev-list", "--count", "HEAD", "--not", `--exclude=ahelpa/${session.id}`, "--branches", "--remotes"]);
    if (!unique || unique.code !== 0 || unique.out.trim() !== "0") return false;
    const command = trashCommand();
    if (!command) return false;
    // ahelpa's own link into the main checkout's results points outside the worktree: not trashed with it.
    const link = join(own.path, ".ahelpa", session.id);
    let target: string | null = null;
    try { if (lstatSync(link).isSymbolicLink()) { target = readlinkSync(link); unlinkSync(link); } } catch {}
    if (!await trashUnder(own.path, `ahelpa-worktree-${session.id}-${stamp(now)}`, command)) {
      if (target) try { symlinkSync(target, link); } catch {}
      return false;
    }
    // The directory is gone; this drops git's record of it (its index and HEAD log).
    await git(own.main, ["worktree", "remove", own.path]);
    return true;
  } catch { return false; }
}

// The helper is done for good (it ended dead, was killed, or finished
// draining): its lock, its scratch and, when nothing there is unique, its worktree go.
export async function endSession(db: StateDB, session: Session): Promise<void> {
  try { await releaseLock(db, session); } catch {}
  try { await removeScratch(session.id); } catch {}
  await collectWorktree(db, session);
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

// A project that keeps its .ahelpa/ under version control has chosen to keep
// it. Only a clear "not a repository" or an empty file list lets reclaiming go
// ahead; any other answer, or none in time, counts as tracked.
async function projectTracksResults(root: string): Promise<boolean> {
  const repo = await git(root, ["rev-parse", "--git-dir"]);
  if (!repo) return true;
  if (repo.code !== 0) return !/not a git repository/i.test(repo.err);
  const tracked = await git(root, ["ls-files", "-z", "--", ".ahelpa"]);
  return !tracked || tracked.code !== 0 || tracked.out.length > 0;
}

// Result directories in <root>/.ahelpa/ of sessions this runtime archived as
// ended more than a day ago go to the Trash as ahelpa-reclaimed-<id>-<time>.
// Skipped: an active session (database or tmux); one a session that is not
// finished (running, waiting for the host) still reads (it was launched
// --after it, or resumed from it); a directory holding
// a KEEP file; and every directory of a project whose .ahelpa/ is tracked by
// git. Just before a directory goes, its ask.md, task.md and summary.md are
// (re)copied into the archive and compared byte for byte; one with none of
// them, or whose copy does not match, stays. That also covers directories from
// before this behavior. A directory a stopped pass left renamed in place
// (ahelpa-reclaimed-<id>-<time>) is handed to the Trash as it is, under the
// same checks for <id>, if its handoff still matches the archive. The
// project's finished --worktrees are collected too.
// A pass stops at its first failed move and after 10 seconds. Returns the ids
// moved. Never throws.
export async function reclaimResults(db: StateDB, root: string, now: number = Date.now()): Promise<string[]> {
  const moved: string[] = [];
  const deadline = Date.now() + RECLAIM_BUDGET_MS;
  try {
    const ahelpa = join(root, ".ahelpa");
    if (!isRealDirectory(ahelpa)) return moved;
    const rows = db.listSessions();
    for (const row of rows) {
      if (Date.now() > deadline) return moved;
      if (row.deliveryRoot === root && FINAL.has(row.status) && !await Tmux.hasSession(row.id)) await collectWorktree(db, row, now);
    }
    const command = trashCommand();
    if (!command || await projectTracksResults(root)) return moved;
    const archive = new Archive(defaultRuntimeLayout.archiveDir());
    // Directories an unfinished session may still read (error waits for the host).
    const read = new Set<string>();
    for (const row of rows) {
      if (ACTIVE.has(row.status) || row.status === "error" || row.launchPid) for (const id of [row.afterId, row.resumedFrom]) if (id) read.add(id);
    }
    for (const entry of readdirSync(ahelpa, { withFileTypes: true })) {
      if (moved.length >= RECLAIM_LIMIT || Date.now() > deadline) break;
      if (!entry.isDirectory()) continue;
      const leftover = RECLAIMED.exec(entry.name);
      const id = leftover ? leftover[1] : entry.name;
      if (!leftover && (id === "jobs" || id.startsWith(".") || id.startsWith("ahelpa-"))) continue;
      const row = db.getSession(id);
      if (row && (!FINAL.has(row.status) || row.launchPid)) continue;
      if (read.has(id)) continue;
      let ended;
      try { ended = archive.get(id); } catch { continue; }
      if (!ended || !FINAL.has(ended.status) || !(now - Date.parse(ended.archivedAt ?? "") >= RESULT_TTL_MS)) continue;
      const dir = join(ahelpa, entry.name);
      if (exists(join(dir, KEEP_MARKER))) continue;
      if (await Tmux.hasSession(id)) continue;
      if (leftover) {
        // Already renamed, with its handoff archived before that: no second rename.
        if (!handoffArchived(archive, dir, id)) continue;
        if (!await moveToTrash(command, dir)) break;
      } else {
        try { archive.saveHandoff(id, dir); } catch { continue; }
        if (!handoffArchived(archive, dir, id)) continue;
        if (!await trashUnder(dir, `ahelpa-reclaimed-${id}-${stamp(now)}`, command)) break;
      }
      moved.push(id);
    }
  } catch {}
  return moved;
}

// The project a session's results live in.
export function resultRoot(session: SessionRecord): string {
  return dirname(planSessionHandoff(session).projectDeliveryDir);
}

// Reclaiming runs in the background of the daemon only, one pass per project
// at a time, so no settlement and no host command waits for it. A daemon that
// exits on its own waits for passes in flight; one that is stopped may leave a
// directory renamed in place, which the next pass in that project finishes.
const inFlight = new Map<string, Promise<string[]>>();
let background = false;

export function reclaimInBackground(): void {
  background = true;
}

export function scheduleReclaim(db: StateDB, root: string): void {
  if (!background || inFlight.has(root)) return;
  const pass = reclaimResults(db, root).finally(() => inFlight.delete(root));
  inFlight.set(root, pass);
}

export async function reclaimsDone(): Promise<void> {
  await Promise.all([...inFlight.values()]);
}
