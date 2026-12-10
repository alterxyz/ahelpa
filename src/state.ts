import { Database } from "bun:sqlite";
import { unlinkSync, existsSync } from "fs";
import { SESSION_STATUS, type SessionStatus } from "./session-lifecycle";
import type { HelperRole } from "./drivers/types";
import type { TargetFingerprint } from "./evidence";
import { claudePromptInput, inputDigest } from "./turn-hooks";

// Registration includes preparation: Codex allows ~88s of startup polling,
// and the launch lease is 180s. Five minutes leaves margin for local I/O but
// lets a crashed sender stop suppressing hooks. This never excludes a send.
export const TURN_IN_FLIGHT_MAX_AGE_MS = 5 * 60_000;

interface InFlightTurn { generation: number; startedAt: string; }

export interface SessionRecord {
  id: string;
  parentId: string;
  agentType: string;
  task: string;
  status: SessionStatus;
  ownerToken: string;
  projectPath: string;
  createdAt: string;
  updatedAt: string;
  version: number;
  label?: string | null;
  depth: number;
  agentResumeId?: string | null;
  resumedFrom?: string | null;
  model?: string | null;
  effort?: string | null;
  role?: HelperRole | null;
  safe: boolean;
  checkCmd?: string | null;
  // Host-declared globs the helper's changes belong in; null = no scope (see --scope).
  scope?: string | null;
  baseCommit?: string | null;
  afterId?: string | null;
  nudgedAt?: string | null;
  jobId?: string | null;
  launchPid?: number | null;
  targetFingerprint?: TargetFingerprint | null;
  // Resume keeps the original baseline and excludes every delivery directory
  // in that native conversation, even if old session rows are later reaped.
  targetResultDirs?: string[] | null;
  // The checkout that holds <deliveryRoot>/.ahelpa/<id>/ when that is not the
  // project (a linked worktree's results live in the main checkout). Null: the
  // project itself, as for every session launched before this column existed.
  deliveryRoot?: string | null;
  unblind?: boolean;
  turnHookOffset?: number | null;
  turnStartedAt?: string | null;
  turnInputDigest?: string | null;
  turnInputAmbiguous?: boolean;
  mailBudget?: number | null;
}

export interface CreateSessionInput {
  id: string;
  parentId: string;
  agentType: string;
  task: string;
  ownerToken: string;
  projectPath: string;
  label?: string | null;
  depth?: number;
  resumedFrom?: string;
  model?: string | null;
  effort?: string | null;
  role?: HelperRole | null;
  safe?: boolean;
  checkCmd?: string | null;
  scope?: string | null;
  baseCommit?: string | null;
  afterId?: string | null;
  jobId?: string | null;
  launchPid?: number | null;
  targetFingerprint?: TargetFingerprint | null;
  targetResultDirs?: string[] | null;
  deliveryRoot?: string | null;
  unblind?: boolean;
  mailBudget?: number | null;
}

export interface PeerMailRecord {
  ts: string;
  from: string;
  to: string;
  seq: number;
  bytes: number;
  path: string;
  readAt: string | null;
}

interface SessionRow {
  id: string;
  parent_id: string;
  agent_type: string;
  task: string;
  status: SessionStatus;
  owner_token: string;
  project_path: string;
  created_at: string;
  updated_at: string;
  version: number;
  label: string | null;
  depth: number;
  agent_resume_id: string | null;
  resumed_from: string | null;
  model: string | null;
  effort: string | null;
  role: HelperRole | null;
  safe: number;
  check_cmd: string | null;
  scope: string | null;
  base_commit: string | null;
  after_id: string | null;
  nudged_at: string | null;
  job_id: string | null;
  launch_pid: number | null;
  target_fingerprint: string | null;
  target_result_dirs: string | null;
  delivery_root: string | null;
  unblind: string | null;
  turn_hook_offset: number | null;
  turn_started_at: string | null;
  turn_input_digest: string | null;
  turn_input_history: string | null;
  turn_input_ambiguous: number | null;
  turn_input_sent: number | null;
  turn_in_flight: string | null;
  mail_budget: number | null;
}

function rowToRecord(row: SessionRow): SessionRecord {
  return {
    id: row.id,
    parentId: row.parent_id,
    agentType: row.agent_type,
    task: row.task,
    status: row.status,
    ownerToken: row.owner_token,
    projectPath: row.project_path,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    version: row.version,
    label: row.label,
    depth: row.depth,
    agentResumeId: row.agent_resume_id,
    resumedFrom: row.resumed_from,
    model: row.model,
    effort: row.effort,
    role: row.role,
    safe: row.safe === 1,
    checkCmd: row.check_cmd,
    scope: row.scope,
    baseCommit: row.base_commit,
    afterId: row.after_id,
    nudgedAt: row.nudged_at,
    jobId: row.job_id,
    launchPid: row.launch_pid,
    targetFingerprint: row.target_fingerprint ? JSON.parse(row.target_fingerprint) : null,
    targetResultDirs: row.target_result_dirs ? JSON.parse(row.target_result_dirs) : null,
    deliveryRoot: row.delivery_root,
    unblind: row.unblind === "true",
    turnHookOffset: row.turn_hook_offset,
    turnStartedAt: row.turn_started_at,
    turnInputDigest: row.turn_input_digest,
    turnInputAmbiguous: row.turn_input_ambiguous === 1 || row.turn_input_digest != null
      && (JSON.parse(row.turn_input_history ?? "[]") as string[]).filter(value => value === row.turn_input_digest).length > 1,
    mailBudget: row.mail_budget,
  };
}

export class StateDB {
  private db: Database;

  constructor(dbPath: string) {
    const missing = !existsSync(dbPath);
    try {
      this.db = StateDB.open(dbPath);
    } catch (error) {
      // A database deleted while another connection still held it leaves that
      // connection's -wal and -shm behind, and a new file at the same path
      // fails over them with a disk I/O error (SQLITE_IOERR_SHORT_READ). Remove
      // them and retry once, only after such a failure: removing them whenever
      // the file was missing also removed the files of a process that created
      // the database a moment earlier, which then failed with
      // SQLITE_IOERR_VNODE and could lose its writes (#24).
      if (!missing || !String((error as { code?: unknown }).code ?? "").startsWith("SQLITE_IOERR")) throw error;
      for (const suffix of ["-wal", "-shm"]) try { unlinkSync(dbPath + suffix); } catch {}
      this.db = StateDB.open(dbPath);
    }
  }

  private static open(dbPath: string): Database {
    const db = new Database(dbPath);
    try {
      StateDB.initialize(db);
    } catch (error) {
      try { db.close(); } catch {}
      throw error;
    }
    return db;
  }

  private static initialize(db: Database): void {
    db.exec("PRAGMA busy_timeout = 5000;");
    try {
      db.exec("PRAGMA journal_mode=WAL;");
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code !== "SQLITE_BUSY" && code !== "SQLITE_BUSY_RECOVERY") {
        throw error;
      }
    }
    // Multiple CLI processes may open an old database together. Acquire the
    // write lock before inspecting its schema so migrations cannot race on
    // the same missing column or observe a partially migrated table.
    db.transaction(() => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS sessions (
          id TEXT PRIMARY KEY,
          parent_id TEXT NOT NULL,
          agent_type TEXT NOT NULL,
          task TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT '${SESSION_STATUS.Running}',
          owner_token TEXT NOT NULL,
          project_path TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          label TEXT,
          model TEXT,
          effort TEXT,
          role TEXT,
          safe INTEGER NOT NULL DEFAULT 0
        )
      `);
      const columns = db.prepare("PRAGMA table_info(sessions)").all() as Array<{ name: string }>;
      // Migration: drop legacy tmux_session column.
      if (columns.some((column) => column.name === "tmux_session")) {
        db.exec("ALTER TABLE sessions DROP COLUMN tmux_session");
      }
      // Migration: add depth column for O(1) nesting validation.
      if (!columns.some((column) => column.name === "depth")) {
        db.exec("ALTER TABLE sessions ADD COLUMN depth INTEGER NOT NULL DEFAULT 1");
      }
      // Migration: add agent resume and session lineage columns.
      if (!columns.some((column) => column.name === "agent_resume_id")) {
        db.exec("ALTER TABLE sessions ADD COLUMN agent_resume_id TEXT");
      }
      if (!columns.some((column) => column.name === "resumed_from")) {
        db.exec("ALTER TABLE sessions ADD COLUMN resumed_from TEXT");
      }
      // Migration: add launch-time model/effort columns so resume can reuse them.
      if (!columns.some((column) => column.name === "model")) {
        db.exec("ALTER TABLE sessions ADD COLUMN model TEXT");
      }
      if (!columns.some((column) => column.name === "effort")) {
        db.exec("ALTER TABLE sessions ADD COLUMN effort TEXT");
      }
      // Migration: preserve the launch permission posture across native resume.
      if (!columns.some((column) => column.name === "safe")) {
        db.exec("ALTER TABLE sessions ADD COLUMN safe INTEGER NOT NULL DEFAULT 0");
      }
      // Existing sessions retain an unknown role; new launch defaults must
      // not reinterpret their original model or intended use.
      if (!columns.some((column) => column.name === "role")) {
        db.exec("ALTER TABLE sessions ADD COLUMN role TEXT");
      }
      // Keep the CAS version separate from timestamps used for drain timing.
      if (!columns.some((column) => column.name === "version")) {
        db.exec("ALTER TABLE sessions ADD COLUMN version INTEGER NOT NULL DEFAULT 0");
      }
      // Migration: acceptance command, launch baseline, and hand lineage for evidence.
      // job_id groups the hands of one change so they can be checked and awaited together.
      for (const column of ["check_cmd", "base_commit", "after_id", "nudged_at", "job_id", "target_fingerprint", "target_result_dirs", "delivery_root", "unblind", "scope", "turn_started_at", "turn_input_digest", "turn_input_history", "turn_in_flight"]) {
        if (!columns.some((existing) => existing.name === column)) {
          db.exec(`ALTER TABLE sessions ADD COLUMN ${column} TEXT`);
        }
      }
      if (!columns.some((column) => column.name === "turn_input_ambiguous")) {
        db.exec("ALTER TABLE sessions ADD COLUMN turn_input_ambiguous INTEGER");
      }
      if (!columns.some((column) => column.name === "turn_input_sent")) {
        db.exec("ALTER TABLE sessions ADD COLUMN turn_input_sent INTEGER");
      }
      if (!columns.some((column) => column.name === "turn_hook_offset")) {
        db.exec("ALTER TABLE sessions ADD COLUMN turn_hook_offset INTEGER");
      }
      if (!columns.some((column) => column.name === "launch_pid")) {
        db.exec("ALTER TABLE sessions ADD COLUMN launch_pid INTEGER");
      }
      if (!columns.some((column) => column.name === "mail_sent")) {
        db.exec("ALTER TABLE sessions ADD COLUMN mail_sent INTEGER NOT NULL DEFAULT 0");
      }
      if (!columns.some((column) => column.name === "mail_budget")) {
        db.exec("ALTER TABLE sessions ADD COLUMN mail_budget INTEGER");
      }
      // Metadata survives clean so recipient sequences and receipt evidence
      // do not depend on the sender's continued presence or project path.
      db.exec(`CREATE TABLE IF NOT EXISTS peer_mail (
        to_id TEXT NOT NULL, seq INTEGER NOT NULL, from_id TEXT NOT NULL,
        ts TEXT NOT NULL, bytes INTEGER NOT NULL, path TEXT NOT NULL, read_at TEXT,
        PRIMARY KEY (to_id, seq)
      )`);
    }).immediate();
  }

  createSession(input: CreateSessionInput): SessionRecord {
    const now = new Date().toISOString();
    const depth = input.depth ?? 1;
    this.db.prepare(`
      INSERT INTO sessions (id, parent_id, agent_type, task, status, owner_token, project_path, created_at, updated_at, label, depth, resumed_from, model, effort, safe, role, check_cmd, base_commit, after_id, job_id, launch_pid, target_fingerprint, target_result_dirs, delivery_root, unblind, mail_budget, scope)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      input.id,
      input.parentId,
      input.agentType,
      input.task,
      SESSION_STATUS.Running,
      input.ownerToken,
      input.projectPath,
      now,
      now,
      input.label ?? null,
      depth,
      input.resumedFrom ?? null,
      input.model ?? null,
      input.effort ?? null,
      input.safe ? 1 : 0,
      input.role ?? null,
      input.checkCmd ?? null,
      input.baseCommit ?? null,
      input.afterId ?? null,
      input.jobId ?? null,
      input.launchPid ?? null,
      input.targetFingerprint ? JSON.stringify(input.targetFingerprint) : null,
      input.targetResultDirs ? JSON.stringify(input.targetResultDirs) : null,
      input.deliveryRoot ?? null,
      input.unblind === undefined ? null : String(input.unblind),
      input.mailBudget ?? null,
      input.scope ?? null,
    );
    return this.getSession(input.id) as SessionRecord;
  }

  // Publish only while the running reservation still belongs to this launcher.
  completeLaunch(id: string, launchPid: number, baseCommit?: string | null, status?: SessionStatus, targetFingerprint?: TargetFingerprint | null): boolean {
    return this.db.prepare(`UPDATE sessions SET launch_pid = NULL, status = COALESCE(?, status),
      base_commit = CASE WHEN ? THEN ? ELSE base_commit END,
      target_fingerprint = CASE WHEN ? THEN ? ELSE target_fingerprint END,
      updated_at = ?, version = version + 1 WHERE id = ? AND status = ? AND launch_pid = ?`)
      .run(status ?? null, baseCommit !== undefined ? 1 : 0, baseCommit ?? null, targetFingerprint !== undefined ? 1 : 0, targetFingerprint ? JSON.stringify(targetFingerprint) : null, new Date().toISOString(), id, SESSION_STATUS.Running, launchPid).changes > 0;
  }

  immediateTransaction<T>(fn: () => T): T {
    return this.db.transaction(fn).immediate();
  }

  peerMailCounts(id: string): { sent: number; received: number } {
    const sender = this.db.prepare("SELECT mail_sent AS sent FROM sessions WHERE id = ?").get(id) as { sent: number } | null;
    const receiver = this.db.prepare("SELECT COUNT(*) AS received FROM peer_mail WHERE to_id = ?").get(id) as { received: number };
    return { sent: sender?.sent ?? 0, received: receiver.received };
  }

  nextPeerMailSeq(to: string): number {
    const row = this.db.prepare("SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM peer_mail WHERE to_id = ?").get(to) as { seq: number };
    return row.seq;
  }

  // Called inside mail's immediate transaction, together with budget checks
  // and file delivery. Concurrent CLI processes cannot reserve the same seq
  // or consume the same remaining budget slot.
  recordPeerMail(message: PeerMailRecord): void {
    this.db.prepare("INSERT INTO peer_mail (to_id, seq, from_id, ts, bytes, path) VALUES (?, ?, ?, ?, ?, ?)")
      .run(message.to, message.seq, message.from, message.ts, message.bytes, message.path);
    this.db.prepare("UPDATE sessions SET mail_sent = mail_sent + 1 WHERE id = ?").run(message.from);
  }

  listPeerMail(to: string): PeerMailRecord[] {
    return this.db.prepare(`SELECT ts, from_id AS "from", to_id AS "to", seq, bytes, path, read_at AS readAt
      FROM peer_mail WHERE to_id = ? ORDER BY seq`).all(to) as PeerMailRecord[];
  }

  markPeerMailRead(to: string, seq: number): void {
    this.db.prepare("UPDATE peer_mail SET read_at = COALESCE(read_at, ?) WHERE to_id = ? AND seq = ?")
      .run(new Date().toISOString(), to, seq);
  }

  getSession(id: string): SessionRecord | null {
    const row = this.db.prepare("SELECT * FROM sessions WHERE id = ?").get(id) as SessionRow | null;
    return row ? rowToRecord(row) : null;
  }

  updateStatus(id: string, status: SessionStatus): void {
    const now = new Date().toISOString();
    this.db.prepare("UPDATE sessions SET status = ?, updated_at = ?, version = version + 1 WHERE id = ?")
      .run(status, now, id);
  }

  markLaunchRolledBack(id: string): void {
    this.db.prepare("UPDATE sessions SET status = ?, launch_pid = NULL, updated_at = ?, version = version + 1 WHERE id = ?")
      .run(SESSION_STATUS.Dead, new Date().toISOString(), id);
  }

  compareAndSetStatus(id: string, expected: SessionStatus, status: SessionStatus, expectedVersion?: number): boolean {
    // Increment under SQLite's write lock: processes must not read/increment/write in JS.
    return this.db.prepare(`UPDATE sessions SET status = ?, updated_at = ?, version = version + 1
      WHERE id = ? AND status = ? AND (? IS NULL OR version = ?)`)
      .run(status, new Date().toISOString(), id, expected, expectedVersion ?? null, expectedVersion ?? null).changes > 0;
  }

  // Invalidates every compare-and-set prepared against the current row, such as
  // a daemon refresh already past its lease check, without changing the row.
  bumpVersion(id: string): void {
    this.db.prepare("UPDATE sessions SET version = version + 1 WHERE id = ?").run(id);
  }

  updateResumeId(id: string, agentResumeId: string): void {
    const now = new Date().toISOString();
    this.db.prepare("UPDATE sessions SET agent_resume_id = ?, updated_at = ?, version = version + 1 WHERE id = ?")
      .run(agentResumeId, now, id);
  }

  // Persisted, not in-process: a restarted daemon or an inline refresh from
  // another process must not nudge the same helper twice.
  markNudged(id: string): void {
    this.db.prepare("UPDATE sessions SET nudged_at = ?, updated_at = ?, version = version + 1 WHERE id = ?")
      .run(new Date().toISOString(), new Date().toISOString(), id);
  }

  // Claim a log batch under the row-version guard, including the nudge marker
  // when applicable. Concurrent inline monitors cannot consume it twice.
  consumeTurnHook(id: string, version: number, offset: number, nudge = false): boolean {
    return this.db.prepare(`UPDATE sessions SET turn_hook_offset = ?,
      nudged_at = CASE WHEN ? THEN ? ELSE nudged_at END, version = version + 1
      WHERE id = ? AND status = ? AND version = ? AND (? = 0 OR nudged_at IS NULL)`)
      .run(offset, nudge ? 1 : 0, new Date().toISOString(), id, SESSION_STATUS.Running, version, nudge ? 1 : 0).changes > 0;
  }

  beginTurn(id: string, version: number, input: string): SessionRecord | null {
    return this.immediateTransaction(() => {
      const row = this.db.prepare("SELECT * FROM sessions WHERE id = ?").get(id) as SessionRow | null;
      if (!row || row.version !== version) return null;
      const digest = inputDigest(input);
      const candidates = [...new Set([digest, ...(row.agent_type === "claude-code" ? [inputDigest(claudePromptInput(input))] : [])])];
      const history = JSON.parse(row.turn_input_history ?? "[]") as string[];
      // Literal markup cannot be distinguished from the renderer's envelope.
      // Store both aliases in history, but keep the submitted digest unstripped.
      const ambiguous = (row.agent_type === "claude-code" && /<\/?pasted_content\b/u.test(input))
        || candidates.some(candidate => history.includes(candidate));
      // An idle terminal can still accept follow-ups; register the delivery
      // without rearming its settled status. Dead launches remain cancelled.
      const changed = this.db.prepare(`UPDATE sessions SET turn_started_at = ?, turn_input_digest = ?,
        turn_input_history = ?, turn_input_ambiguous = ?, turn_input_sent = 1, version = version + 1
        WHERE id = ? AND version = ? AND status IN (?, ?, ?, ?)`)
        .run(new Date().toISOString(), digest, JSON.stringify([...history, ...candidates]), ambiguous ? 1 : 0,
          id, version, SESSION_STATUS.Running, SESSION_STATUS.NeedsAttention, SESSION_STATUS.Error, SESSION_STATUS.Idle).changes;
      return changed ? this.getSession(id) : null;
    });
  }

  // turn_input_sent records transport success, never ownership or exclusion.
  // An interrupted sender cannot block later sends or daemon/launch-lease work.
  // Register optimistically before transport. A stale snapshot may still send,
  // but its turn cannot safely use hooks: another registration may be in flight.
  registerTurn(id: string, version: number, input: string, options: { nudge?: boolean; hookOffset?: number } = {}) {
    return this.immediateTransaction(() => {
      const previous = this.db.prepare("SELECT * FROM sessions WHERE id = ?").get(id) as SessionRow | null;
      if (!previous || (options.nudge && previous.nudged_at != null)) {
        throw new Error(`Session ${id} changed before sending the new turn`);
      }
      let session = this.beginTurn(id, version, input);
      const stale = !session && previous.version !== version;
      if (stale) session = this.beginTurn(id, previous.version, input);
      if (!session) throw new Error(`Session ${id} changed before sending the new turn`);
      const now = Date.now();
      const inFlight = (JSON.parse(previous.turn_in_flight ?? "[]") as InFlightTurn[])
        .filter(entry => now - Date.parse(entry.startedAt) <= TURN_IN_FLIGHT_MAX_AGE_MS);
      const overlap = stale || inFlight.length > 0;
      inFlight.push({ generation: session.version, startedAt: new Date(now).toISOString() });
      this.db.prepare(`UPDATE sessions SET
        turn_input_sent = 0, turn_in_flight = ?,
        turn_input_ambiguous = CASE WHEN ? THEN 1 ELSE turn_input_ambiguous END,
        nudged_at = CASE WHEN ? THEN ? ELSE nudged_at END,
        turn_hook_offset = COALESCE(?, turn_hook_offset) WHERE id = ?`)
        .run(JSON.stringify(inFlight), overlap ? 1 : 0, options.nudge ? 1 : 0, new Date().toISOString(), options.hookOffset ?? null, id);
      const registered = this.db.prepare("SELECT * FROM sessions WHERE id = ?").get(id) as SessionRow;
      return { previous, registered, overlap, session: rowToRecord(registered) };
    });
  }

  finishTurn(registration: ReturnType<StateDB["registerTurn"]>, delivered: boolean): SessionRecord | null {
    return this.immediateTransaction(() => {
      const { previous, registered } = registration;
      const current = this.db.prepare("SELECT * FROM sessions WHERE id = ?").get(previous.id) as SessionRow | null;
      if (!current) return null;
      // Remove only this generation, even if a newer input replaced it or the
      // sender failed. Rollback must not restore a completed sender's entry.
      const inFlight = (JSON.parse(current.turn_in_flight ?? "[]") as InFlightTurn[])
        .filter(entry => entry.generation !== registered.version);
      this.db.prepare("UPDATE sessions SET turn_in_flight = ? WHERE id = ?")
        .run(JSON.stringify(inFlight), previous.id);
      // History is appended atomically with every registration, even when inputs
      // repeat or the wall clock stands still. Row versions also change for hooks,
      // model updates and kill; those alone do not mean another input was sent.
      if (current.turn_input_history !== registered.turn_input_history) {
        this.db.prepare(`UPDATE sessions SET turn_input_ambiguous = 1, version = version + 1
          WHERE id = ? AND version = ? AND COALESCE(turn_input_ambiguous, 0) != 1`)
          .run(previous.id, current.version);
      } else if (!delivered) {
        // Restore only our own failed registration. Never overwrite a newer
        // delivery or revive a status changed by kill/settle during transport.
        this.db.prepare(`UPDATE sessions SET turn_started_at = ?, turn_input_digest = ?,
          turn_input_history = ?, turn_input_ambiguous = ?, turn_input_sent = ?, nudged_at = ?,
          turn_hook_offset = ?, version = version + 1 WHERE id = ? AND version = ?`)
          .run(previous.turn_started_at, previous.turn_input_digest, previous.turn_input_history,
            registration.overlap || current.turn_input_ambiguous !== registered.turn_input_ambiguous
              ? 1 : previous.turn_input_ambiguous,
            previous.turn_input_sent, previous.nudged_at, previous.turn_hook_offset,
            previous.id, current.version);
      } else {
        this.db.prepare(`UPDATE sessions SET turn_input_sent = 1, version = version + 1 WHERE id = ? AND version = ?`)
          .run(previous.id, current.version);
      }
      return this.getSession(previous.id);
    });
  }

  updateModel(id: string, model: string, effort: string | null): void {
    this.db.prepare("UPDATE sessions SET model = ?, effort = ?, updated_at = ?, version = version + 1 WHERE id = ?")
      .run(model, effort, new Date().toISOString(), id);
  }

  listJobSessions(jobId: string): SessionRecord[] {
    const rows = this.db.prepare("SELECT * FROM sessions WHERE job_id = ? ORDER BY created_at ASC").all(jobId) as SessionRow[];
    return rows.map(rowToRecord);
  }

  listSessions(parentId?: string): SessionRecord[] {
    if (parentId !== undefined) {
      const rows = this.db.prepare("SELECT * FROM sessions WHERE parent_id = ? ORDER BY updated_at DESC").all(parentId) as SessionRow[];
      return rows.map(rowToRecord);
    }
    const rows = this.db.prepare("SELECT * FROM sessions ORDER BY updated_at DESC").all() as SessionRow[];
    return rows.map(rowToRecord);
  }

  deleteSession(id: string): void {
    this.db.prepare("DELETE FROM sessions WHERE id = ?").run(id);
  }

  deleteSessionsByStatus(status: SessionStatus): number {
    return this.db.prepare("DELETE FROM sessions WHERE status = ?").run(status).changes;
  }

  listActiveSessions(): SessionRecord[] {
    const rows = this.db.prepare("SELECT * FROM sessions WHERE status IN (?, ?, ?)").all(SESSION_STATUS.Running, SESSION_STATUS.Draining, SESSION_STATUS.NeedsAttention) as SessionRow[];
    return rows.map(rowToRecord);
  }

  transaction(fn: () => void): void {
    this.db.transaction(fn)();
  }

  close(): void {
    this.db.close();
  }
}
