// `launch --shell mirage`: a Claude reviewer whose Bash tool runs in a Mirage
// workspace (https://github.com/strukto-ai/mirage) instead of the host shell.
// The project is mounted read-only at its own path; only the result directory
// and scratch are writable; the session's Claude settings (which hold hooks
// that run on the host) are hidden; gh and git commit are refused by policy and
// every command lands in `mirage workspace logs`. The driver also limits Claude
// to the Bash tool and no MCP servers, since the file tools and MCP servers
// work on the host directly. Evaluation: docs/backends/mirage.md.
import { appendFileSync, existsSync, realpathSync, writeFileSync } from "fs";
import { dirname, join, relative, sep } from "path";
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

// Same rules as --scope: project-relative globs, no absolute paths or `..`.
export function parseHide(raw: string): string {
  try { return parseScope(raw); } catch (error) { throw new Error((error as Error).message.replace("--scope", "--hide")); }
}

export const mirageWorkspaceId = (sessionId: string): string => `ahelpa-${sessionId}`;

// A disk mount at the path the helper uses, backed by the resolved directory
// (macOS /tmp is a symlink to /private/tmp).
function disk(path: string, mode: "read" | "write") {
  return { vfs: "disk", mode, config: { root: existsSync(path) ? realpathSync(path) : path } };
}

// --hide entries as Mirage globs relative to the project. A plain directory
// entry also hides what is under it. Mirage's `**/` needs at least one
// directory, so each entry also gets its zero-directory form (`**/a` -> `a`,
// `a/**/b` -> `a/b`), matching what Bun.Glob does for --scope.
function hostHide(paths: MirageShellPaths): string[] {
  if (!paths.hide) return [];
  const globs = paths.hide.split(",").flatMap((entry) => {
    const forms = new Set([entry]);
    for (let form = entry; form.includes("**/");) forms.add(form = form.replace(/^\*\*\/|\/\*\*\//, (m) => m === "**/" ? "" : "/"));
    return [...forms].flatMap((glob) => /[*?[]/.test(glob) ? [glob] : [glob, `${glob}/**`]);
  });
  // Hiding the result directory or a parent of it hides the helper's own writable mount.
  const delivery = relative(paths.project, paths.deliveryDir);
  if (delivery && !delivery.startsWith("..")) {
    const parts = delivery.split(sep);
    const ancestors = parts.map((_, index) => parts.slice(0, index + 1).join("/"));
    for (const glob of globs) {
      const matcher = new Bun.Glob(glob);
      const hit = ancestors.find((ancestor) => matcher.match(ancestor));
      if (hit) throw new Error(`--hide entry ${JSON.stringify(glob)} would hide ${hit}, which holds the helper's result directory`);
    }
  }
  return globs;
}

// JSON is YAML, so `mirage workspace create` reads this file as is.
export function mirageWorkspaceConfig(paths: MirageShellPaths): object {
  const taskDir = dirname(paths.taskFile);
  return {
    mounts: {
      "/tmp": { vfs: "ram", mode: "write" },
      // ponytail: other helpers' task files under the tmp dir stay readable (read-only, same user); a per-session task dir would close it.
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
            // ponytail: other helpers' scratch stays visible read-only; hiding the scratch root would hide this helper's own mount too.
            join(taskDir, "interventions"),
            // Common secret files; `**/` matches at least one directory, so the top level is listed too.
            ...SECRET_GLOBS.flatMap((glob) => [join(paths.project, glob), join(paths.project, "**", glob)]),
            // Host-given (--hide).
            ...hostHide(paths).map((glob) => join(paths.project, glob)),
          ],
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

// Environment for the Claude process. The daemon address goes along when the
// host set one, since mirage-bash runs per command inside Claude.
export function mirageShellEnv(workspace: string, shell: string, env: Record<string, string | undefined> = process.env): string {
  const pairs: Array<[string, string]> = [["CLAUDE_CODE_SHELL", shell], ["MIRAGE_WORKSPACE", workspace]];
  for (const name of ["MIRAGE_DAEMON_URL", "MIRAGE_DAEMON_PORT"]) {
    const value = env[name];
    if (value) pairs.push([name, value]);
  }
  return pairs.map(([name, value]) => `${name}=${shellEscape(value)}`).join(" ");
}
