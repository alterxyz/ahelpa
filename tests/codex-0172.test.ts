import { describe, expect, test } from "bun:test";
import { readFileSync } from "fs";
import { getDriver } from "../src/drivers/registry";
import type { DriverRuntime } from "../src/drivers/types";

// Codex 0.172.0 screens, captured live (paths replaced).
const fixture = (name: string) => readFileSync(new URL(`./fixtures/codex/${name}.txt`, import.meta.url), "utf8").trimEnd();
const driver = getDriver("codex");
const composer = "  >_ OpenAI Codex (v0.172.0)\n  permissions: YOLO mode\n› Ask Codex to do anything\n  ← for agents · ? for shortcuts";

// Shows `before` until the first key the driver sends, then `after`.
function screens(before: string, after: string): DriverRuntime & { sent: string[]; keys: string[] } {
  let shown = before;
  return {
    sent: [], keys: [],
    async capture() { return shown; },
    async sleep() {},
    async sendKeys(_id, text) { this.sent.push(text); shown = after; },
    async sendKey(_id, key) { this.keys.push(key); shown = after; },
  };
}

describe("Codex 0.172", () => {
  test.each(["folder-access-0172", "folder-access-120"])("launch accepts the one-time Folder access screen (%s)", async (name) => {
    const runtime = screens(fixture(name), composer);
    const notes = await driver.prepareForTask("s", runtime);
    expect(runtime.keys).toEqual(["Enter"]);
    expect(runtime.sent).toEqual([]);
    expect(notes?.codexTrust).toBeTruthy();
  });

  test("a task folded into a [Pasted Content N chars] draft gets the Enter that submits it", async () => {
    const submitted = `${composer.replace("› Ask Codex to do anything", "› Review the change\n  yyyy\n• Working (0s • esc to interrupt)\n› Ask Codex to do anything")}`;
    const runtime = screens(fixture("pasted-draft-0172"), submitted);
    expect(await driver.afterTaskSubmitted("s", runtime, { beforeOutput: composer })).toBe(true);
    expect(runtime.sent).toEqual([""]);
  });

  test("an ordinary composer gets no extra Enter", async () => {
    const runtime = screens(composer, composer);
    expect(await driver.afterTaskSubmitted("s", runtime, { beforeOutput: composer })).toBe(false);
    expect(runtime.sent).toEqual([]);
  });
});

describe("Codex 0.172 without scrollback", () => {
  test("a submitted task whose › row scrolled away counts once its last sentence has a reply below it", async () => {
    const runtime = screens(fixture("pasted-draft-0172"), fixture("submitted-scrolled-0172"));
    expect(await driver.afterTaskSubmitted("s", runtime, { beforeOutput: composer })).toBe(true);
    expect(runtime.sent).toEqual([""]);
  });

  test("the same sentence already on screen before the send is not a new turn", async () => {
    const scrolled = fixture("submitted-scrolled-0172");
    const runtime = screens(scrolled, scrolled);
    expect(await driver.afterTaskSubmitted("s", runtime, { beforeOutput: scrolled })).toBe(false);
  });

  test("the sentence without work below it is not a new turn", async () => {
    const idle = fixture("submitted-scrolled-0172").replace(/^• .*\n/gm, "");
    const runtime = screens(idle, idle);
    expect(await driver.afterTaskSubmitted("s", runtime, { beforeOutput: composer })).toBe(false);
  });
});

describe("Codex 0.172 follow-up turns (task/send after resume or needs_attention)", () => {
  const previous = "• Ran bun test\n  └ 12 pass\n• Explored\n  └ Read README.md\n";
  const draft = fixture("pasted-draft-0172").replace("› [Pasted Content", `${previous}› [Pasted Content`);

  test("a folded draft below the previous turn's work rows still gets its Enter", async () => {
    const runtime = screens(draft, fixture("submitted-scrolled-0172"));
    expect(await driver.afterTaskSubmitted("s", runtime, { beforeOutput: `${previous}${composer}` })).toBe(true);
    expect(runtime.sent).toEqual([""]);
  });

  test("a re-sent identical instruction that pushed the old copy off is not confirmed by a spinner alone", async () => {
    const tail = "  help, output [AHELPA:NEED_HELP] on its own line. Tags: see the end of the\n  task file.\n";
    const before = `${tail}• [AHELPA:DONE]\n${composer}`;
    const runtime = screens(fixture("submitted-scrolled-0172"), fixture("submitted-scrolled-0172"));
    expect(await driver.afterTaskSubmitted("s", runtime, { beforeOutput: before })).toBe(false);
  });

  test("work rows above an unsent unfolded draft are not a new turn", async () => {
    const tail = "  Tags: see the end of the task file.\n";
    const unsent = `${tail}${previous}› Please read and complete the task described in /x. Tags: see the end of the task file.`;
    const runtime = screens(unsent, unsent);
    expect(await driver.afterTaskSubmitted("s", runtime, { beforeOutput: `${tail}${previous}${composer}` })).toBe(false);
  });

  test("a placeholder row above a later composer is history, not a draft", async () => {
    const history = `› [Pasted Content 1200 chars]\n${previous}${composer}`;
    const runtime = screens(history, history);
    expect(await driver.afterTaskSubmitted("s", runtime, { beforeOutput: history })).toBe(false);
    expect(runtime.sent).toEqual([]);
  });
});

describe("Codex 0.172 turn evidence is bounded by the latest › row", () => {
  const submitted = fixture("submitted-scrolled-0172");

  test("the composer's placeholder (its hint) below the work does not hide a real submission", async () => {
    expect(submitted).toMatch(/^› Ask Codex to do anything$/m);
    expect(await driver.afterTaskSubmitted("s", screens(submitted, submitted), { beforeOutput: composer })).toBe(true);
  });

  test("an approval dialog in place of the composer does not hide a real submission", async () => {
    const dialog = submitted.replace(/^› Ask Codex to do anything$/m, "  Would you like to run the following command?\n› 1. Yes, proceed\n  2. No, and tell Codex what to do differently");
    expect(dialog).not.toBe(submitted);
    expect(await driver.afterTaskSubmitted("s", screens(dialog, dialog), { beforeOutput: composer })).toBe(true);
  });

  test("the instruction still in the composer as a draft is not a new turn, whatever is working above", async () => {
    const draft = submitted.replace(/^› Ask Codex to do anything$/m, "› Please read and complete the task described in /x. Tags: see the end of the task file.");
    const runtime = screens(draft, draft);
    expect(await driver.afterTaskSubmitted("s", runtime, { beforeOutput: composer })).toBe(false);
  });

  test("the sentence wrapped mid-word still counts", async () => {
    const midWord = submitted.replace(/Tags: see the end of the\n  task file\./, "Tags: see the end of the ta\n  sk file.");
    expect(midWord).not.toBe(submitted);
    expect(await driver.afterTaskSubmitted("s", screens(midWord, midWord), { beforeOutput: composer })).toBe(true);
  });
});

test("work only below the latest › row is not evidence for a copy above it", async () => {
  const tail = "  help, output [AHELPA:NEED_HELP] on its own line. Tags: see the end of the\n  task file.\n";
  const shown = `${tail}› Ask Codex to do anything\n• Ran bun test\n• Working (1s • esc to interrupt)`;
  expect(await driver.afterTaskSubmitted("s", screens(shown, shown), { beforeOutput: shown.slice(tail.length) })).toBe(false);
});
