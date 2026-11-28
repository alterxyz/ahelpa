// `launch --shell mirage`: a Claude reviewer whose Bash tool runs in a Mirage
// workspace (https://github.com/strukto-ai/mirage) instead of the host shell.
// The project is mounted read-only at its own path; only the result directory
// and scratch are writable; the session's Claude settings (which hold hooks
// that run on the host) are hidden; gh and git commit are refused by policy and
// every command lands in `mirage workspace logs`. The driver also limits Claude
// to the Bash tool and no MCP servers, since the file tools and MCP servers
// work on the host directly. Evaluation: docs/backends/mirage.md.
import { appendFileSync, existsSync, realpathSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { parseScope } from "./evidence";
import { defaultRuntimeLayout } from "./runtime-layout";
import { shellEscape } from "./shell";
import type { SessionRecord } from "./state";

export const MIRAGE_CONFIG_FILE = "mirage-workspace.json";
const SECRET_GLOBS = [".env", ".env.*", "*.pem", "*.key"];

export interface MirageShellPaths {
  project: string;
  deliveryDir: string;
  taskFile: string;
  scratchDir: string;
  // Canonical --hide globs, relative to the project, comma-joined (see parseHide).
  hide?: string;
}


export const mirageWorkspaceId = (sessionId: string): string => `ahelpa-${sessionId}`;

// A disk mount at the path the helper uses, backed by the resolved directory
// (macOS /tmp is a symlink to /private/tmp).
function disk(path: string, mode: "read" | "write") {
  return { vfs: "disk", mode, config: { root: existsSync(path) ? realpathSync(path) : path } };
}

// --hide entries as Mirage globs relative to the project. A plain directory
// entry also hides what is under it. Mirage's `**/` needs at least one
// directory, so every combination of dropping `**/` segments is listed too
// (`**/a/**/b` also gives `a/**/b`, `**/a/b`, `a/b`), the matches Bun.Glob
// makes for --scope. Mirage's `*` also crosses `/`, so a hide can reach deeper
// than the same --scope glob would; the result directory is protected by a
// show entry instead of by guessing those matches.
const MAX_GLOBSTARS = 4;
export function parseHide(raw: string): string {
  let entries: string;
  try { entries = parseScope(raw); } catch (error) { throw new Error((error as Error).message.replace("--scope", "--hide")); }
  for (const entry of entries.split(",")) {
    const segments = entry.split("/");
    if (segments.some((segment) => segment.includes("**") && segment !== "**")) throw new Error(`--hide entry ${JSON.stringify(entry)} is invalid: ** must be a whole path segment`);
    if (segments.filter((segment) => segment === "**").length > MAX_GLOBSTARS) throw new Error(`--hide entry ${JSON.stringify(entry)} has more than ${MAX_GLOBSTARS} ** segments`);
    if (segments[0].startsWith(".ahelpa")) throw new Error(`--hide entry ${JSON.stringify(entry)} is invalid: .ahelpa holds the result directories`);
  }
  return entries;
}

function hostHide(hide: string | undefined): string[] {
  if (!hide) return [];
  return hide.split(",").flatMap((entry) => {
    const segments = entry.split("/");
    // A trailing ** has nothing after it to collapse onto.
    const droppable = segments.flatMap((segment, index) => segment === "**" && index < segments.length - 1 ? [index] : []);
    const forms = new Set<string>();
    for (let mask = 0; mask < 1 << droppable.length; mask++) {
      forms.add(segments.filter((_, index) => !droppable.some((at, bit) => at === index && mask & (1 << bit))).join("/"));
    }
    return [...forms].flatMap((glob) => /[*?[]/.test(glob) ? [glob] : [glob, `${glob}/**`]);
  });
}

// JSON is YAML, so `mirage workspace create` reads this file as is.
export function mirageWorkspaceConfig(paths: MirageShellPaths): object {
  const taskDir = dirname(paths.taskFile);
  // Common secret files (`**/` matches at least one directory, so the top level
  // is listed too) and the host's --hide, relative to the project.
  const projectHides = [...SECRET_GLOBS.flatMap((glob) => [glob, `**/${glob}`]), ...hostHide(paths.hide)];
  return {
    mounts: {
      "/tmp": { vfs: "ram", mode: "write" },
      // ponytail: other helpers' task files and pipes under the tmp dir stay readable (read-only, same user); a per-session task dir would close it.
      [taskDir]: disk(taskDir, "read"),
      [paths.scratchDir]: disk(paths.scratchDir, "write"),
      [paths.project]: disk(paths.project, "read"),
      [paths.deliveryDir]: disk(paths.deliveryDir, "write"),
    },
    profile: "reviewer",
    profiles: {
      reviewer: {
        paths: {
          hide: [
            join(paths.deliveryDir, "claude-settings.json"),
            join(paths.deliveryDir, "turns.log"),
            join(paths.deliveryDir, MIRAGE_CONFIG_FILE),
            join(taskDir, "interventions"),
            // Other sessions' scratch and results; the shows below re-open this session's own.
            join(taskDir, "scratch"),
            join(paths.project, ".ahelpa"),
            ...projectHides.map((glob) => join(paths.project, glob)),
            // A show re-opens everything a shallower hide covers, so each pattern
            // is anchored again at the result directory, where it ties the show
            // and the hide wins.
            // ponytail: a project-specific pattern (docs/*.txt) also hides its namesake inside the results.
            ...projectHides.filter((glob) => /[*?[]/.test(glob)).flatMap((glob) => [join(paths.deliveryDir, glob), join(paths.deliveryDir, "**", glob)]),
          ],
          // A show deeper than every hide over it wins (Mirage's anchor-depth
          // rule): the literal hidden names above are deeper still and stay hidden.
          show: [paths.deliveryDir, paths.scratchDir],
        },
        // Every name here must be a command or subcommand Mirage has: an unknown
        // one fails the whole workspace (Mirage 0.1.0 has no `git push` at all).
        // The network: curl, wget, gh and git's transport are all Mirage 0.1.0 has
        // without a configured token (its Notion CLI needs one).
        commands: { "*": "allow", gh: "deny", curl: "deny", wget: "deny", git: { commit: "deny", clone: "deny", fetch: "deny", "ls-remote": "deny" } },
      },
    },
    clis: { git: { cli: "git", machine: "in_process" } },
  };
}

// Resolved per call against the current PATH (Bun caches the startup PATH for bare names).
function mirageCommand(): string {
  const path = Bun.which("mirage", { PATH: process.env.PATH ?? "" });
  if (!path) throw new Error("mirage is not on PATH (uv tool install mirage-ai)");
  return path;
}

export function mirageBashPath(): string {
  const path = Bun.which("mirage-bash");
  if (!path) throw new Error("--shell mirage needs mirage-bash on PATH (uv tool install mirage-ai)");
  return path;
}

// Writes the config beside the summary (hidden from the helper) and creates the workspace.
export function createMirageWorkspace(sessionId: string, paths: MirageShellPaths): string {
  const id = mirageWorkspaceId(sessionId);
  const file = join(paths.deliveryDir, MIRAGE_CONFIG_FILE);
  writeFileSync(file, JSON.stringify(mirageWorkspaceConfig(paths), null, 2) + "\n", { flag: "wx", mode: 0o600 });
  const result = Bun.spawnSync([mirageCommand(), "workspace", "create", file, "--id", id], { stdout: "ignore", stderr: "pipe", timeout: 30_000 });
  if (result.exitCode !== 0) {
    // A timeout may come after the daemon created it; no row will be left to clean it up.
    deleteMirageWorkspace(sessionId);
    throw new Error(`mirage workspace create failed: ${result.stderr.toString().trim() || (result.exitCode === null ? "timed out" : `exit ${result.exitCode}`)}`);
  }
  return id;
}

// Never throws: a workspace that will not go away must not fail ahelpa's own
// cleanup. A failure other than "already gone" is one line in daemon.log.
// ponytail: uses this process's MIRAGE_DAEMON_URL/PORT; a daemon started without them misses a non-default mirage daemon, and the line says so.
export function deleteMirageWorkspace(sessionId: string): void {
  const id = mirageWorkspaceId(sessionId);
  let problem: string | null;
  try {
    // A port held by something other than a mirage daemon can hang the client.
    const result = Bun.spawnSync([mirageCommand(), "workspace", "delete", id], { stdout: "ignore", stderr: "pipe", timeout: 15_000 });
    const stderr = result.stderr.toString().trim();
    problem = result.exitCode === 0 || /\berror 404\b/.test(stderr) ? null
      : stderr || (result.exitCode === null ? "timed out" : `exit ${result.exitCode}`);
  } catch (error) {
    problem = (error as Error).message;
  }
  if (!problem) return;
  try {
    appendFileSync(defaultRuntimeLayout.daemonLogPath(), `[${new Date().toISOString()}] ${sessionId}: mirage workspace ${id} not deleted: ${problem}\n`);
  } catch {}
}

// The session ended (killed, terminal gone, or its row cleaned).
export function releaseMirageWorkspace(session: Pick<SessionRecord, "id" | "shell">): void {
  if (session.shell === "mirage") deleteMirageWorkspace(session.id);
}

// Environment for the Claude process. The daemon's home and address go along
// when the host set them, since mirage-bash runs per command inside Claude.
export function mirageShellEnv(workspace: string, shell: string, env: Record<string, string | undefined> = process.env): string {
  const pairs: Array<[string, string]> = [["CLAUDE_CODE_SHELL", shell], ["MIRAGE_WORKSPACE", workspace]];
  // MIRAGE_HOME holds the daemon's login: without it, a daemon started under another home answers 401.
  for (const name of ["MIRAGE_HOME", "MIRAGE_DAEMON_URL", "MIRAGE_DAEMON_PORT"]) {
    const value = env[name];
    if (value) pairs.push([name, value]);
  }
  return pairs.map(([name, value]) => `${name}=${shellEscape(value)}`).join(" ");
}
