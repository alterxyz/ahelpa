import { describe, expect, test } from "bun:test";
import { readFileSync } from "fs";
import { claudeCodeDriver as driver } from "../src/drivers/claude-code";
import type { DriverRuntime } from "../src/drivers/types";

// Claude Code 2.1.330 in a 24-row tmux pane, captured live with a ~300-character project path (paths replaced).
const fixture = (name: string) => readFileSync(new URL(`./fixtures/claude/${name}.txt`, import.meta.url), "utf8").trimEnd();
const before = fixture("long-path-before");
const submitted = fixture("long-path-submitted");

function screen(shown: string): DriverRuntime & { sent: string[] } {
  return {
    sent: [],
    async capture() { return shown; },
    async sleep() {},
    async sendKeys(_id, text) { this.sent.push(text); },
    async sendKey() {},
  };
}

// The shape of 17 failed launches (Claude Code 2.1.31x, 2026-10-22 to 11-01): the
// instruction sits unsent in the composer, which shows only its end (paths and
// hook output replaced).
const unsent = fixture("long-path-unsent");

describe("claude driver: an unsent instruction whose start scrolled out of the composer", () => {
  test("gets one Enter, then counts once work shows", async () => {
    const shown = [unsent, unsent, submitted];
    const runtime = { ...screen(unsent), async capture() { return shown.shift() ?? submitted; } };
    expect(await driver.afterTaskSubmitted("s", runtime, { beforeOutput: before })).toBe(true);
    expect(runtime.sent).toEqual([""]);
  });

  test("gets no Enter when the draft goes on past the last sentence, or work already shows", async () => {
    for (const shown of [
      unsent.replace("  the task file.", "  the task file. Also check the README."),
      unsent.replace("  ⏵⏵ bypass", "✢ Working… (3s · esc to interrupt)\n  ⏵⏵ bypass"),
    ]) {
      const runtime = screen(shown);
      await driver.afterTaskSubmitted("s", runtime, { beforeOutput: before });
      expect(runtime.sent).toEqual([]);
    }
  });
});

// Claude Code 2.1.332 (drift-check, 2026-12-10, paths replaced): a draft taller than the composer scrolls, the top
// rule reads "↑ 5 more", and no "❯" row is left on screen.
const scrolled = fixture("scrolled-unsent-2.1.332");

describe("claude driver: an unsent instruction in a scrolled composer (↑ N more)", () => {
  test("the fixture has no ❯ row, only the scroll marker and the instruction's end", () => {
    expect(scrolled).not.toMatch(/^❯/m);
    expect(scrolled).toMatch(/^─+ ↑ \d+ more/m);
  });

  test("gets one Enter, then counts once work shows", async () => {
    const shown = [scrolled, scrolled, submitted];
    const runtime = { ...screen(scrolled), async capture() { return shown.shift() ?? submitted; } };
    expect(await driver.afterTaskSubmitted("s", runtime, { beforeOutput: before })).toBe(true);
    expect(runtime.sent).toEqual([""]);
  });

  test("gets no Enter for someone else's draft, a working turn, or a numbered menu", async () => {
    for (const shown of [
      scrolled.replace("  the end of the task file.", "  the end of the task file. Then also fix the README."),
      scrolled.replace("  ⏵⏵ bypass", "✢ Working… (3s · esc to interrupt)\n  ⏵⏵ bypass"),
      scrolled.replace("  the end of the task file.", "  the end of the task file.\n  1. Yes"),
    ]) {
      const runtime = screen(shown);
      await driver.afterTaskSubmitted("s", runtime, { beforeOutput: before });
      expect(runtime.sent).toEqual([]);
    }
  });
});

describe("claude driver: a task whose ❯ row wrapped off the pane", () => {
  test("the fixture really has no ❯ task row, only the instruction's tail with work below it", () => {
    expect(submitted).not.toMatch(/^❯ Please read/m);
    expect(submitted).toMatch(/Tags: see the end of the\s+task file\./);
  });

  test("counts as a new turn and gets no extra Enter", async () => {
    const runtime = screen(submitted);
    expect(await driver.afterTaskSubmitted("s", runtime, { beforeOutput: before })).toBe(true);
    expect(runtime.sent).toEqual([]);
  });

  test("the same screen before and after is not a new turn", async () => {
    expect(await driver.afterTaskSubmitted("s", screen(submitted), { beforeOutput: submitted })).toBe(false);
  });

  test("the tail without work below it is not a new turn", async () => {
    const idle = submitted.replace(/^⏺ Read\n/m, "").replace(/^✻ .*\n/m, "");
    expect(await driver.afterTaskSubmitted("s", screen(idle), { beforeOutput: before })).toBe(false);
  });

  test("a re-sent identical instruction that pushed the old copy off is not confirmed by a spinner alone", async () => {
    const previous = submitted.replace(/^⏺ Read\n/m, "⏺ [AHELPA:DONE]\n").replace(/^✻ .*\n/m, "");
    expect(await driver.afterTaskSubmitted("s", screen(submitted), { beforeOutput: previous })).toBe(false);
  });

  test("a composer hint or a safety-check dialog below the work does not hide a real submission", async () => {
    const hint = submitted.replace(/^❯[^\S\n]*$/m, "❯ Try asking about this codebase");
    expect(await driver.afterTaskSubmitted("s", screen(hint), { beforeOutput: before })).toBe(true);
    const dialog = submitted.replace(/^❯[^\S\n]*$/m, " ⚠ Claude Code will automatically deny this request in 0:30\n   ❯ 1. Yes\n     2. No");
    expect(await driver.afterTaskSubmitted("s", screen(dialog), { beforeOutput: before })).toBe(true);
  });

  test("the instruction still in the composer as a draft is not a new turn, whatever is working above", async () => {
    const draft = submitted.replace(/^❯[^\S\n]*$/m, "❯ Please read and complete the task described in /x. Tags: see the end of the task file.");
    expect(await driver.afterTaskSubmitted("s", screen(draft), { beforeOutput: before.replace(/Tags: see[\s\S]*$/, "") })).toBe(false);
  });

  test("a startup ⏺ notice before the send does not count as work in progress", async () => {
    expect(before).toContain("⏺");
    const runtime = screen(before);
    expect(await driver.afterTaskSubmitted("s", runtime, { beforeOutput: before })).toBe(false);
  });

  test("the sentence wrapped mid-word still counts", async () => {
    const midWord = submitted.replace(/Tags: see the end of the\n  task file\./, "Tags: see the end of the ta\n  sk file.");
    expect(midWord).not.toBe(submitted);
    expect(await driver.afterTaskSubmitted("s", screen(midWord), { beforeOutput: before })).toBe(true);
  });

  test("an old turn's spinner above a follow-up still in the composer is not a new turn", async () => {
    const oldIdle = submitted.replace(/^✻ .*\n/m, "");
    const unsent = submitted.replace(/^❯[^\S\n]*$/m, "❯ continue with the next task");
    expect(unsent).not.toBe(submitted);
    const runtime = screen(unsent);
    expect(await driver.afterTaskSubmitted("s", runtime, { beforeOutput: oldIdle })).toBe(false);
  });
});

test("work only below the latest ❯ row is not evidence for a copy above it", async () => {
  const tail = "  help, output [AHELPA:NEED_HELP] on its own line. Tags: see the end of the\n  task file.\n";
  const shown = `${tail}❯ \n⏺ Read\n✻ Wrangling… (2s · ↓ 17 tokens)`;
  expect(await driver.afterTaskSubmitted("s", screen(shown), { beforeOutput: shown.slice(tail.length) })).toBe(false);
});
