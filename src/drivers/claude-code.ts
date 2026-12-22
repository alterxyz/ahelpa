import { writeFileSync } from "fs";
import { join } from "path";
import { defaultRuntimeLayout } from "../runtime-layout";
import { turnHookCommand } from "../turn-hooks";
import type { AgentDriver, DetectedStatus, DriverRuntime, LaunchOptions, ModelSwitchOptions, ResumeOptions, TaskSubmissionContext } from "./types";
import { TASK_INSTRUCTION_PREFIX, TASK_INSTRUCTION_SUFFIX } from "../file-handoff";
import { shellEscape } from "../shell";
import { detectSentinelOutcome, detectSentinelStatus } from "./sentinels";
import { findModelChoice, findSelectedChoice, parseModelMenuChoices, waitForOutput } from "./model-menu";
import { checkClaudeReadiness } from "./claude-readiness";

// Claude Code 2.1.332 scrolls a draft taller than the composer: the composer's top rule reads "─── ↑ 5 more ───" and
// no "❯" row is left on screen, only the draft's last rows (2026-12-10: 2 of 4 drift-check launches lost their Enter
// this way). Returns where that rule starts and the draft between it and the bottom rule, gutter removed.
function claudeScrolledComposer(captureOutput: string): { index: number; draft: string } | undefined {
  const top = [...captureOutput.matchAll(/^─+[^\S\r\n]*↑[^\S\r\n]*\d+[^\S\r\n]+more\b.*$/gmu)].at(-1);
  if (top?.index === undefined) return undefined;
  const rows = captureOutput.slice(top.index).split(/\r?\n/u).slice(1);
  const bottom = rows.findIndex((row) => /^─{3,}/u.test(row));
  if (bottom <= 0) return undefined;
  const draft = rows.slice(0, bottom).map((row) => row.replace(/^ {2}/u, "").split(/[^\S\r\n]{2,}|[│┌└]/u)[0]).join("");
  return { index: top.index, draft: draft.replace(/\s/gu, "") };
}

function claudeNeedsSubmitNudge(captureOutput: string): boolean {
  if (claudeNeedsFolderTrust(captureOutput)) return false;
  const composer = userTurnMatches(captureOutput).at(-1);
  const scrolled = claudeScrolledComposer(captureOutput);
  if (scrolled && (composer?.index === undefined || composer.index < scrolled.index)) {
    const current = captureOutput.slice(scrolled.index);
    // Only our own instruction, by its last sentence, and nothing that looks like a menu or work.
    return scrolled.draft.endsWith(TASK_INSTRUCTION_SUFFIX.replace(/\s/gu, ""))
      && !/^[^\S\r\n]*❯/mu.test(current)
      && !/^[^\S\r\n]*\d+\.(?:[^\S\r\n]|$)/mu.test(current)
      && !claudeIsWorking(current) && !/\besc to interrupt\b/iu.test(current)
      && detectSentinelStatus(current) === "running";
  }
  if (composer?.index === undefined) return false;
  const current = captureOutput.slice(composer.index);
  // A later indented cursor belongs to a menu, not the column-0 composer.
  const cursors = [...current.matchAll(/^[^\S\r\n]*❯(?:[^\S\r\n]+.*)?$/gmu)];
  if (cursors.at(-1)?.index !== 0) return false;
  // AskUserQuestion's Other input and preview layouts also have column-0
  // cursors. A numbered cursor, sibling option or selection footer blocks Enter.
  if (/^❯[^\S\r\n]+\d+\./u.test(current)
    || /^[^\S\r\n]*\d+\.(?:[^\S\r\n]|$)/mu.test(current)
    || /\bEnter to select\b/iu.test(current)) return false;

  const rows = current.split(/\r?\n/u);
  // Remove only the gutter spacer: an empty left column must not expose a preview.
  const first = rows[0].replace(/^❯[^\S\r\n]/u, "");
  if (!first.trim()) return false;
  const draftRows = [first];
  for (const row of rows.slice(1)) {
    // The composer has a two-column gutter; deeper rows can be a preview pane.
    const continuation = row.match(/^ {2}(\S.*)$/u);
    if (!continuation) break;
    draftRows.push(continuation[1]);
  }
  // Exclude right-hand columns, then compare only the start of the draft.
  // Removing whitespace also joins word and mid-word wraps of the known prefix.
  const draft = draftRows.map((row) => row.split(/[^\S\r\n]{2,}|[│┌└]/u)[0]).join("").replace(/\s/gu, "");
  // These ambiguous rows only veto Enter; they are not evidence that a turn
  // started. Brief mode and spinnerVerbs allow arbitrary labels. Keep this
  // conservative check local to the submit nudge, after the latest composer.
  const mayBeRunning = claudeIsWorking(current)
    || /\besc to interrupt\b/iu.test(current)
    || /^[^\S\r\n]*[·●✢✽✶✻✳*][^\S\r\n]+\S[^\r\n]*?\.{1,3}(?:[^\S\r\n]+\(|[^\S\r\n]*$)/mu.test(current)
    || /^[^\S\r\n]*\S[^\r\n]*?(?:…|\.{3})(?:[^\S\r\n]+(?:\([^\r\n]*|\d+ in background))?[^\S\r\n]*$/mu.test(current)
    || /^[^\S\r\n]*[^\s./]+\.{1,2}(?:[^\S\r\n]+\d+ in background)?[^\S\r\n]*$/mu.test(current);
  // A long instruction wraps past the composer's height, and the composer then
  // shows only its end: its last sentence closing the draft marks it as ours too.
  // 17 Claude launches failed this way (2026-10-22 to 11-01): the Enter was lost
  // and the draft's start had scrolled out of view, so no nudge was sent.
  const ours = draft.startsWith(TASK_INSTRUCTION_PREFIX.replace(/\s/gu, ""))
    || draft.endsWith(TASK_INSTRUCTION_SUFFIX.replace(/\s/gu, ""));
  return ours
    && !mayBeRunning
    && detectSentinelStatus(current) === "running";
}

function claudeIsWorking(captureOutput: string): boolean {
  // Original frames keep the exact base rule. The new default · and reduced-
  // motion ● frames require a timer to distinguish reply bullets from spinners.
  // Ambiguous brief/dot rows only veto submit nudges.
  return captureOutput.includes("⏺")
    || /^\s*[✢✽✶✻✳]\s+\S.*…(?:\s+\(|\s*$)/mu.test(captureOutput)
    || /^\s*[·●]\s+\S.*…\s+\(/mu.test(captureOutput);
}

// In tmux the pane keeps no scrollback, and a task instruction with a long project path wraps past the pane's
// height, so its "❯" row is gone as soon as it is submitted. What remains is the instruction's last sentence
// (wrapped anywhere, mid-word too) with the reply below it: a new turn when that sentence shows more often than
// before the send and work sits between its latest copy and the latest column-0 "❯" row (the composer, or a
// dialog's option; the bottom of the pane when neither is drawn). A copy at or below that row is an unsent draft.
// ponytail: a re-sent identical instruction whose new copy pushed the old one off keeps the count equal and is not
// confirmed here (as before this fallback existed): a spinner alone cannot tell it from Claude's own background
// work above a message still in the composer.
const INSTRUCTION_SUFFIX = new RegExp([...TASK_INSTRUCTION_SUFFIX]
  .map((char) => char === " " ? "\\s+" : char.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
  .join("(?:\\n[^\\S\\n]*)?"), "g");
function claudeSubmittedInstructionAnswered(beforeOutput: string, captureOutput: string): boolean {
  const before = [...beforeOutput.matchAll(INSTRUCTION_SUFFIX)].length;
  const current = [...captureOutput.matchAll(INSTRUCTION_SUFFIX)];
  const latest = current.at(-1);
  if (latest?.index === undefined || current.length <= before) return false;
  const boundary = userTurnMatches(captureOutput).at(-1)?.index ?? captureOutput.length;
  return boundary > latest.index && claudeIsWorking(captureOutput.slice(latest.index, boundary));
}

// Claude's safety-check dialog appears even in bypass mode and is live work:
// it denies the request itself when the countdown ends, then the turn continues.
function claudeAutoDenyPending(captureOutput: string): boolean {
  const countdown = [...captureOutput.matchAll(/^[^\S\r\n]*⚠[^\S\r\n]+Claude\s+Code\s+will\s+automatically\s+deny\s+this\s+request\s+in\s+(\d+:[0-5]\d|about\s+\d+\s+(?:minutes?|seconds?)),\s+to\s+avoid\s+blocking\s+progress\s+on\s+an\s+unattended\s+session/gmu)].at(-1);
  if (!countdown || countdown[1] === "0:00") return false;
  const following = captureOutput.slice(countdown.index! + countdown[0].length);
  // Live layout: blank rows, a question of up to three rows ending in `?`,
  // unselected options, the selected `❯ n.` row. A `❯` below it means history.
  const menu = following.match(/^[^\S\r\n]*\r?\n(?:[^\S\r\n]*\r?\n)*(?:(?![^\S\r\n]*[⎿❯])[^\S\r\n]*\S[^\r\n]*\r?\n){0,2}(?![^\S\r\n]*[⎿❯])[^\r\n]+\?[^\S\r\n]*\r?\n(?:[^\S\r\n]*\d+\.[^\S\r\n]+[^\r\n]*\r?\n)*[^\S\r\n]*❯[^\S\r\n]+\d+\.[^\r\n]*(?:\r?\n|$)/u);
  if (!menu || following.slice(menu[0].length).includes("❯")) return false;
  // ponytail: A frozen non-zero countdown reads as working forever, like a
  // frozen spinner; if observed, bound it by the displayed time plus a grace period.
  return true;
}

function claudeNeedsFolderTrust(captureOutput: string): boolean {
  // Both words and individual characters can wrap. Any stable fragment is
  // enough to block: typing into a live consent dialog is worse than an error.
  // Case and colons are part of the fragments: the default composer placeholder
  // quotes repo file names such as quickSafetyCheck.ts.
  const normalized = captureOutput.replace(/\s/gu, "");
  const fragments = [...normalized.matchAll(/Yes,Itrustthisfolder|Accessingworkspace:|Quicksafetycheck:|Doyoutrustthefilesinthisfolder\?|Doyoutrustthecontentsofthisdirectory\?/gu)];
  const lastFragment = fragments.at(-1);
  if (!lastFragment) return false;
  const dialogEnd = lastFragment.index! + lastFragment[0].length;
  // Only a column-0 composer after the LAST fragment establishes that the
  // dialog is now scrollback. Its own selected option is not a composer.
  return !userTurnMatches(captureOutput).some((prompt) =>
    captureOutput.slice(0, prompt.index).replace(/\s/gu, "").length >= dialogEnd
    && !claudeIsTrustOption(prompt[0]),
  );
}

function claudeIsTrustOption(prompt: string): boolean {
  const label = prompt.replace(/\s/gu, "").replace(/^❯(?:\d+\.)?/, "").toLowerCase();
  // A wrapped option may expose only the beginning of its label on this row.
  // Keep such ambiguous rows blocked, while an empty composer remains valid.
  return label.length > 0 && (/^(?:yes|no),/.test(label)
    || ["yes,itrustthisfolder", "yes,proceed", "no,exit", "no,continuewithoutthesepermissions"]
      .some((option) => option.startsWith(label)));
}

function userTurnMatches(captureOutput: string) {
  // User turns and the composer start at column 0; continuation rows are
  // indented. Include the empty composer, but not literal ❯ in continuations.
  return [...captureOutput.matchAll(/^❯(?:[^\S\r\n]+.*)?$/gmu)];
}

function claudeTurnEvidence(segment: string): "working" | "idle" | "error" | null {
  const settled = detectSentinelStatus(segment);
  if (settled !== "running") return settled;
  return claudeIsWorking(segment) ? "working" : null;
}

function evidencedUserTurns(captureOutput: string): string[] {
  const turns = userTurnMatches(captureOutput);
  const evidenced: string[] = [];
  for (let index = 0; index < turns.length; index++) {
    const turn = turns[index];
    if (turn.index === undefined) continue;
    const end = turns[index + 1]?.index ?? captureOutput.length;
    const segment = captureOutput.slice(turn.index, end);
    const evidence = claudeTurnEvidence(segment);
    if (evidence) evidenced.push(`${turn[0].trim()}\0${evidence}`);
  }
  return evidenced;
}

function currentTurnOutput(captureOutput: string): string {
  const turns = userTurnMatches(captureOutput);
  // Step back over the idle composer at most once. A new task without evidence
  // must never inherit an older turn's DONE or NEED_HELP.
  const candidates = turns.slice(-2);
  for (let index = candidates.length - 1; index >= 0; index--) {
    const turn = candidates[index];
    if (turn.index === undefined) continue;
    const end = candidates[index + 1]?.index ?? captureOutput.length;
    const segment = captureOutput.slice(turn.index, end);
    if (claudeTurnEvidence(segment)) {
      return captureOutput.slice(turn.index);
    }
  }
  // If only the composer is visible, the task row has scrolled off screen.
  return candidates.length === 2 && candidates[0].index !== undefined
    ? captureOutput.slice(candidates[0].index)
    : captureOutput;
}

function claudeHasInputPrompt(captureOutput: string): boolean {
  // A numbered workspace-trust choice also uses Claude's `❯` cursor. It is
  // not the chat prompt and must never receive the task instruction.
  if (claudeNeedsFolderTrust(captureOutput)) return false;
  if (/\b0 tokens\b/.test(captureOutput)
    && (captureOutput.includes("❯") || captureOutput.includes("bypass permissions"))) {
    return true;
  }
  const prompts = [...captureOutput.matchAll(/^\s*❯(?:\s+.*)?$/gmu)];
  const latest = prompts.at(-1);
  if (latest?.index === undefined) return false;
  const trailing = captureOutput.slice(latest.index);
  return !claudeIsWorking(trailing) && detectSentinelStatus(trailing) === "running";
}

async function waitForInput(sessionId: string, runtime: DriverRuntime): Promise<void> {
  for (let attempt = 0; attempt < 15; attempt++) {
    await runtime.sleep(1000);
    const recentOutput = await runtime.capture(sessionId, 30);
    if (claudeNeedsFolderTrust(recentOutput)) {
      throw new Error("Claude Code has not trusted the project directory; run `claude` there once and choose 'Yes, I trust this folder', then relaunch");
    }
    if (claudeHasInputPrompt(recentOutput)) {
      return;
    }
  }
  throw new Error(`Claude Code session ${sessionId} did not reach its input prompt`);
}

function hasNewUserTurn(beforeOutput: string, captureOutput: string): boolean {
  const beforeTurns = evidencedUserTurns(beforeOutput);
  const currentTurns = evidencedUserTurns(captureOutput);
  if (currentTurns.length > beforeTurns.length) return true;
  const currentLatest = currentTurns.at(-1);
  return currentLatest !== undefined && currentLatest !== beforeTurns.at(-1);
}

async function sendSteps(sessionId: string, runtime: DriverRuntime, key: "Up" | "Down", count: number): Promise<void> {
  for (let i = 0; i < count; i++) {
    await runtime.sendKey(sessionId, key);
    await runtime.sleep(50);
  }
}

function postureArgs(safe?: boolean): string[] {
  return safe ? ["--verbose"] : ["--dangerously-skip-permissions", "--verbose"];
}

function sessionDir(opts: LaunchOptions & { sessionId: string }): string {
  return opts.deliveryDir ?? defaultRuntimeLayout.sessionDeliveryDir(opts.cwd, opts.sessionId);
}

// A linked worktree's results live in the main checkout, outside the project;
// safe mode grants that one directory so the helper can write its summary.
// --add-dir is variadic, so it stays last.
function sessionArgs(opts: LaunchOptions): string[] {
  if (!opts.sessionId) return [];
  const dir = sessionDir({ ...opts, sessionId: opts.sessionId });
  const outside = opts.safe && dir !== join(opts.cwd, ".ahelpa", opts.sessionId);
  return ["--settings", shellEscape(join(dir, "claude-settings.json")), ...(outside ? ["--add-dir", shellEscape(dir)] : [])];
}

function modelArgs(opts: { model?: string; effort?: string }): string[] {
  const args: string[] = [];
  if (opts.model) args.push("--model", shellEscape(opts.model));
  if (opts.effort) args.push("--effort", shellEscape(opts.effort));
  return args;
}

function modelConfirmations(output: string): Array<{ model: string; text: string }> {
  return output.split("\n").flatMap((line) => {
    const match = line.match(/\bSet model to (.+?) for this session only\b/i);
    return match ? [{ model: match[1].trim(), text: line.trim() }] : [];
  });
}

function normalizeModelLabel(model: string): string {
  return model.toLowerCase().replace(/\s*\(.*$/, "").replace(/\s+/g, " ").trim();
}

function freshModelConfirmation(output: string, target: string, baseline: string): string | undefined {
  const confirmations = modelConfirmations(output);
  const latest = confirmations.at(-1);
  if (!latest) return undefined;
  const actual = normalizeModelLabel(latest.model);
  const wanted = normalizeModelLabel(target);
  // Claude confirms the Default row using the resolved model's display name
  // followed by `(default)`, rather than echoing the menu label. Keep that
  // selection distinct from explicitly choosing the same concrete model.
  const confirmedDefault = /\(default\)/i.test(latest.model);
  if (confirmedDefault !== (wanted === "default")) return undefined;
  // An alias such as Sonnet can resolve to a versioned label, but a selected
  // version must not accept a different version or a suffixed model name.
  if (!confirmedDefault && actual !== wanted && !actual.startsWith(`${wanted} `)) return undefined;
  const count = (items: ReturnType<typeof modelConfirmations>) => items.filter(
    (confirmation) => confirmation.text === latest.text,
  ).length;
  return count(confirmations) > count(modelConfirmations(baseline)) ? latest.text : undefined;
}

export const claudeCodeDriver: AgentDriver = {
  checkReadiness: checkClaudeReadiness,
  name: "claude-code",
  sessionPrefix: "claude",
  launchProfiles: {
    defaultRole: "advisor",
    profiles: {
      // Owner decision, 2026-12-22: launch the newest model, Opus 5.6 at high, in every role.
      advisor: { model: "claude-opus-5-6", effort: "high" },
      worker: { model: "claude-opus-5-6", effort: "high" },
      reviewer: { model: "claude-opus-5-6", effort: "high" },
    },
  },
  resumeTokenAvailableAfterSubmit: false,
  modelCatalog: {
    // Opus 5.6 and Sonnet 5.6 need Claude Code >= 2.1.354 (code.claude.com model-config, 2026-12-22).
    models: [
      { name: "claude-opus-5-6", efforts: ["low", "medium", "high", "xhigh", "max"], defaultEffort: "medium" },
      { name: "claude-sonnet-5-6", efforts: ["low", "medium", "high", "xhigh", "max"], defaultEffort: "medium" },
      { name: "claude-fable-5-2", efforts: ["low", "medium", "high", "xhigh", "max"], defaultEffort: "medium" },
      { name: "claude-opus-5-5", efforts: ["low", "medium", "high", "xhigh", "max"], defaultEffort: "medium" },
      { name: "claude-sonnet-5-5", efforts: ["low", "medium", "high", "xhigh", "max"], defaultEffort: "medium" },
      { name: "fable" },
      { name: "opus" },
      { name: "sonnet" },
    ],
    effortNote: "effort: low, medium, high, xhigh, max (via --effort <level>)",
  },

  turnHooks: true,
  prepareLaunchFiles(opts: LaunchOptions): void {
    if (!opts.sessionId) return;
    const dir = sessionDir({ ...opts, sessionId: opts.sessionId });
    const command = turnHookCommand(dir, "claude-code").map(shellEscape).join(" ");
    const hook = [{ hooks: [{ type: "command", command, timeout: 2 }] }];
    writeFileSync(join(dir, "claude-settings.json"), JSON.stringify({ promptSuggestionEnabled: false, hooks: { UserPromptSubmit: hook, Stop: hook, StopFailure: hook } }) + "\n", { flag: "wx", mode: 0o600 });
  },

  buildLaunchCommand(opts: LaunchOptions): string {
    const args = [...postureArgs(opts.safe), ...modelArgs(opts), ...sessionArgs(opts)];
    return `cd ${shellEscape(opts.cwd)} && claude ${args.join(" ")}`;
  },

  buildResumeCommand(opts: ResumeOptions): string {
    const args = [...postureArgs(opts.safe), ...modelArgs(opts), ...sessionArgs(opts)];
    return `cd ${shellEscape(opts.cwd)} && claude --resume ${shellEscape(opts.resumeId)} ${args.join(" ")}`;
  },

  extractResumeToken(captureOutput: string): string | null {
    const match = captureOutput.match(/claude --resume\s+(\S+)/);
    return match?.[1] ?? null;
  },

  async prepareForTask(sessionId: string, runtime: DriverRuntime): Promise<void> {
    await runtime.sleep(2000);
    await waitForInput(sessionId, runtime);
  },

  async prepareForResume(sessionId: string, runtime: DriverRuntime): Promise<void> {
    await runtime.sleep(2000);
    await waitForInput(sessionId, runtime);
  },

  async afterTaskSubmitted(
    sessionId: string,
    runtime: DriverRuntime,
    context?: TaskSubmissionContext,
  ): Promise<boolean> {
    let nudged = false;
    for (let attempt = 0; attempt < 10; attempt++) {
      await runtime.sleep(1000);
      const recentOutput = await runtime.capture(sessionId, 30);
      if (context?.beforeOutput !== undefined
        && (hasNewUserTurn(context.beforeOutput, recentOutput)
          || claudeSubmittedInstructionAnswered(context.beforeOutput, recentOutput))) {
        return true;
      }
      if (!nudged && claudeNeedsSubmitNudge(recentOutput)) {
        await runtime.sendKeys(sessionId, "");
        nudged = true;
        if (context?.beforeOutput === undefined) return true;
        continue;
      }
      if (context?.beforeOutput !== undefined) {
        continue;
      }
      const current = currentTurnOutput(recentOutput);
      if (claudeIsWorking(current) || detectSentinelStatus(current) !== "running") {
        return true;
      }
    }
    return false;
  },

  async switchModel(sessionId: string, runtime: DriverRuntime, opts: ModelSwitchOptions): Promise<string> {
    // The verified interactive protocol only changes the session model.
    // Reject unsupported options before touching the terminal, so the caller
    // cannot persist a model/effort choice that was never actually applied.
    if (opts.effort !== undefined) {
      throw new Error("Claude Code runtime model switching does not support --effort; launch with --effort instead");
    }
    if (opts.persist) {
      throw new Error("Claude Code runtime model switching does not support --persist; only session-only changes are supported");
    }

    let menuOpen = false;
    try {
      await runtime.sendKeys(sessionId, "/model");
      menuOpen = true;
      const menu = await waitForOutput(
        sessionId,
        runtime,
        (output) => output.includes("Select model"),
        "Claude model menu",
      );
      const selected = findSelectedChoice(menu);
      const target = findModelChoice(menu, opts.model);
      const choices = parseModelMenuChoices(menu);
      // Arrow keys move between choices, not physical terminal lines. Model
      // descriptions may wrap onto several lines or have blank separators.
      const delta = choices.findIndex((choice) => choice.lineIndex === target.lineIndex)
        - choices.findIndex((choice) => choice.lineIndex === selected.lineIndex);

      await sendSteps(sessionId, runtime, delta < 0 ? "Up" : "Down", Math.abs(delta));
      await runtime.sendKey(sessionId, "s");

      const result = await waitForOutput(
        sessionId,
        runtime,
        (output) => freshModelConfirmation(output, target.label, menu) !== undefined,
        "Claude session-only model switch",
      );
      menuOpen = false;
      return freshModelConfirmation(result, target.label, menu)!;
    } catch (error) {
      if (menuOpen) await runtime.sendKey(sessionId, "Escape").catch(() => {});
      throw error;
    }
  },

  detectStatus(captureOutput: string): DetectedStatus {
    return claudeCodeDriver.detectOutcome(captureOutput).status;
  },

  detectOutcome(captureOutput: string) {
    return detectSentinelOutcome(currentTurnOutput(captureOutput));
  },

  detectActivity(captureOutput: string): "working" | "booting" | "idle" {
    const current = currentTurnOutput(captureOutput);
    if (claudeNeedsFolderTrust(current)) return "booting";
    // Token counters persist at the idle prompt, so use Claude's tool bullet
    // or animated verb line (for example `✢ Gitifying… (2m)`) instead.
    if (claudeIsWorking(current) || claudeAutoDenyPending(current)) return "working";
    // Prompt visible with 0 tokens = just started, ready for task
    if (/\b0 tokens\b/.test(current) && claudeHasInputPrompt(current)) return "booting";
    // Header/banner appearing = CLI still loading
    if (/Claude Code v/i.test(current)) return "booting";
    return "idle";
  },

  trustPrompt(captureOutput: string): string | undefined {
    return claudeNeedsFolderTrust(captureOutput) ? "Claude's folder trust dialog" : undefined;
  },

  acceptsInput(captureOutput: string): boolean {
    const current = currentTurnOutput(captureOutput);
    if (claudeIsWorking(current) || !claudeHasInputPrompt(current)) return false;
    // The chat composer at rest is an empty ❯ in column 0. Permission, trust
    // and question menus indent their ❯ cursor and number the row; an echoed
    // user turn has text after it. A long preview can push the ⏺ tool header
    // out of the capture, so the cursor row is the only thing left to go on,
    // and only the empty composer may receive typed text plus Enter.
    const cursors = [...current.matchAll(/^([^\S\n]*)❯(?:[^\S\n]+(.*))?$/gmu)];
    const latest = cursors.at(-1);
    if (!latest) return false;
    return latest[1].length === 0 && (latest[2] ?? "").trim() === "";
  },

  acceptsInputAfterTurn(captureOutput: string): boolean {
    // An attributed Stop allows historical bullets, but any continuing activity
    // anywhere on screen vetoes input, even above a more recent tool bullet.
    if (claudeNeedsFolderTrust(captureOutput) || /esc\s+to\s+interrupt/i.test(captureOutput)) return false;
    const busy = captureOutput.split(/\r?\n/u).some((line) => {
      if (/^[^\S\r\n]*⏺/u.test(line)) return false;
      if (/^[^\S\r\n]*[✢✽✶✻✳✺✹✸✷✵·]\s+\S/u.test(line)) {
        return /(?:…|\.\.\.)/u.test(line) || !/\bfor\s+(?:\d+d\s+\d+h\s+\d+m|\d+h\s+\d+m\s+\d+s|\d+m\s+\d+s|\d+(?:\.\d+)?[smhd])\s*·\s*done\b/u.test(line);
      }
      if (/(?:…|\.\.\.)\s*(?:\(\s*)?\d+(?:\.\d+)?\s*(?:ms|s|m|h)\b/u.test(line)) return true;
      return /(?:…|\.\.\.)[^\S\r\n]*$/u.test(line);
    });
    if (busy) return false;
    const cursors = [...captureOutput.matchAll(/^([^\S\r\n]*)❯(?:[^\S\r\n]+(.*))?$/gmu)];
    const latest = cursors.at(-1);
    if (!latest || latest[1].length > 0 || (latest[2] ?? "").trim() !== "") return false;
    const belowComposer = captureOutput.slice(latest.index! + latest[0].length);
    return !/\b(?:enter\s+to\s+(?:confirm|select)|esc(?:ape)?\s+to\s+cancel|do\s+you\s+want\s+to\s+(?:proceed|allow)|permission\s+(?:required|request)|(?:requires?|waiting\s+for)\s+(?:approval|permission))\b|\ballow\b[^\r\n]*\?[^\S\r\n]*$|^[^\S\r\n]*\d+\.\s+\S/imu.test(belowComposer);
  },

  // Esc stops the turn: "⎿  Interrupted · What should Claude do instead?" (2026-11-07).
  interrupt: { key: "Escape", stopped: /Interrupted · What should Claude do instead\?/ },

  async gracefulExit(sessionId: string, runtime: DriverRuntime): Promise<void> {
    await runtime.sendKeys(sessionId, "/exit");
  },
};
