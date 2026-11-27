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
