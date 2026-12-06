import { StateDB } from "./state";
import { Archive, type ArchivedSession } from "./archive";
import { Wakeup } from "./wakeup";
import { SESSION_STATUS, type SessionStatus } from "./session-lifecycle";
import { planSessionHandoff } from "./file-handoff";
import { endSession, releaseLock, resultRoot, scheduleReclaim } from "./workspace";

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
  // The task and the result outlive the result directory.
  if (session) try { archive.saveHandoff(sessionId, planSessionHandoff(session).sessionDeliveryDir); } catch {}
  await wakeup.notify(sessionId, status);
  wakeup.cleanup(sessionId);
  // After the wakeup, so no waiter waits for it. Finished: the lock goes now;
  // scratch and worktree when draining ends. Dead: the helper is gone, so all
  // of it goes now. A session waiting for the host (error, needs_attention)
  // may continue and keeps everything.
  if (session && status === SESSION_STATUS.Idle) try { await releaseLock(db, session); } catch {}
  if (session && status === SESSION_STATUS.Dead) await endSession(db, session);
  // Older result directories of this project that expired (daemon only, in the background).
  if (session && (status === SESSION_STATUS.Idle || status === SESSION_STATUS.Dead)) scheduleReclaim(db, resultRoot(session));
  return true;
}
