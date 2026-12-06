import { StateDB } from "./state";
import { Archive, type ArchivedSession } from "./archive";
import { Wakeup } from "./wakeup";
import { SESSION_STATUS, type SessionStatus } from "./session-lifecycle";
import { planSessionHandoff } from "./file-handoff";
import { releaseWorktreeLock } from "./worktree-lock";
import { endSession, reclaimResults, resultRoot } from "./workspace";

export async function settle(
  db: StateDB,
  archive: Archive,
  wakeup: Wakeup,
  sessionId: string,
  status: SessionStatus,
  archived: ArchivedSession,
  expectedStatus?: SessionStatus,
  expectedVersion?: number,
): Promise<boolean> {
  let settled = false;
  db.transaction(() => {
    if (expectedStatus !== undefined) {
      if (!db.compareAndSetStatus(sessionId, expectedStatus, status, expectedVersion)) return;
    } else {
      db.updateStatus(sessionId, status);
    }
    archive.save(sessionId, archived);
    settled = true;
  });
  if (!settled) return false;
  // Outside the transaction, best effort: none of this may undo the settlement.
  const session = db.getSession(sessionId);
  if (session) {
    // The task and the result outlive the result directory.
    try { archive.saveHandoff(sessionId, planSessionHandoff(session).sessionDeliveryDir); } catch {}
    // Finished: the lock goes now; scratch and worktree when draining ends.
    // Dead: the helper is gone, so all of it goes now. A session waiting for
    // the host (error, needs_attention) may continue and keeps everything.
    if (status === SESSION_STATUS.Idle) await releaseWorktreeLock(session.projectPath, sessionId);
    if (status === SESSION_STATUS.Dead) await endSession(session);
  }
  await wakeup.notify(sessionId, status);
  wakeup.cleanup(sessionId);
  // After the wakeup: older result directories of this project that expired.
  if (session && (status === SESSION_STATUS.Idle || status === SESSION_STATUS.Dead)) await reclaimResults(db, resultRoot(session));
  return true;
}
