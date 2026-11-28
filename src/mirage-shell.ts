// `launch --shell mirage`: a Claude reviewer whose Bash tool runs in a Mirage
// workspace (https://github.com/strukto-ai/mirage) instead of the host shell.
// The project is mounted read-only at its own path; only the result directory
// and scratch are writable; the session's Claude settings (which hold hooks
// that run on the host) are hidden; gh and git commit are refused by policy and
// every command lands in `mirage workspace logs`. The driver also limits Claude
// to the Bash tool and no MCP servers, since the file tools and MCP servers
// work on the host directly. Evaluation: docs/backends/mirage.md.
import { appendFileSync, existsSync, readdirSync, realpathSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { parseScope } from "./evidence";
import { defaultRuntimeLayout } from "./runtime-layout";
import { shellEscape } from "./shell";
import type { SessionRecord } from "./state";

export const MIRAGE_CONFIG_FILE = "mirage-workspace.json";
// Policy scripts written beside the config for --metadata-only (hidden from the helper).
export const METADATA_ONLY_SCRIPT = "mirage-metadata-only.py";
export const NO_PRIVATE_KEYS_SCRIPT = "mirage-no-private-keys.py";
const SECRET_GLOBS = [".env", ".env.*", "*.pem", "*.key"];

export interface MirageShellPaths {
  project: string;
  deliveryDir: string;
  taskFile: string;
  scratchDir: string;
  // Canonical --hide globs, relative to the project, comma-joined (see parseHide).
  hide?: string;
  // Canonical --metadata-only entries (see parseMetadataOnly).
  metadataOnly?: string;
}

// --metadata-only "<path>[,<path>...]": project-relative paths, or "**/<name>" for every directory of that
// name, whose names, sizes and dates stay visible while their contents cannot be read, hashed or written
// (the D09 policy, run by Mirage's pre_vfs hook). Other wildcards are refused: the policy script compares
// path segments, not globs.
export function parseMetadataOnly(raw: string): string {
  let entries: string;
  try { entries = parseScope(raw); } catch (error) { throw new Error((error as Error).message.replace("--scope", "--metadata-only")); }
  for (const entry of entries.split(",")) {
    const name = entry.startsWith("**/") ? entry.slice(3) : null;
    if (name !== null ? /[*?[\]/]/.test(name) || !name : /[*?[\]]/.test(entry)) {
      throw new Error(`--metadata-only entry ${JSON.stringify(entry)} is invalid: use a path relative to the project, or **/<name> for every directory of that name`);
    }
    if ((name ?? entry.split("/")[0]).startsWith(".ahelpa")) throw new Error(`--metadata-only entry ${JSON.stringify(entry)} is invalid: .ahelpa holds the result directories`);
  }
  return entries;
}

// The policy compares exact strings and Mirage resolves names exactly, while the host typed the entries on a
// volume that may ignore case and Unicode normalization (APFS): "tax" for "Tax", NFC "Résumé" for an NFD folder
// would protect nothing. So each path entry is rewritten to its spellings on disk (and must exist), and each
// **/<name> collects every spelling of that name found in the project, plus its NFC and NFD forms.
const fold = (name: string): string => name.normalize("NFC").toLowerCase();
// ponytail: a bounded walk for **/<name>; past this many directories, unseen spellings are not collected.
const NAME_WALK_LIMIT = 20_000;

export interface MetadataOnlyPaths { prefixes: string[]; names: string[] }

export function resolveMetadataOnly(project: string, entries: string): MetadataOnlyPaths {
  const prefixes: string[] = [];
  const names = new Set<string>();
  const wanted = new Set<string>();
  for (const entry of entries.split(",")) {
    if (entry.startsWith("**/")) {
      const name = entry.slice(3);
      for (const form of [name, name.normalize("NFC"), name.normalize("NFD")]) names.add(form);
      wanted.add(fold(name));
      continue;
    }
    let found = [project];
    for (const segment of entry.split("/")) {
      found = found.flatMap((dir) => {
        let children: string[] = [];
        try { children = readdirSync(dir); } catch {}
        return children.filter((child) => fold(child) === fold(segment)).map((child) => join(dir, child));
      });
    }
    if (found.length === 0) throw new Error(`--metadata-only entry ${JSON.stringify(entry)} does not exist in the project; a misspelled entry would protect nothing`);
    prefixes.push(...found);
  }
  if (wanted.size > 0) {
    const queue = [project];
    for (let seen = 0; queue.length > 0 && seen < NAME_WALK_LIMIT; seen++) {
      const dir = queue.shift()!;
      let children: import("fs").Dirent[] = [];
      try { children = readdirSync(dir, { withFileTypes: true }); } catch {}
      for (const child of children) {
        if (!child.isDirectory() || child.name === ".git" || child.name === "node_modules") continue;
        if (wanted.has(fold(child.name))) names.add(child.name);
        queue.push(join(dir, child.name));
      }
    }
  }
  return { prefixes, names: [...names] };
}

// pre_vfs: inside a metadata-only path only metadata calls (stat, exists) and the listing calls that ls,
// find and du use are let through; read, head, tail, wc, checksum (derived from contents), search and every
// write are refused. The helper's own result directory and scratch are exempt. Values are JSON, which is
// also a Python literal.
export function metadataOnlyScript(project: string, resolved: MetadataOnlyPaths, exempt: string[]): string {
  return `# Generated by ahelpa for --metadata-only. Names, sizes and dates only; no contents.
PROJECT = ${JSON.stringify(project)}
PREFIXES = ${JSON.stringify(resolved.prefixes)}
NAMES = ${JSON.stringify(resolved.names)}
EXEMPT = ${JSON.stringify(exempt)}
LISTING = ("readdir", "read_tree", "before_full_walk")

def pre_vfs(ctx):
    path = ctx["path"]
    if not (path == PROJECT or path.startswith(PROJECT + "/")):
        return None
    if any(path == e or path.startswith(e + "/") for e in EXEMPT):
        return None
    # A repository's objects hold every committed file's contents: git show HEAD:<path> would read a
    # metadata-only file through .git/objects, a path no entry names. So every .git under the project
    # (nested repositories too) gets the same rule, and git that reads objects fails here.
    segments = path[len(PROJECT):].split("/")
    sensitive = ".git" in segments
    if not sensitive:
        sensitive = any(path == p or path.startswith(p + "/") for p in PREFIXES)
    if not sensitive:
        sensitive = any(s in NAMES for s in segments)
    if not sensitive:
        return None
    call = ctx["call"]
    if call["effect"] == "metadata" or call["name"] in LISTING:
        return None
    return {"kind": "deny", "reason": "metadata only (ahelpa --metadata-only): names, sizes and dates, not contents"}
`;
}

// post_vfs: content that holds a private key is not handed over, wherever it was read.
export const NO_PRIVATE_KEYS = `# Generated by ahelpa for --metadata-only.
def post_vfs(ctx):
    r = ctx.get("result")
    if isinstance(r, str) and "PRIVATE KEY" in r:
        return {"kind": "deny", "reason": "holds a private key"}
    if isinstance(r, dict):
        for v in r.values():
            if isinstance(v, str) and "PRIVATE KEY" in v:
                return {"kind": "deny", "reason": "holds a private key"}
    return None
`;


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
            join(paths.deliveryDir, METADATA_ONLY_SCRIPT),
            join(paths.deliveryDir, NO_PRIVATE_KEYS_SCRIPT),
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
        // Policy scripts run in Mirage's default Monty runtime; createMirageWorkspace checks the daemon has it.
        ...(paths.metadataOnly ? { policy: {
          pre_vfs: [{ script: join(paths.deliveryDir, METADATA_ONLY_SCRIPT) }],
          post_vfs: [{ script: join(paths.deliveryDir, NO_PRIVATE_KEYS_SCRIPT) }],
        } } : {}),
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
  const path = Bun.which("mirage-bash", { PATH: process.env.PATH ?? "" });
  if (!path) throw new Error("--shell mirage needs mirage-bash on PATH (uv tool install mirage-ai)");
  return path;
}

// Writes the config beside the summary (hidden from the helper) and creates the workspace.
export function createMirageWorkspace(sessionId: string, paths: MirageShellPaths): string {
  const id = mirageWorkspaceId(sessionId);
  const file = join(paths.deliveryDir, MIRAGE_CONFIG_FILE);
  const config = mirageWorkspaceConfig(paths);
  if (paths.metadataOnly) {
    const resolved = resolveMetadataOnly(paths.project, paths.metadataOnly);
    writeFileSync(join(paths.deliveryDir, METADATA_ONLY_SCRIPT), metadataOnlyScript(paths.project, resolved, [paths.deliveryDir, paths.scratchDir]), { flag: "wx", mode: 0o600 });
    writeFileSync(join(paths.deliveryDir, NO_PRIVATE_KEYS_SCRIPT), NO_PRIVATE_KEYS, { flag: "wx", mode: 0o600 });
  }
  writeFileSync(file, JSON.stringify(config, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  const result = Bun.spawnSync([mirageCommand(), "workspace", "create", file, "--id", id], { stdout: "ignore", stderr: "pipe", timeout: 30_000 });
  if (result.exitCode !== 0) {
    // A timeout may come after the daemon created it; no row will be left to clean it up.
    deleteMirageWorkspace(sessionId);
    throw new Error(`mirage workspace create failed: ${result.stderr.toString().trim() || (result.exitCode === null ? "timed out" : `exit ${result.exitCode}`)}`);
  }
  if (paths.metadataOnly) assertPolicyRuntime(sessionId, paths.project);
  return id;
}

// A daemon started before the monty extra was installed refuses every file call, the project's
// ordinary files included ("policy names runtime 'monty'"). Fail the launch with what to do instead.
function assertPolicyRuntime(sessionId: string, project: string): void {
  const run = (line: string) => Bun.spawnSync([mirageBashPath(), "-c", line], {
    env: { ...process.env, MIRAGE_WORKSPACE: mirageWorkspaceId(sessionId) }, stdin: "ignore", stdout: "ignore", stderr: "pipe", timeout: 30_000,
  });
  const probe = run(`ls -d ${shellEscape(project)}`);
  // Not the exit code alone: Mirage 0.1.0's \`ls -d\` of a mount root exits 0 even when the policy refused it.
  const stderr = probe.stderr.toString().trim();
  const noRuntime = /policy names runtime/.test(stderr);
  let problem: string | null = null;
  if (noRuntime) {
    problem = "--metadata-only needs a Mirage daemon with the monty runtime: install mirage-ai[monty] (uv tool install 'mirage-ai[monty]'), then restart the daemon (mirage daemon restart) so it loads it";
  } else if (probe.exitCode !== 0) {
    problem = `--metadata-only: the workspace could not read the project: ${stderr || `exit ${probe.exitCode}`}`;
  } else if (existsSync(join(project, ".git", "HEAD"))) {
    // The policy must actually be attached: .git is always metadata-only under this flag.
    const head = run(`cat ${shellEscape(join(project, ".git", "HEAD"))}`);
    if (head.exitCode === 0 || !/metadata only/.test(head.stderr.toString())) problem = "--metadata-only: the workspace policy did not refuse a read it must refuse; not starting the helper";
  }
  if (!problem) return;
  deleteMirageWorkspace(sessionId);
  throw new Error(problem);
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
