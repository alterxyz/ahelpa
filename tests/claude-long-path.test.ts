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

  test("a re-sent identical instruction counts once a live spinner follows its latest copy", async () => {
    const previous = submitted.replace(/^⏺ Read\n/m, "⏺ [AHELPA:DONE]\n").replace(/^✻ .*\n/m, "");
    expect(await driver.afterTaskSubmitted("s", screen(submitted), { beforeOutput: previous })).toBe(true);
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
