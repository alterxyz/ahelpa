// The single source of truth for every CLI command: name, usage text, flag
// schema, and handler live in one contract record. cli.ts is only a process
// shell around runCli, so the whole command surface is testable without
// spawning a process.

import type { StateDB } from "./state";
import { parseCliArgs } from "./cli-args";
import { launch, resume } from "./commands/launch";
import { installSkill } from "./commands/install-skill";
import { doctor } from "./commands/doctor";
import { wait, DEFAULT_WAIT_TIMEOUT_MS } from "./commands/wait";
import { send, capture, sendTask, switchModel, interrupt, kill, logs, check, status, clean } from "./commands/session-ops";
import { isDaemonRunning, refreshSessionStatuses, startDaemon, stopDaemon, daemonBuildWarning, runningDaemonBuild } from "./daemon";
import { HELPER_NAMES, renderNameDirectory } from "./drivers/registry";
import { SessionAccessError } from "./session-access";
import { VERSION } from "./version";
import { readTaskFile } from "./task-input";
import { parseHelperRole } from "./launch-profiles";
import { mail, inbox, readMailFile } from "./commands/peer-mail";
import { resolveParentId } from "./caller-identity";
import { collectDiskUsage, formatDiskUsage, parseDiskExclusions } from "./disk-usage";
export { resolveParentId } from "./caller-identity";

export class UsageError extends Error {}

function readLaunchTask(task?: string, file?: string): string {
  if (task !== undefined && file !== undefined) {
    throw new UsageError("Use exactly one of --task or --file");
  }
  if (task === undefined && file === undefined) {
    throw new UsageError("--task or --file is required");
  }
  const content = file === undefined ? task! : readTaskFile(file);
  if (!content.trim()) throw new UsageError("Task must not be empty");
  return content;
}

export interface FlagSpec {
  kind: "string" | "number" | "boolean";
  required?: boolean;
}

export interface ResolvedFlags {
  strings: Record<string, string | undefined>;
  numbers: Record<string, number | undefined>;
  booleans: Record<string, boolean>;
}

export interface CommandContext {
  db: StateDB;
  positionals: string[];
  flags: ResolvedFlags;
  print(text: string): void;
  // Optional because hand-built contexts in tests omit it; warnings fall back to console.error.
  printError?(text: string): void;
}

export interface CommandContract {
  name: string;
  usage: string;
  description: string;
  // Read-only commands can run before the process shell opens the state DB.
  stateless?: boolean;
  minPositionals?: number;
  // Fixed-arity commands default to minPositionals (or zero). Variadic
  // commands explicitly opt in with Infinity; optional arguments set a bound.
  maxPositionals?: number;
  flags?: Record<string, FlagSpec>;
  run(ctx: CommandContext): Promise<void | number>;
}

export function resolveWaitTimeoutMs(timeoutSeconds?: number): number {
  if (timeoutSeconds === undefined) return DEFAULT_WAIT_TIMEOUT_MS;
  if (timeoutSeconds < 0) throw new UsageError("--timeout must be >= 0 seconds");
  const timeoutMs = timeoutSeconds * 1000;
  if (!Number.isFinite(timeoutMs)) throw new UsageError("--timeout must be a finite duration");
  return timeoutMs;
}

// A job is resolved to its sessions that are still working when wait starts,
// so finished hands do not end the wait and later hands are not waited on.
export function resolveWaitTargets(db: StateDB, ids: string[], job?: string): string[] {
  if (job === undefined) {
    if (ids.length === 0) throw new UsageError("Usage: ahelpa wait (<id...> | --job <id>) [--all] [--timeout <seconds>]");
    return ids;
  }
  if (ids.length > 0) throw new UsageError("wait takes session ids or --job, not both");
  const active = db.listJobSessions(job).filter((session) => session.status === "running");
  if (active.length === 0) throw new Error(`Job ${job} has no running sessions`);
  return active.map((session) => session.id);
}

export function renderModelsText(agent?: string): string {
  return ["Available models", "", renderNameDirectory(agent)].join("\n");
}

export const COMMAND_CONTRACTS: CommandContract[] = [
  {
    name: "du",
    usage: "du [--json] [--exclude <category,...>] [--scan <dir>]",
    description: "Measure local disk usage from filesystem metadata without content hashes",
    stateless: true,
    flags: { json: { kind: "boolean" }, exclude: { kind: "string" }, scan: { kind: "string" } },
    async run(ctx) {
      try { parseDiskExclusions(ctx.flags.strings.exclude); }
      catch (error) { throw new UsageError((error as Error).message); }
      const report = collectDiskUsage({ exclude: ctx.flags.strings.exclude, scan: ctx.flags.strings.scan });
      ctx.print(ctx.flags.booleans.json ? JSON.stringify(report, null, 2) : formatDiskUsage(report));
    },
  },
  {
    name: "doctor",
    usage: "doctor [agent] [--project <path>]",
    description: "Check local readiness without a model call or runtime writes",
    stateless: true,
    maxPositionals: 1,
    flags: { project: { kind: "string" } },
    async run(ctx) {
      ctx.print(JSON.stringify(doctor(ctx.positionals[0], ctx.flags.strings.project), null, 2));
    },
  },
  {
    name: "mail",
    usage: 'mail (<to-id> | --peers) (--file <path> | --text "...")',
    description: "Send bounded file mail to job peers",
    maxPositionals: 1,
    flags: { peers: { kind: "boolean" }, file: { kind: "string" }, text: { kind: "string" } },
    async run(ctx) {
      const to = ctx.positionals[0];
      if (Boolean(to) === ctx.flags.booleans.peers) throw new UsageError("Use exactly one of <to-id> or --peers");
      const { file, text } = ctx.flags.strings;
      if ((file !== undefined) === (text !== undefined)) throw new UsageError("Use exactly one of --file or --text");
      const content = file === undefined ? text! : readMailFile(file);
      if (!content.trim()) throw new UsageError("Peer message must not be empty");
      if (!isDaemonRunning()) {
        await refreshSessionStatuses(ctx.db);
      }
      ctx.print(JSON.stringify(mail(ctx.db, to, ctx.flags.booleans.peers, content), null, 2));
    },
  },
  {
    name: "inbox",
    usage: "inbox [--read <seq>]",
    description: "List peer mail or read and mark a message",
    flags: { read: { kind: "number" } },
    async run(ctx) {
      const result = inbox(ctx.db, ctx.flags.numbers.read);
      ctx.print(typeof result === "string" ? result : JSON.stringify(result, null, 2));
    },
  },
  {
    name: "launch",
    usage: "launch <name> (--task \"...\" | --file <path>) [--role worker|advisor|reviewer] [--label \"...\"] [--project <path>] [--parent <id>] [--job <id>] [--safe] [--model <model>] [--effort <level>] [--check \"<cmd>\"] [--scope \"<glob>[,<glob>...]\"] [--after <id>] [--unblind] [--worktree] [--shell mirage [--hide \"<glob>[,<glob>...]\"] [--metadata-only \"<path>|**/<name>[,...]\"]]",
    description: "Launch a helper agent",
    minPositionals: 1,
    flags: {
      task: { kind: "string" },
      file: { kind: "string" },
      project: { kind: "string" },
      parent: { kind: "string" },
      label: { kind: "string" },
      safe: { kind: "boolean" },
      role: { kind: "string" },
      model: { kind: "string" },
      effort: { kind: "string" },
      check: { kind: "string" },
      scope: { kind: "string" },
      after: { kind: "string" },
      unblind: { kind: "boolean" },
      worktree: { kind: "boolean" },
      job: { kind: "string" },
      shell: { kind: "string" },
      hide: { kind: "string" },
      "metadata-only": { kind: "string" },
    },
    async run(ctx) {
      // Read before launching: the new hand reads the previous one's result as
      // soon as its task is submitted, and the previous hand can settle while
      // launch is still confirming the turn.
      const after = ctx.flags.strings.after;
      const afterWasRunning = after !== undefined && ctx.db.getSession(after)?.status === "running";
      const result = await launch({
        db: ctx.db,
        agentType: ctx.positionals[0],
        task: readLaunchTask(ctx.flags.strings.task, ctx.flags.strings.file),
        projectPath: ctx.flags.strings.project || process.cwd(),
        parentId: ctx.flags.strings.parent || resolveParentId(),
        label: ctx.flags.strings.label,
        safe: ctx.flags.booleans.safe,
        role: parseHelperRole(ctx.flags.strings.role),
        model: ctx.flags.strings.model,
        effort: ctx.flags.strings.effort,
        check: ctx.flags.strings.check,
        scope: ctx.flags.strings.scope,
        after: ctx.flags.strings.after,
        unblind: ctx.flags.booleans.unblind,
        worktree: ctx.flags.booleans.worktree,
        job: ctx.flags.strings.job,
        shell: ctx.flags.strings.shell,
        hide: ctx.flags.strings.hide,
        metadataOnly: ctx.flags.strings["metadata-only"],
        taskFromFile: Boolean(ctx.flags.strings.file),
      });
      ctx.print(JSON.stringify(result, null, 2));
      // Warnings go after the JSON so stdout stays a single JSON document.
      const warn = ctx.printError ?? ((text: string) => console.error(text));
      const buildWarning = daemonBuildWarning();
      if (buildWarning !== undefined) warn(buildWarning);
      if (afterWasRunning) {
        warn(`warning: --after ${after} was still running when ${result.sessionId} was launched, so ${result.sessionId} may have started before ${after} wrote its result. Wait for ${after} before relying on ${result.sessionId}, or kill ${result.sessionId} and relaunch once ${after} has settled.`);
      }
    },
  },
  {
    name: "wait",
    usage: "wait (<id...> | --job <id>) [--all] [--timeout <seconds>]",
    description: "Wait for helper(s) to finish",
    maxPositionals: Infinity,
    flags: { all: { kind: "boolean" }, timeout: { kind: "number" }, job: { kind: "string" } },
    async run(ctx) {
      const result = await wait(
        ctx.db,
        resolveWaitTargets(ctx.db, ctx.positionals, ctx.flags.strings.job),
        ctx.flags.booleans.all,
        resolveWaitTimeoutMs(ctx.flags.numbers.timeout),
      );
      ctx.print(JSON.stringify(result, null, 2));
      return (Array.isArray(result) ? result : [result]).some(entry => entry.status === "needs_attention"
        && (entry.reason === "model_capacity" || entry.reason === "usage_limit")) ? 1 : 0;
    },
  },
  {
    name: "check",
    usage: "check [--parent <id>] [--job <id>]",
    description: "Check session status (non-blocking)",
    flags: { parent: { kind: "string" }, job: { kind: "string" } },
    async run(ctx) {
      if (!isDaemonRunning()) {
        await refreshSessionStatuses(ctx.db);
      }
      ctx.print(JSON.stringify(check(ctx.db, ctx.flags.strings.parent, ctx.flags.strings.job, resolveParentId()), null, 2));
    },
  },
  {
    name: "models",
    usage: "models [agent]",
    description: "List model options and role defaults",
    maxPositionals: 1,
    async run(ctx) {
      ctx.print(renderModelsText(ctx.positionals[0]));
    },
  },
  {
    name: "send",
    usage: "send <id> \"msg\" --token <token>",
    description: "Send message to helper",
    minPositionals: 2,
    flags: { token: { kind: "string", required: true } },
    async run(ctx) {
      await send(ctx.db, ctx.positionals[0], ctx.flags.strings.token!, ctx.positionals[1]);
      ctx.print("sent");
    },
  },
  {
    name: "capture",
    usage: "capture <id> --token <token> [--lines <n>]",
    description: "Read helper's terminal output",
    minPositionals: 1,
    flags: { token: { kind: "string", required: true }, lines: { kind: "number" } },
    async run(ctx) {
      const lines = ctx.flags.numbers.lines ?? 50;
      if (!Number.isSafeInteger(lines) || lines <= 0) throw new UsageError("--lines must be a positive integer");
      ctx.print(await capture(ctx.db, ctx.positionals[0], ctx.flags.strings.token!, lines));
    },
  },
  {
    name: "task",
    usage: "task <id> --file <path> --token <token>",
    description: "Send task file to helper",
    minPositionals: 1,
    flags: { file: { kind: "string", required: true }, token: { kind: "string", required: true } },
    async run(ctx) {
      await sendTask(ctx.db, ctx.positionals[0], ctx.flags.strings.token!, ctx.flags.strings.file!);
      ctx.print("task sent");
    },
  },
  {
    name: "model",
    usage: "model <id> --to <model> --token <token> [--effort <level>] [--persist]",
    description: "Switch a running helper's model",
    minPositionals: 1,
    flags: {
      to: { kind: "string", required: true },
      token: { kind: "string", required: true },
      effort: { kind: "string" },
      persist: { kind: "boolean" },
    },
    async run(ctx) {
      const result = await switchModel(ctx.db, ctx.positionals[0], ctx.flags.strings.token!, {
        model: ctx.flags.strings.to!,
        effort: ctx.flags.strings.effort,
        persist: ctx.flags.booleans.persist,
      });
      ctx.print(result);
    },
  },
  {
    name: "interrupt",
    usage: "interrupt <id> --token <token>",
    description: "Stop the helper's current turn and keep the session",
    minPositionals: 1,
    flags: { token: { kind: "string", required: true } },
    async run(ctx) {
      ctx.print(await interrupt(ctx.db, ctx.positionals[0], ctx.flags.strings.token!));
    },
  },
  {
    name: "kill",
    usage: "kill <id> --token <token> [--tree]",
    description: "Terminate helper, optionally including descendants",
    minPositionals: 1,
    flags: { token: { kind: "string", required: true }, tree: { kind: "boolean" } },
    async run(ctx) {
      const result = await kill(ctx.db, ctx.positionals[0], ctx.flags.strings.token!, { tree: ctx.flags.booleans.tree });
      ctx.print(result ? JSON.stringify(result, null, 2) : "killed");
    },
  },
  {
    name: "logs",
    usage: "logs <id> --token <token>",
    description: "View full session log",
    minPositionals: 1,
    flags: { token: { kind: "string", required: true } },
    async run(ctx) {
      ctx.print(await logs(ctx.db, ctx.positionals[0], ctx.flags.strings.token!));
    },
  },
  {
    name: "status",
    usage: "status",
    description: "List all sessions",
    async run(ctx) {
      const warn = ctx.printError ?? ((text: string) => console.error(text));
      const daemonRunning = isDaemonRunning();
      if (!daemonRunning) {
        await refreshSessionStatuses(ctx.db);
      }
      ctx.print(status(ctx.db, daemonRunning, resolveParentId()));
      const buildWarning = daemonBuildWarning();
      if (buildWarning !== undefined) warn(buildWarning);
    },
  },
  {
    name: "resume",
    usage: "resume <id> --token <token> [--safe]",
    description: "Resume a completed helper (preserving its safe posture)",
    minPositionals: 1,
    flags: { token: { kind: "string", required: true }, safe: { kind: "boolean" } },
    async run(ctx) {
      const result = await resume({
        db: ctx.db,
        sessionId: ctx.positionals[0],
        ownerToken: ctx.flags.strings.token!,
        safe: ctx.flags.booleans.safe,
      });
      ctx.print(JSON.stringify(result, null, 2));
    },
  },
  {
    name: "clean",
    usage: "clean",
    description: "Remove settled session records and leftovers",
    async run(ctx) {
      const result = await clean(ctx.db);
      ctx.print(`removed ${result.removed} settled session record(s), swept ${result.orphanFiles} orphan file(s)`);
    },
  },
  {
    name: "install-skill",
    usage: "install-skill [--source <repo-or-path>]",
    description: "Install the ahelpa skill globally for supported agents",
    flags: { source: { kind: "string" } },
    async run(ctx) {
      const result = await installSkill({ source: ctx.flags.strings.source });
      ctx.print(
        [
          `installed ${result.mode} skill globally for ${result.agents.join(", ")}`,
          `source: ${result.source}`,
        ].join("\n"),
      );
    },
  },
  {
    name: "version",
    usage: "version",
    description: "Show runtime version",
    async run(ctx) {
      ctx.print(`ahelpa ${VERSION}`);
    },
  },
  {
    name: "daemon",
    usage: "daemon start|stop",
    description: "Manage daemon",
    minPositionals: 1,
    async run(ctx) {
      const sub = ctx.positionals[0];
      if (sub === "start") {
        // A running daemon is left alone, so say so: "started" here once hid a stale build.
        if (isDaemonRunning()) {
          ctx.print(`daemon already running (build ${runningDaemonBuild() ?? "unknown"})`);
          const buildWarning = daemonBuildWarning();
          if (buildWarning !== undefined) (ctx.printError ?? ((text: string) => console.error(text)))(buildWarning);
        } else {
          startDaemon();
          ctx.print("daemon started");
        }
      } else if (sub === "stop") {
        stopDaemon();
        ctx.print("daemon stopped");
      } else {
        throw new UsageError("Usage: ahelpa daemon start|stop");
      }
    },
  },
];

export function renderHelpText(): string {
  const usageWidth = Math.max(...COMMAND_CONTRACTS.map((command) => command.usage.length));
  const commands = COMMAND_CONTRACTS
    .map((command) => `  ${command.usage.padEnd(usageWidth)}   ${command.description}`)
    .join("\n");

  return `ahelpa - Agent Help Agent

Commands:
${commands}

Helper names:
${HELPER_NAMES.map(entry => `  ${entry.name}: ${entry.purpose}`).join("\n")}`;
}

function resolveFlags(contract: CommandContract, raw: Record<string, string>): ResolvedFlags {
  const specs = contract.flags ?? {};
  for (const name of Object.keys(raw)) {
    if (!Object.hasOwn(specs, name)) throw new UsageError(`Unknown flag --${name}. Usage: ahelpa ${contract.usage}`);
  }
  const resolved: ResolvedFlags = { strings: {}, numbers: {}, booleans: {} };
  for (const [name, spec] of Object.entries(specs)) {
    const value = raw[name];
    if (value === undefined) {
      if (spec.required) throw new UsageError(`--${name} is required`);
      if (spec.kind === "boolean") resolved.booleans[name] = false;
      continue;
    }
    // Explicit empty values and options with a missing value must not silently
    // restore defaults (cwd, wait timeout, permission posture, task source).
    if (value === "") throw new UsageError(`--${name} requires a value`);
    switch (spec.kind) {
      case "string":
        resolved.strings[name] = value;
        break;
      case "number": {
        const parsed = Number(value);
        if (!value.trim() || !Number.isFinite(parsed)) throw new UsageError(`--${name} must be a number`);
        resolved.numbers[name] = parsed;
        break;
      }
      case "boolean":
        if (value !== "true" && value !== "false") {
          throw new UsageError(`--${name} must be true or false`);
        }
        resolved.booleans[name] = value === "true";
        break;
    }
  }
  return resolved;
}

export interface CliIO {
  print(text: string): void;
  printError(text: string): void;
}

export async function runCli(db: StateDB | undefined, argv: string[], io: CliIO): Promise<number> {
  const [name, ...rest] = argv;

  if (!name || name === "help") {
    if (rest.length > 0) {
      io.printError("Usage: ahelpa help");
      return 1;
    }
    io.print(renderHelpText());
    return 0;
  }

  const contract = COMMAND_CONTRACTS.find((candidate) => candidate.name === name);
  if (!contract) {
    io.printError(`Unknown command: ${name}`);
    return 1;
  }

  try {
    const booleanFlags = new Set(Object.entries(contract.flags ?? {})
      .filter(([, spec]) => spec.kind === "boolean")
      .map(([flag]) => flag));
    const { flags: rawFlags, positionals } = parseCliArgs(rest, booleanFlags);
    const minPositionals = contract.minPositionals ?? 0;
    const maxPositionals = contract.maxPositionals ?? minPositionals;
    if (positionals.length < minPositionals || positionals.length > maxPositionals) {
      throw new UsageError(`Usage: ahelpa ${contract.usage}`);
    }
    const flags = resolveFlags(contract, rawFlags);
    if (!db && !contract.stateless) throw new Error("This command requires the state database");
    // Stateless handlers never access db; retaining the context type keeps
    // stateful handlers' existing DB contract unchanged.
    return await contract.run({ db: db!, positionals, flags, print: io.print, printError: io.printError }) ?? 0;
  } catch (error) {
    if (error instanceof UsageError) {
      io.printError(error.message);
    } else if (error instanceof SessionAccessError) {
      io.printError(`Error [${error.code}]: ${error.message}`);
    } else {
      io.printError(`Error: ${(error as Error).message}`);
    }
    return 1;
  }
}
