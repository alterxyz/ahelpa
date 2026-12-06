// While a helper works in a linked git worktree, ahelpa locks that worktree
// (`git worktree lock --reason "ahelpa <id> running"`), so `git worktree
// remove` and `prune`, and anyone tidying worktrees, leave it alone until the
// helper is done: the lock is a finalizer, held by the session and released
// when it ends. ahelpa only ever releases a lock whose reason is its own for
// that session; a lock someone else took is reported and left in place.

import { existsSync, lstatSync, readFileSync } from "fs";
import { dirname, join, resolve } from "path";

export function lockReason(sessionId: string): string {
  return `ahelpa ${sessionId} running`;
}

export interface LinkedWorktree {
  // The worktree's top directory and its administrative directory under the main .git.
  root: string;
  gitdir: string;
}

// The linked worktree holding `path`, read from its .git file without running
// git; null for a main checkout, a submodule, or no repository.
export function linkedWorktreeOf(path: string): LinkedWorktree | null {
  try {
    for (let dir = resolve(path); ; dir = dirname(dir)) {
      const stat = lstatSync(join(dir, ".git"), { throwIfNoEntry: false });
      if (stat?.isDirectory()) return null;
      if (stat?.isFile()) {
        const gitdir = /^gitdir: (.+)$/m.exec(readFileSync(join(dir, ".git"), "utf8"))?.[1]?.trim();
        if (!gitdir) return null;
        const resolved = resolve(dir, gitdir);
        // A submodule's git dir has no commondir; only a linked worktree's does.
        return existsSync(join(resolved, "commondir")) ? { root: dir, gitdir: resolved } : null;
      }
      if (dirname(dir) === dir) return null;
    }
  } catch {
    return null;
  }
}

// The lock's reason ("" for a lock without one), or null when not locked.
export function currentLock(worktree: LinkedWorktree): string | null {
  try {
    return readFileSync(join(worktree.gitdir, "locked"), "utf8").replace(/\n$/, "");
  } catch {
    return null;
  }
}

export type LockState = "locked" | "held-by-other" | "released" | "not-locked" | "not-ours" | "failed";
export interface LockOutcome { path: string; state: LockState; detail?: string }

export const LOCK_GIT_TIMEOUT_MS = 5_000;

// Killed after its deadline: a stalled git or filesystem must not hold up a
// launch, a settlement or a kill. A timeout is a failure with a reason.
async function git(root: string, args: string[], timeoutMs = LOCK_GIT_TIMEOUT_MS): Promise<{ ok: boolean; detail: string }> {
  try {
    // Without the caller's GIT_* variables: a daemon started from a git hook would inherit GIT_DIR.
    const env: Record<string, string | undefined> = { ...process.env };
    for (const key of Object.keys(env)) if (key.startsWith("GIT_")) delete env[key];
    const proc = Bun.spawn(["git", "-C", root, ...args], { stdout: "ignore", stderr: "pipe", stdin: "ignore", env });
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; try { proc.kill("SIGKILL"); } catch {} }, timeoutMs);
    try {
      const code = await proc.exited;
      if (timedOut) return { ok: false, detail: `git ${args.slice(0, 2).join(" ")} did not finish within ${timeoutMs / 1000} s` };
      let grace: ReturnType<typeof setTimeout> | undefined;
      const stderr = await Promise.race([new Response(proc.stderr).text(), new Promise<string>((done) => { grace = setTimeout(() => done(""), 1_000); })]);
      clearTimeout(grace);
      return { ok: code === 0, detail: stderr.trim() };
    } finally { clearTimeout(timer); }
  } catch (error) {
    return { ok: false, detail: error instanceof Error ? error.message : String(error) };
  }
}

// Null when `path` is not in a linked worktree. Never fails a launch: an
// existing lock or a git error is reported, not thrown.
export async function lockWorktree(path: string, sessionId: string): Promise<LockOutcome | null> {
  const worktree = linkedWorktreeOf(path);
  if (!worktree) return null;
  const existing = currentLock(worktree);
  // Already ours (a follow-up turn, or a lock that survived): nothing to take.
  if (existing === lockReason(sessionId)) return { path: worktree.root, state: "locked" };
  if (existing !== null) return { path: worktree.root, state: "held-by-other", detail: existing || "(no reason given)" };
  const locked = await git(worktree.root, ["worktree", "lock", "--reason", lockReason(sessionId), worktree.root]);
  return locked.ok ? { path: worktree.root, state: "locked" } : { path: worktree.root, state: "failed", detail: locked.detail };
}

// Releases the lock only if it is this session's. Null when `path` is not in
// a linked worktree (or the worktree is gone).
export async function unlockWorktree(path: string, sessionId: string): Promise<LockOutcome | null> {
  const worktree = linkedWorktreeOf(path);
  if (!worktree) return null;
  const existing = currentLock(worktree);
  if (existing === null) return { path: worktree.root, state: "not-locked" };
  if (existing !== lockReason(sessionId)) return { path: worktree.root, state: "not-ours", detail: existing || "(no reason given)" };
  const unlocked = await git(worktree.root, ["worktree", "unlock", worktree.root]);
  return unlocked.ok ? { path: worktree.root, state: "released" } : { path: worktree.root, state: "failed", detail: unlocked.detail };
}

// Never throws: a lock that cannot be released is recorded, not fatal.
export async function releaseWorktreeLock(path: string, sessionId: string): Promise<LockOutcome | null> {
  try {
    return await unlockWorktree(path, sessionId);
  } catch (error) {
    return { path, state: "failed", detail: error instanceof Error ? error.message : String(error) };
  }
}
