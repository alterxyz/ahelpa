import { existsSync, realpathSync } from "fs";
import { join } from "path";
import { shellEscape } from "../shell";
import { addReadiness, configObject, executableReadiness, findReadinessExecutable, isVersion, readLocalConfig, readinessRuntime } from "./readiness";
import { scanSentinels } from "./sentinels";
import type { AgentDriver, DetectedOutcome, DriverRuntime, LaunchOptions, ReadinessRuntime, ResumeOptions } from "./types";

export const GROK_TESTED_VERSION = "1.0.116";
const EFFORTS = ["low", "medium", "high", "xhigh"] as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// The models a grok.com sign-in listed on 2026-12-18 (grok 1.0.112), with the
// label the footer shows for each and the efforts ~/.grok/models_cache.json gives.
const MODELS = [
  { name: "grok-4.7", label: "Grok 4.7", efforts: EFFORTS, defaultEffort: "high" },
  { name: "grok-4.7-build-fast", label: "Grok 4.7 Fast", efforts: EFFORTS, defaultEffort: "high" },
  { name: "grok-4.6", label: "Grok 4.6", efforts: EFFORTS, defaultEffort: "high" },
  { name: "grok-4.5", label: "Grok 4.5", efforts: ["low", "medium", "high"], defaultEffort: "high" },
] as const;

// Grok Build's own TUI in tmux, in its minimal mode (1.0.112 and 1.0.116,
// 2026-12-18, at 80x24 and 140x50). The default full-screen view pins the
// latest user message at the top and, at 24 rows, leaves two or three lines
// for the reply, so the signal scrolls out of sight; --minimal writes the
// conversation into the terminal's scrollback instead and keeps a live region
// at the bottom: a status line, the composer at column 0, then the footer.
//
//   [AHELPA:DONE]
//   Worked for 33s
//   minimal · /help                       <- a spinner line while a turn runs
//   ❯                                     <- the composer, empty
//   Grok 4.7 (high) · always-approve · 41k / 256k (16%) · ctrl+o transcript
const FOOTER = /^(\S.*?)(?: \(([\w-]+)\))? · always-approve(?: · |\s*$)/;
const COMPOSER = /^❯(?: |$)/;
// "⠹ Responding… 0.4s   15s ⇣40.8k", also "Thinking…", "Waiting for response…" and a tool's own title.
const SPINNER = /^[⠁-⣿]\s+\S/u;
const IDLE_STATUS = /^minimal · /;
// A submitted message at column 0, its wrapped lines indented by two spaces,
// then the blank line grok leaves below every echo. A draft in a composer frame
// is followed by a rule, the footer or the shell instead. A slash command
// ("❯ /exit", "❯ /model grok-4.6") is no task; a message that starts with a path is.
const USER_TURN = /^❯ (?!\/[a-z][\w-]*(?: |$))\S.*(?:\n {2}\S.*)*(?=\n[ \t]*\n|\n?(?![\s\S]))/gm;
// Printed at column 0 before the TUI draws anything, then grok exits: an unknown
// resume ID ("Error: No saved copy of session … was found remotely. …") or a bad config.
const START_ERROR = /^Error: (.+)$/m;
const TUI_DRAWN = /Starting your session…|^╭/m;
// Only a person may answer it; GROK_FOLDER_TRUST=0 keeps it away unless a policy file locks folder trust on.
const TRUST = /Do you trust the contents of this directory\?/;
// /exit prints "Resume this session with:" and, on the next line, "  grok --minimal --resume <uuid>".
const EXIT_ID = /^[ \t]*Resume this session with:[ \t]*\n[ \t]*grok\b[^\n]*\s--resume ([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})[ \t]*$/gim;
const RUNNING: DetectedOutcome = { status: "running", needHelpTags: null };

interface Screen {
  transcript: string;
  composer: string | undefined;
  draft: boolean;
  working: boolean;
  model?: string;
  effort?: string;
}

// The footer is the last line; a footer longer than the pane (unobserved: the
// labels grok listed fit 80 columns) may continue on a line of its own.
function findFooter(lines: string[], last: number): { index: number; match: RegExpMatchArray } | undefined {
  const one = lines[last]?.match(FOOTER);
  if (one) return { index: last, match: one };
  // Only a line cut at the pane's edge continues; a whole footer above the last
  // line means something else came after it: the shell below a frame grok left.
  const above = lines[last - 1] ?? "";
  if (last < 1 || COMPOSER.test(above) || above.length < 79 || /ctrl\+o transcript\s*$/.test(above)) return undefined;
  for (const joined of [lines[last - 1] + lines[last], `${lines[last - 1]} ${lines[last].trimStart()}`]) {
    const match = joined.match(FOOTER);
    if (match) return { index: last - 1, match };
  }
  return undefined;
}

function parse(output: string): Screen {
  const lines = output.split("\n");
  const footer = findFooter(lines, lines.findLastIndex(line => line.trim()));
  const at = footer ? lines.slice(0, footer.index).findLastIndex(line => COMPOSER.test(line)) : -1;
  // The footer must close the screen, with only the composer's wrapped lines
  // above it. Anything else is a menu or question, a sign-in or trust screen,
  // or the shell below the last frame of a grok that exited or died.
  if (!footer || at < 0 || lines.slice(at + 1, footer.index).some(line => !/^ {2}\S/.test(line))) {
    return { transcript: output, composer: undefined, draft: false, working: false };
  }
  // The status line is the nearest line above the composer, when it is one.
  let status = at - 1;
  while (status >= 0 && !lines[status].trim()) status--;
  if (status >= 0 && !SPINNER.test(lines[status]) && !IDLE_STATUS.test(lines[status])) status = -1;
  return {
    transcript: lines.slice(0, status >= 0 ? status : at).join("\n"),
    composer: lines[at], draft: lines[at].trim() !== "❯" || footer.index > at + 1,
    working: status >= 0 && SPINNER.test(lines[status]), model: footer.match[1], effort: footer.match[2],
  };
}

function ready(screen: Screen): boolean {
  return screen.composer !== undefined && !screen.working && !screen.draft;
}

// Unmasked on purpose: the echo names the sentinels, and a narrow pane can wrap
// one onto a line of its own, which must stay part of the echo.
function userTurns(screen: Screen): RegExpExecArray[] {
  return [...screen.transcript.matchAll(USER_TURN)];
}

// What the agent wrote after the latest task echo. When the echo's first line
// is above the capture, its wrapped rest still leads it, and goes too.
function turnBody(screen: Screen): string {
  const last = userTurns(screen).at(-1);
  if (last) return screen.transcript.slice(last.index + last[0].length);
  return screen.transcript.replace(/^(?: {2}\S.*(?:\n|$))+/, "");
}

function outcome(output: string): DetectedOutcome {
  const screen = parse(output);
  if (screen.working) return RUNNING;
  const sentinel = scanSentinels(turnBody(screen)).at(-1);
  return sentinel ? { status: sentinel.status, needHelpTags: sentinel.needHelpTags } : RUNNING;
}

function grokHome(env: Record<string, string | undefined>, homeDir: string): string {
  return env.GROK_HOME || join(homeDir, ".grok");
}

// The footer names the model by its label. A model the table above does not
// know gets its label from grok's own model cache, read only.
function modelLabel(model: string, runtime: ReadinessRuntime): string | undefined {
  const known = MODELS.find(entry => entry.name === model)?.label;
  if (known) return known;
  try {
    const raw = readLocalConfig(join(grokHome(runtime.env, runtime.homeDir), "models_cache.json"));
    const info = raw ? configObject(configObject(configObject(configObject(JSON.parse(raw))?.models)?.[model])?.info) : undefined;
    return typeof info?.name === "string" && info.name.trim() ? info.name : undefined;
  } catch { return undefined; }
}

// prepareForTask receives no launch options, yet only the footer shows the
// model and effort grok applied: an unknown model falls back to the default
// without a word. command() leaves the expected footer here for the startup
// check in the same launcher process.
// ponytail: one entry per launch, removed when read; a launcher that fails before startup leaves one small entry.
const requested = new Map<string, { label?: string; effort?: string; model?: string }>();

function validate(opts: LaunchOptions, runtime: ReadinessRuntime): { label?: string } {
  if (opts.safe) throw new Error("grok --safe is not supported; the helper runs grok with --always-approve");
  if (opts.effort !== undefined && !EFFORTS.includes(opts.effort as typeof EFFORTS[number])) {
    throw new Error(`grok --effort must be one of: ${EFFORTS.join(", ")}`);
  }
  if (opts.model === undefined) return {};
  if (!/^[\w.-]+$/.test(opts.model)) throw new Error("grok --model must be a model ID from `grok models`, such as grok-4.7");
  const label = modelLabel(opts.model, runtime);
  if (!label) {
    throw new Error(`grok --model ${opts.model} is not a model grok lists here (known: ${MODELS.map(entry => entry.name).join(", ")}); run \`grok models\` and pass one of its IDs`);
  }
  const efforts = MODELS.find(entry => entry.name === opts.model)?.efforts as readonly string[] | undefined;
  if (opts.effort !== undefined && efforts && !efforts.includes(opts.effort)) {
    throw new Error(`grok model ${opts.model} accepts --effort ${efforts.join(", ")}`);
  }
  return { label };
}

// GROK_DISABLE_AUTOUPDATER=1: no update check or background download for this
// process (grok's documented process switch; 1.0.112 downloaded 1.0.116 in the
// background within seconds of a launch without it). GROK_SHARED_DAEMON=0:
// the window runs a background service of its own, which ends with the pane,
// never a leader shared with the user's own windows. GROK_FOLDER_TRUST=0:
// folder trust is off for this process, so nothing is asked and nothing is
// saved to ~/.grok/trusted_folders.toml (--trust would save it). Model and
// effort go in through the GROK_CONFIG overlay as the session's defaults:
// --model and --reasoning-effort switch the new session, and a switch saves
// [models] default and default_reasoning_effort to ~/.grok/config.toml.
function command(opts: LaunchOptions, resumeId?: string, runtime: ReadinessRuntime = readinessRuntime()): string {
  const { label } = validate(opts, runtime);
  if (resumeId !== undefined && !UUID.test(resumeId)) throw new Error("grok resume ID must be a native session UUID");
  if (opts.sessionId) requested.set(opts.sessionId, { label, effort: opts.effort, model: opts.model });
  const env = ["GROK_DISABLE_AUTOUPDATER=1", "GROK_SHARED_DAEMON=0", "GROK_FOLDER_TRUST=0"];
  const models: Record<string, string> = {};
  if (opts.model !== undefined) models.default = opts.model;
  if (opts.effort !== undefined) models.default_reasoning_effort = opts.effort;
  if (Object.keys(models).length) env.push(`GROK_CONFIG=${shellEscape(JSON.stringify({ models }))}`);
  const args = ["--minimal", "--always-approve"];
  if (resumeId !== undefined) args.push("--resume", shellEscape(resumeId));
  return `cd ${shellEscape(opts.cwd)} && ${env.join(" ")} grok ${args.join(" ")}`;
}

function verifyModel(sessionId: string, screen: Screen, expected: { label?: string; effort?: string; model?: string } | undefined): void {
  if (!expected) return;
  const labelOff = expected.label !== undefined && screen.model !== expected.label;
  // A model without reasoning efforts shows none in the footer.
  const effortOff = expected.effort !== undefined && screen.effort !== expected.effort && !(screen.effort === undefined && expected.label !== undefined && !labelOff);
  if (labelOff || effortOff) {
    const applied = `${screen.model ?? "unknown"}${screen.effort ? ` (${screen.effort})` : ""}`;
    const wanted = [expected.model, expected.effort].filter(Boolean).join(" / ");
    throw new Error(`grok session ${sessionId} started with ${applied} instead of the requested ${wanted}; run \`grok models\` to see what this account offers`);
  }
}

// The question fills the screen's last lines; a transcript that quotes it is no question.
function trustShown(output: string): boolean {
  return parse(output).composer === undefined && TRUST.test(output.split("\n").filter(line => line.trim()).slice(-12).join("\n"));
}

function startError(output: string): string | undefined {
  const match = output.match(START_ERROR);
  // An "Error:" in a replayed transcript is the conversation's, not grok's.
  if (!match || TUI_DRAWN.test(output.slice(0, match.index))) return undefined;
  // grok breaks a long line at the pane's last column, mid-word.
  const next = output.slice((match.index ?? 0) + match[0].length + 1).split("\n")[0] ?? "";
  return (match[0].length >= 79 && next.trim() ? match[1] + next : match[1]).trim();
}

async function waitReady(sessionId: string, runtime: DriverRuntime): Promise<void> {
  const expected = requested.get(sessionId);
  requested.delete(sessionId);
  for (let attempt = 0; attempt < 120; attempt++) {
    const output = await runtime.capture(sessionId, 200);
    const screen = parse(output);
    if (screen.composer === undefined) {
      const error = startError(output);
      if (error) throw new Error(`grok session ${sessionId} did not start: ${error}`);
      // Typing would answer it, and grok saves the answer.
      if (trustShown(output)) throw new Error(`grok session ${sessionId} stopped at grok's folder trust question; a policy file keeps folder trust on here, so trust the folder yourself in grok first`);
    }
    if (ready(screen)) {
      verifyModel(sessionId, screen, expected);
      return;
    }
    await runtime.sleep(500);
  }
  // Typing into a sign-in screen would answer it, so never do.
  throw new Error(`grok session ${sessionId} did not reach its input prompt; if grok shows a sign-in screen, run \`grok login\` in a terminal first`);
}

export function checkGrokReadiness(cwd: string, runtime: ReadinessRuntime = readinessRuntime()) {
  const executable = findReadinessExecutable("grok", cwd, runtime);
  // The installer keeps each release as ~/.grok/downloads/grok-<version>-<platform>. Never execute it.
  let version: string | null = null;
  try { if (executable) version = realpathSync(executable).match(/\/grok-(\d+\.\d+\.\d+(?:-(?:alpha|beta|rc)[\w.]*)?)-[a-z]+-[\w-]+$/)?.[1] ?? null; } catch {}
  const result = executableReadiness(executable, isVersion(version) ? version : null);
  if (!executable) return result;
  if (!existsSync(join(grokHome(runtime.env, runtime.homeDir), "auth.json"))) {
    addReadiness(result, "unknown", "no grok sign-in found in ~/.grok; run `grok login` in a terminal first");
  }
  addReadiness(result, true, `tested with ${GROK_TESTED_VERSION}`);
  return result;
}

export const grokDriver: AgentDriver = {
  // grok prints the session UUID only on exit, so the daemon reads it while draining.
  name: "grok", sessionPrefix: "grok", resumeTokenAvailableAfterSubmit: false,
  checkReadiness: checkGrokReadiness,
  launchProfiles: { defaultRole: "worker", profiles: {
    worker: { model: "grok-4.7", effort: "high" },
    reviewer: { model: "grok-4.7", effort: "high" },
  } },
  modelCatalog: {
    models: MODELS.map(({ name, efforts, defaultEffort }) => ({ name, efforts, defaultEffort })),
    effortNote: "`grok models` lists what your account offers; another ID is accepted when grok's model cache names it. The model and effort are set for this session only and checked against the footer at startup. Runtime model switching and --safe are not supported.",
  },
  buildLaunchCommand: opts => command(opts),
  buildResumeCommand: (opts: ResumeOptions) => command(opts, opts.resumeId),
  extractResumeToken(output) { return [...output.matchAll(EXIT_ID)].at(-1)?.[1] ?? null; },
  async prepareForTask(sessionId, runtime) { await waitReady(sessionId, runtime); },
  async prepareForResume(sessionId, runtime) {
    // An unknown ID makes grok exit with an error, which waitReady reports.
    await waitReady(sessionId, runtime);
    // The replay may still be drawing when the composer appears.
    for (let attempt = 0; attempt < 6; attempt++) {
      if (userTurns(parse(await runtime.capture(sessionId, 2000))).length) return;
      await runtime.sleep(500);
    }
    throw new Error(`grok session ${sessionId} could not resume: no earlier turn is on screen`);
  },
  async afterTaskSubmitted(sessionId, runtime, context) {
    const before = context?.beforeOutput === undefined ? undefined : parse(context.beforeOutput);
    const prior = before ? userTurns(before).map(match => match[0]) : [];
    for (let attempt = 0; attempt < 20; attempt++) {
      await runtime.sleep(500);
      const after = parse(await runtime.capture(sessionId, 80));
      const turns = userTurns(after).map(match => match[0]);
      // A repeated task can scroll the old echo out of the capture: then only the start of work shows it.
      if (turns.length > prior.length || (turns.length > 0 && turns.at(-1) !== prior.at(-1)) || (!before?.working && after.working)) return true;
    }
    return false;
  },
  // /model saves the choice to ~/.grok/config.toml as the user's default (2026-12-18).
  async switchModel() { throw new Error("grok runtime model switching is not supported; launch with --model and --effort instead"); },
  detectStatus: output => outcome(output).status,
  // The screen decides: a signal after the latest task echo settles the turn once nothing works.
  detectOutcome: outcome,
  // A dialog, an exited TUI or an unknown screen is idle, so the daemon can call a person.
  detectActivity: output => parse(output).working ? "working" : "idle",
  acceptsInput: output => ready(parse(output)),
  trustPrompt: output => trustShown(output) ? "grok's folder trust question" : undefined,
  // One C-c stops the turn and its running command and keeps the session; on an
  // idle composer it does nothing (2026-12-18, grok 1.0.112).
  interrupt: { key: "C-c", stopped: /^Turn cancelled by user in \S+/m },

  async gracefulExit(sessionId, runtime) { await runtime.sendKeys(sessionId, "/exit"); },
};
