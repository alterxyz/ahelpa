import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { checkGrokReadiness, grokDriver as driver } from "../src/drivers/grok";
import { getDriver } from "../src/drivers/registry";
import { resolveLaunchProfile } from "../src/launch-profiles";
import type { DriverRuntime } from "../src/drivers/types";

const roots: string[] = [];
function root() { const path = mkdtempSync(join(realpathSync(tmpdir()), "grok-driver-test-")); roots.push(path); return path; }
afterEach(() => { for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true }); });
function runtime(screens: string[]): DriverRuntime & { sent: string[]; captures: number } {
  return { sent: [], captures: 0, async capture() { return screens[Math.min(this.captures++, screens.length - 1)]; },
    async sleep() {}, async sendKey(_id, key) { this.sent.push(key); }, async sendKeys(_id, text) { this.sent.push(text); } };
}

// Screens as Grok Build 1.0.112 draws them with --minimal in an 80x24 tmux pane (2026-12-18 spike).
const box = "─".repeat(78);
const banner = `Starting your session…\n╭${box}╮\n│${" ".repeat(34)}⠀⠀⠀⣀⣤⣤⣀⠀⠀⡠${" ".repeat(34)}│\n│ Grok Build  1.0.112${" ".repeat(58)}│\n│ Model · Grok 4.7${" ".repeat(61)}│\n╰${box}╯\nHooks loaded with 17 errors. See /hooks or grok inspect.\n`;
const footer = (label = "Grok 4.7 (high)") => `${label} · always-approve · 41k / 256k (16%) · ctrl+o transcript`;
const idle = (label?: string) => `minimal · /help\n❯\n${footer(label)}`;
const busy = (status = "⠦ Wait 25 seconds as the task requires… 1.4s                         6.0s ⇣41.0k") => `${status}\n❯\n${footer()}`;
// The echo wraps at 80 columns; this width leaves [AHELPA:DONE] alone on a wrapped line.
const turn = (task = "a") => `\n❯ Please read and complete the task described in /tmp/runtime/task-${task}.md. Use\n  /tmp/r as your result directory. When you are finished, output\n  [AHELPA:DONE]\n  on its own line. If you are stuck, output [AHELPA:NEED_HELP] on its own line.\n\n`;
const work = (task = "a") => `I'll read the task file first and do exactly what it asks.\n◆ Read task-${task}.md\n◆ Thought for 0.7s\n┃ The task is clear. I will finish with the done marker alone on its line:\n┃ [AHELPA:DONE] only after the summary is written.\n`;
const answered = (task = "a", signal = "[AHELPA:DONE]") => `${turn(task)}${work(task)}◆ Wrote summary.md\nWrote the summary.\n${signal}\nWorked for 33s\n`;
const ready = banner + idle();
const working = (task = "a") => `${banner}${turn(task)}${work(task)}${busy()}`;
const done = (task = "a") => banner + answered(task) + idle();
const exitScreen = `${banner}${answered()}minimal · /help\n❯ /exit\n${"─".repeat(80)}\n❯ /exit Quit the application\n ↑/↓ navigate · enter confirm · esc cancel\n\nResume this session with:\n  grok --minimal --resume 01a28b6b-4712-7d03-b7b1-87eb693d7167\nbash-3.2$`;

test("grok is registered with the Grok 4.7 high default", () => {
  expect(getDriver("grok-build")).toBe(getDriver("grok"));
  expect(resolveLaunchProfile(driver, {})).toEqual({ role: "worker", model: "grok-4.7", effort: "high" });
  expect(resolveLaunchProfile(driver, { role: "reviewer" })).toEqual({ role: "reviewer", model: "grok-4.7", effort: "high" });
  expect(() => resolveLaunchProfile(driver, { role: "advisor" })).toThrow('does not support role "advisor"');
});

test("grok runs its minimal TUI with approvals on, no updater, a window service of its own and run-only trust", () => {
  const command = driver.buildLaunchCommand({ cwd: "/tmp/project's files", model: "grok-4.7-build-fast", effort: "low" });
  expect(command).toBe(`cd '/tmp/project'\\''s files' && GROK_DISABLE_AUTOUPDATER=1 GROK_SHARED_DAEMON=0 GROK_FOLDER_TRUST=0 GROK_CONFIG='{"models":{"default":"grok-4.7-build-fast","default_reasoning_effort":"low"}}' grok --minimal --always-approve`);
  // --model and --reasoning-effort would save the choice as the user's default; --trust would save trust.
  expect(command).not.toContain("--model");
  expect(command).not.toContain("--reasoning-effort");
  expect(command).not.toContain("--trust");
  expect(driver.buildLaunchCommand({ cwd: "/tmp/project" })).toBe("cd '/tmp/project' && GROK_DISABLE_AUTOUPDATER=1 GROK_SHARED_DAEMON=0 GROK_FOLDER_TRUST=0 grok --minimal --always-approve");
  expect(driver.buildResumeCommand!({ cwd: "/tmp/project", resumeId: "01a28b6b-4712-7d03-b7b1-87eb693d7167", model: "grok-4.7", effort: "high" }))
    .toEndWith(`GROK_CONFIG='{"models":{"default":"grok-4.7","default_reasoning_effort":"high"}}' grok --minimal --always-approve --resume '01a28b6b-4712-7d03-b7b1-87eb693d7167'`);
  expect(() => driver.buildResumeCommand!({ cwd: "/tmp/project", resumeId: "01a28b6b" })).toThrow("native session UUID");
});

test("grok validates the model and effort before launch", () => {
  const launch = (opts: object) => driver.buildLaunchCommand({ cwd: "/tmp/project", ...opts });
  expect(() => launch({ safe: true })).toThrow("--safe is not supported");
  expect(() => launch({ model: "grok 4" })).toThrow("grok models");
  expect(() => launch({ model: "grok-9-nope" })).toThrow("not a model grok lists here");
  expect(() => launch({ model: "grok-4.7", effort: "max" })).toThrow("low, medium, high, xhigh");
  expect(() => launch({ model: "grok-4.5", effort: "xhigh" })).toThrow("grok-4.5 accepts --effort low, medium, high");
  expect(launch({ effort: "medium" })).toContain(`GROK_CONFIG='{"models":{"default_reasoning_effort":"medium"}}'`);
});

test("grok takes a model it does not know from grok's own model cache", () => {
  const home = root();
  writeFileSync(join(home, "models_cache.json"), JSON.stringify({ models: { "grok-5": { info: { id: "grok-5", name: "Grok 5" } } } }));
  const saved = process.env.GROK_HOME;
  process.env.GROK_HOME = home;
  try {
    expect(driver.buildLaunchCommand({ cwd: "/tmp/project", model: "grok-5" })).toContain(`"default":"grok-5"`);
    expect(() => driver.buildLaunchCommand({ cwd: "/tmp/project", model: "grok-6" })).toThrow("not a model grok lists here");
  } finally {
    if (saved === undefined) delete process.env.GROK_HOME; else process.env.GROK_HOME = saved;
  }
});

test("grok settles only on a signal written after the latest echo, with nothing working", () => {
  // The echo names both signals, one wrapped alone onto its own line; neither counts, nor does the thinking.
  expect(driver.detectStatus(working())).toBe("running");
  expect(driver.detectStatus(banner + turn() + work() + idle())).toBe("running");
  expect(driver.detectOutcome(done())).toEqual({ status: "idle", needHelpTags: null });
  expect(driver.detectOutcome(banner + answered("a", "[AHELPA:NEED_HELP:input,review]") + idle()))
    .toEqual({ status: "error", needHelpTags: ["input", "review"] });
  // Still working after the signal.
  expect(driver.detectStatus(banner + answered() + busy("⠸ Thinking… 5.9s                                                      14s ⇣42.2k"))).toBe("running");
  // A follow-up or resumed turn: the earlier signal belongs to the earlier turn.
  expect(driver.detectStatus(banner + answered("a") + turn("b") + work("b") + busy())).toBe("running");
  const unsignalled = banner + answered("a") + turn("b") + "Finished without the signal.\nWorked for 4s\n" + idle();
  expect(driver.detectStatus(unsignalled)).toBe("running");
  expect(driver.detectActivity(unsignalled)).toBe("idle");
  expect(driver.acceptsInput!(unsignalled)).toBe(true);
  // A capture that starts inside a long echo keeps its wrapped rest out of the turn.
  expect(driver.detectStatus(`  [AHELPA:DONE]\n  on its own line.\n\n${work()}${idle()}`)).toBe("running");
  expect(driver.detectStatus(`  on its own line.\n\n${work()}[AHELPA:DONE]\nWorked for 2s\n${idle()}`)).toBe("idle");
  // A slash command is no turn: the signal before it still settles the turn.
  expect(driver.detectStatus(`${banner}${answered()}\n❯ /hooks-list\n\nLoaded hooks (11):\nWorked for 0.0s\n${idle()}`)).toBe("idle");
});

test("grok reads work, menus, drafts and the shell from the screen", () => {
  expect(driver.detectActivity(working())).toBe("working");
  expect(driver.acceptsInput!(working())).toBe(false);
  expect(driver.acceptsInput!(ready)).toBe(true);
  expect(driver.detectActivity(`${banner}${turn()}⠧ Waiting for response… 0.8s                                         3.0s ⇣40.7k\n❯\n${footer()}`)).toBe("working");
  // Typed but not submitted text is a draft, also when it wraps.
  expect(driver.acceptsInput!(`${banner}minimal · /help\n❯ Draft text not sent yet\n${footer()}`)).toBe(false);
  expect(driver.acceptsInput!(`${banner}minimal · /help\n❯ a draft that is long enough to wrap onto\n  a second line\n${footer()}`)).toBe(false);
  // The slash menu replaces the footer.
  const menu = `${banner}${answered()}minimal · /help\n❯ /exit\n${"─".repeat(80)}\n❯ /exit Quit the application\n ↑/↓ navigate · enter confirm · esc cancel`;
  expect(driver.acceptsInput!(menu)).toBe(false);
  expect(driver.detectActivity(menu)).toBe("idle");
  // Shell after the TUI left, or below the last frame of one that died: nothing is live.
  expect(driver.acceptsInput!(exitScreen)).toBe(false);
  expect(driver.detectActivity(exitScreen)).toBe("idle");
  expect(driver.acceptsInput!(`${ready}\nbash-3.2$`)).toBe(false);
  expect(driver.detectActivity(`${working()}\nKilled: 9\nbash-3.2$`)).toBe("idle");
  expect(driver.detectStatus(`${done()}\nKilled: 9\nbash-3.2$`)).toBe("idle");
  // A dialog under the footer is no composer, and the new echo above it is no composer either:
  // the earlier turn's signal must not settle the new turn.
  const question = `${banner}${answered("a")}${turn("b")}Which color should I use?\n  1 red\n  2 blue\n${footer()}`;
  expect(driver.detectStatus(question)).toBe("running");
  expect(driver.acceptsInput!(question)).toBe(false);
  // A person who switched the permission mode changed the footer: no longer the helper's composer.
  expect(driver.acceptsInput!(`${banner}minimal · /help\n❯\nGrok 4.7 (high) · plan · 41k / 256k (16%) · ctrl+o transcript`)).toBe(false);
});

test("grok names its folder trust question and never answers it", async () => {
  const trust = `${banner}\n          Do you trust the contents of this directory?\n          /tmp/project\n          Yes, proceed                 y\n          No, quit                     n`;
  expect(driver.trustPrompt!(trust)).toBe("grok's folder trust question");
  expect(driver.trustPrompt!(ready)).toBeUndefined();
  const io = runtime([trust]);
  await expect(driver.prepareForTask("test", io)).rejects.toThrow("folder trust");
  expect(io.sent).toEqual([]);
});

test("grok submission needs a turn that left the composer", async () => {
  expect(await driver.afterTaskSubmitted("test", runtime([working()]), { beforeOutput: ready })).toBe(true);
  const draft = `${banner}minimal · /help\n❯ Please read and complete the task described in\n${footer()}`;
  expect(await driver.afterTaskSubmitted("test", runtime([draft]), { beforeOutput: ready })).toBe(false);
  const before = done();
  expect(await driver.afterTaskSubmitted("test", runtime([before]), { beforeOutput: before })).toBe(false);
  expect(await driver.afterTaskSubmitted("test", runtime([banner + answered("a") + turn("b") + work("b") + busy()]), { beforeOutput: before })).toBe(true);
  const quick = banner + answered("a") + answered("b") + idle();
  expect(await driver.afterTaskSubmitted("test", runtime([quick]), { beforeOutput: before })).toBe(true);
  expect(await driver.afterTaskSubmitted("test", runtime([working()]))).toBe(true);
});

test("grok startup is bounded, checks the applied model, and reports start errors", async () => {
  await driver.prepareForTask("test", runtime(["", "Starting your session…", ready]));
  // The model and effort are checked against the footer: an unknown model falls back without a word.
  driver.buildLaunchCommand({ cwd: "/tmp/project", sessionId: "grok-000000000001", model: "grok-4.7-build-fast", effort: "low" });
  await driver.prepareForTask("grok-000000000001", runtime([banner + idle("Grok 4.7 Fast (low)")]));
  driver.buildLaunchCommand({ cwd: "/tmp/project", sessionId: "grok-000000000002", model: "grok-4.6", effort: "low" });
  await expect(driver.prepareForTask("grok-000000000002", runtime([ready])))
    .rejects.toThrow("started with Grok 4.7 (high) instead of the requested grok-4.6 / low");
  // Without a request, any model is accepted.
  await driver.prepareForTask("grok-000000000003", runtime([banner + idle("Grok 4.6 (medium)")]));
  const unknown = "Error: No saved copy of session 01a28b6b-0000-7d03-b7b1-87eb693d7167 was found r\nemotely. Check the id, or run `grok --resume` to pick a session.\nbash-3.2$";
  await expect(driver.prepareForResume!("test", runtime([unknown])))
    .rejects.toThrow("did not start: No saved copy of session 01a28b6b-0000-7d03-b7b1-87eb693d7167 was found remotely. Check the id");
  const signIn = runtime(["To sign in, open this URL in your browser:\n\n  https://accounts.x.ai/oauth2/device?user_code=ABCD-EFGH\n\nWaiting for authorization..."]);
  await expect(driver.prepareForTask("test", signIn)).rejects.toThrow("grok login");
  expect(signIn.captures).toBe(120);
  expect(signIn.sent).toEqual([]);
});

test("grok resume needs the old conversation on screen and reads the UUID printed on exit", async () => {
  await driver.prepareForResume!("test", runtime([done(), done()]));
  await expect(driver.prepareForResume!("test", runtime([ready, ready]))).rejects.toThrow("no earlier turn is on screen");
  expect(driver.resumeTokenAvailableAfterSubmit).toBe(false);
  expect(driver.extractResumeToken!(done())).toBeNull();
  expect(driver.extractResumeToken!(exitScreen)).toBe("01a28b6b-4712-7d03-b7b1-87eb693d7167");
  expect(driver.interrupt!.key).toBe("C-c");
  expect(driver.interrupt!.stopped.test("◆ Ran sleep 120\n\n  Cancelled\nTurn cancelled by user in 12s.")).toBe(true);
  await expect(driver.switchModel("test", runtime([]), { model: "grok-4.6" })).rejects.toThrow("not supported");
  const io = runtime([]); await driver.gracefulExit("test", io); expect(io.sent).toEqual(["/exit"]);
});

// Cases from the independent review (2026-12-18), each a screen the first version misread.
test("grok review cases: path-first follow-ups, drafts in dead frames, status lines, wrapped footers", async () => {
  // A follow-up that starts with a path is a turn; only a command-shaped line is a slash command.
  const pathFirst = `${banner}${answered("a")}\n❯ /Users/x/notes.md has the next step, do it\n\nFinished without the signal.\nWorked for 4s\n${idle()}`;
  expect(driver.detectStatus(pathFirst)).toBe("running");
  expect(await driver.afterTaskSubmitted("test", runtime([pathFirst]), { beforeOutput: done() })).toBe(true);
  expect(driver.detectStatus(`${banner}${answered()}\n❯ /model grok-4.6\n\nSwitched to Grok 4.6\n${idle()}`)).toBe("idle");
  // A draft in a frame that is no longer live is not a submitted turn, and does not hide the finished turn's signal.
  const picker = `${banner}${answered()}minimal · /help\n❯ look at @types/node and fix it\n${"─".repeat(80)}\n❯ node_modules/@types/node\n ↑/↓ navigate · enter confirm · esc cancel`;
  expect(await driver.afterTaskSubmitted("test", runtime([picker]), { beforeOutput: done() })).toBe(false);
  expect(driver.detectStatus(`${banner}${answered()}minimal · /help\n❯ a draft never sent\n${footer()}\nbash-3.2$`)).toBe("idle");
  // The status line is the nearest line above the composer; a line that is no status stays in the transcript.
  expect(driver.detectActivity(`${banner}${turn()}${busy().replace("\n❯", "\n\n❯")}`)).toBe("working");
  expect(driver.detectStatus(`${banner}${turn()}Wrote the summary.\n[AHELPA:DONE]\n❯\n${footer()}`)).toBe("idle");
  // A footer longer than the pane continues on the next line.
  const wrapped = `${banner}minimal · /help\n❯\nGrok 5 Experimental Preview Model (high) · always-approve · 141k / 256k (55%) · ct\nrl+o transcript`;
  expect(driver.acceptsInput!(wrapped)).toBe(true);
  expect(driver.detectActivity(`${banner}${turn()}⠦ Thinking… 1s\n❯\nGrok 5 Experimental Preview Model (high) · always-approve · 141k / 256k (55%) · ct\nrl+o transcript`)).toBe("working");
});

test("grok review cases: start errors, trust quotes, exit hints, efforts and the resume replay", async () => {
  // An "Error:" line in a replayed transcript is the conversation's, not grok's.
  const replay = `${banner}${turn()}The log says:\nError: ENOENT: no such file\n`;
  await driver.prepareForResume!("test", runtime([replay, done(), done()]));
  // A transcript that quotes the trust question is no trust screen.
  expect(driver.trustPrompt!(`${banner}${turn()}It asked "Do you trust the contents of this directory?" before.\n${"x\n".repeat(20)}❯ /exit\n${"─".repeat(80)}\n ↑/↓ navigate · enter confirm · esc cancel`)).toBeUndefined();
  // Only the exit hint names the resume UUID, not an echo that quotes the same command.
  const quoted = `${banner}\n❯ Please run\n  grok --minimal --resume 11111111-1111-4111-8111-111111111111\n\nDone.\n[AHELPA:DONE]\nWorked for 2s\n${idle()}`;
  expect(driver.extractResumeToken!(quoted)).toBeNull();
  expect(driver.extractResumeToken!(quoted.replace(idle(), "") + exitScreen.slice(exitScreen.indexOf("minimal · /help\n❯ /exit")))).toBe("01a28b6b-4712-7d03-b7b1-87eb693d7167");
  // A model without reasoning efforts shows none in the footer; its label still has to match.
  const home = root();
  writeFileSync(join(home, "models_cache.json"), JSON.stringify({ models: { "grok-code": { info: { id: "grok-code", name: "Grok Code" } } } }));
  const saved = process.env.GROK_HOME;
  process.env.GROK_HOME = home;
  try {
    driver.buildLaunchCommand({ cwd: "/tmp/project", sessionId: "grok-000000000004", model: "grok-code", effort: "high" });
    await driver.prepareForTask("grok-000000000004", runtime([`${banner}minimal · /help\n❯\nGrok Code · always-approve · 1.3k / 256k (1%) · ctrl+o transcript`]));
    driver.buildLaunchCommand({ cwd: "/tmp/project", sessionId: "grok-000000000005", model: "grok-code", effort: "high" });
    await expect(driver.prepareForTask("grok-000000000005", runtime([ready]))).rejects.toThrow("instead of the requested grok-code / high");
  } finally {
    if (saved === undefined) delete process.env.GROK_HOME; else process.env.GROK_HOME = saved;
  }
  // The replay may still be drawing when the composer appears.
  await driver.prepareForResume!("test", runtime([ready, ready, done()]));
});

test("grok doctor reads the version from the install path without executing grok", () => {
  const home = root();
  const downloads = join(home, ".grok/downloads");
  mkdirSync(downloads, { recursive: true });
  const binary = join(downloads, "grok-1.0.116-macos-aarch64");
  writeFileSync(binary, `#!/bin/sh\nprintf executed > "${home}/executed-marker"\n`);
  chmodSync(binary, 0o755);
  mkdirSync(join(home, ".grok/bin")); symlinkSync(binary, join(home, ".grok/bin/grok"));
  mkdirSync(join(home, "bin")); symlinkSync(join(home, ".grok/bin/grok"), join(home, "bin/grok"));
  const unsigned = checkGrokReadiness(home, { homeDir: home, env: { PATH: join(home, "bin") } });
  expect(unsigned.version).toBe("1.0.116");
  expect(unsigned.locally_ready).toBe("unknown");
  expect(unsigned.reasons.join(" ")).toContain("grok login");
  writeFileSync(join(home, ".grok/auth.json"), "{}");
  const signed = checkGrokReadiness(home, { homeDir: home, env: { PATH: join(home, "bin") } });
  expect(signed.locally_ready).toBe(true);
  // GROK_HOME moves the sign-in.
  const moved = checkGrokReadiness(home, { homeDir: home, env: { PATH: join(home, "bin"), GROK_HOME: join(home, "elsewhere") } });
  expect(moved.locally_ready).toBe("unknown");
  expect(existsSync(join(home, "executed-marker"))).toBe(false);
  // Linux release names carry more segments; a prerelease keeps its tag.
  for (const [file, version] of [["grok-1.0.116-linux-x86_64-musl", "1.0.116"], ["grok-1.0.151-alpha.2-linux-aarch64", "1.0.151-alpha.2"]]) {
    writeFileSync(join(downloads, file), ""); chmodSync(join(downloads, file), 0o755);
    rmSync(join(home, ".grok/bin/grok")); symlinkSync(join(downloads, file), join(home, ".grok/bin/grok"));
    expect(checkGrokReadiness(home, { homeDir: home, env: { PATH: join(home, "bin") } }).version).toBe(version);
  }
});
