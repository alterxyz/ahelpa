import { constants, copyFileSync, lstatSync, mkdirSync, renameSync, writeFileSync, readFileSync, existsSync, statSync } from "fs";
import { randomBytes } from "crypto";
import { join } from "path";
import type { SessionStatus } from "./session-lifecycle";
import type { SessionRecord } from "./state";

// The files a host or a later hand reads from a result directory.
export const HANDOFF_FILES = ["ask.md", "task.md", "summary.md"];

// What the daemon keeps per settled session, and what `logs` reads back
// after the tmux session is gone.
export interface ArchivedSession {
  status: SessionStatus;
  lastOutput?: string;
  reason?: string;
  agentResumeId?: string;
}

export class Archive {
  private basePath: string;

  constructor(basePath: string) {
    this.basePath = basePath;
    mkdirSync(basePath, { recursive: true });
  }

  save(sessionId: string, data: ArchivedSession): void {
    const dir = `${this.basePath}/${sessionId}`;
    mkdirSync(dir, { recursive: true });
    const payload = { ...data, archivedAt: new Date().toISOString() };
    writeFileSync(`${dir}/message.json`, JSON.stringify(payload, null, 2));
  }

  // A copy of the task and the result beside the snapshot, so they outlive
  // the session's result directory in the project, which is reclaimed.
  saveHandoff(sessionId: string, sessionDir: string): void {
    const dir = `${this.basePath}/${sessionId}`;
    mkdirSync(dir, { recursive: true });
    for (const name of HANDOFF_FILES) {
      const source = join(sessionDir, name);
      try { if (!lstatSync(source).isFile()) continue; } catch { continue; }
      const temporary = join(dir, `.${name}.${randomBytes(6).toString("hex")}`);
      copyFileSync(source, temporary, constants.COPYFILE_EXCL);
      renameSync(temporary, join(dir, name));
    }
  }

  // The archived copy of one handoff file, or null.
  handoffPath(sessionId: string, name: string): string | null {
    const path = `${this.basePath}/${sessionId}/${name}`;
    try { return lstatSync(path).isFile() ? path : null; } catch { return null; }
  }

  get(sessionId: string): (ArchivedSession & { archivedAt?: string }) | null {
    const path = `${this.basePath}/${sessionId}/message.json`;
    if (!existsSync(path)) return null;
    return JSON.parse(readFileSync(path, "utf-8"));
  }

  // A host can rearm the same session while its previous archive remains.
  // Only expose reasons belonging to the currently settled turn and status.
  reasonFor(session: SessionRecord): { reason?: string } {
    if (session.status === "running") return {};
    try {
      const archived = this.get(session.id);
      if (archived?.reason && archived.status === session.status
        && Date.parse(archived.archivedAt ?? "") >= Date.parse(session.turnStartedAt ?? session.createdAt)) {
        return { reason: archived.reason };
      }
    } catch { /* Missing or damaged archives must not break status queries. */ }
    return {};
  }

  // archivedAt has millisecond precision; even an identical settlement in
  // that same millisecond must be distinguishable from a previous turn.
  revision(sessionId: string): string | null {
    const path = `${this.basePath}/${sessionId}/message.json`;
    try {
      const stat = statSync(path, { bigint: true });
      return `${stat.ino}:${stat.mtimeNs}:${stat.ctimeNs}`;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }
}
