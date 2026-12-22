#!/usr/bin/env bun
// Sort the screens that failed launches kept in <AHELPA_HOME>/launch-failures/ into known shapes, so a new kind of
// failure stands out from the ones already explained. Read-only.
//
//   bun run scripts/launch-failures.ts [--since YYYY-MM-DD] [--dir <path>] [--json]
//
// Each <id>.txt is the last screen; <id>.json (since 2026-12-10) has the error, phase and versions. A shape is
// matched on the screen alone, so older failures without a record are sorted too. Add a shape here when a new
// one is explained, with where it is handled; "unknown" is what to read next.
import { existsSync, readdirSync, readFileSync, statSync } from "fs";
import { join } from "path";
import { defaultRuntimeLayout } from "../src/runtime-layout";

interface Shape { harness: RegExp; name: string; test: (screen: string) => boolean; note: string }

const lastLine = (screen: string) => screen.trimEnd().split("\n").at(-1) ?? "";
// The instruction's last sentence inside the latest composer (from its "❯" row to the rule below it).
function unsentInstruction(screen: string): boolean {
  // Claude Code 2.1.332 scrolls a tall draft: the composer's top rule reads "↑ N more" and no "❯" row is left.
  const scrolled = [...screen.matchAll(/^─+[^\S\n]*↑[^\S\n]*\d+[^\S\n]+more\b.*$/gm)].at(-1)?.index;
  if (scrolled !== undefined && screen.slice(scrolled).split("\n").slice(1).join("\n").split(/\n─{3,}/)[0]
    .replace(/\s/g, "").includes("Tags:seetheendofthetaskfile.")) return true;
  const at = [...screen.matchAll(/^❯[^\S\n]\S.*$/gm)].at(-1)?.index;
  if (at === undefined) return false;
  const composer = screen.slice(at).split(/\n─{10,}/)[0];
  return composer.replace(/\s/g, "").includes("Tags:seetheendofthetaskfile.");
}
// agy and Vibe draw an empty "> " composer between rules; the launch failed with it on screen.
const readyAngleComposer = (screen: string) => /^>(?: Auto mode.*)?[ \t]*\n(?:[ \t]*\n)*─{10,}/m.test(screen.split("\n").slice(-8).join("\n"));
const SHAPES: Shape[] = [
  { harness: /^claude/, name: "folder trust", test: (s) => s.includes("Yes, I trust this folder"),
    note: "by design: trust the repository's main checkout once (skill item 13)" },
  { harness: /^claude/, name: "instruction unsent in composer", test: unsentInstruction,
    note: "Enter lost; the submit nudge covers it since 2026-12-10, the scrolled composer (↑ N more) too" },
  { harness: /^claude/, name: "still starting", test: (s) => /Claude Code is still starting/.test(s), note: "slow start under load" },
  { harness: /^claude/, name: "usage notice", test: (s) => /now using usage credits|usage limit/i.test(s), note: "account usage" },
  { harness: /^codex/, name: "hooks menu", test: (s) => /Hooks need review/.test(s) && /1\. Review hooks/.test(s),
    note: "Escape since 0.16x support; a failure here predates it or Escape was lost" },
  { harness: /^codex/, name: "hooks table", test: (s) => /t trust all\s*·\s*enter review\s*·\s*esc close\s*$/.test(lastLine(s)),
    note: "Escape since 2026-12-10" },
  { harness: /^codex/, name: "folder access", test: (s) => /Folder access/.test(s) && /Trust this folder\?/.test(s),
    note: "Enter pressed once; a screen still showing means Codex did not take it" },
  { harness: /^codex/, name: "sign-in", test: (s) => /offline_access|Sign in with ChatGPT/i.test(s), note: "Codex login" },
  { harness: /^codex/, name: "terminal input error", test: (s) => /timed out discarding buffered terminal input/.test(s), note: "Codex error at start" },
  { harness: /^codex/, name: "ready composer", test: (s) => /^› \S.*$/.test(lastLine(s)) && !/\d+\.\s/.test(lastLine(s)),
    note: "composer drawn, the task did not show as a turn" },
  { harness: /^devin/, name: "3000.17 echo", test: (s) => /^│ \S/m.test(s) && /v3000\.(1[7-9]|[2-9]\d)/.test(s),
    note: "read since 2026-12-10" },
  { harness: /^devin/, name: "3000.18 echo", test: (s) => /^┃ \S/m.test(s) && /v3000\.(1[89]|[2-9]\d)/.test(s),
    note: "read since 2026-12-22" },
  { harness: /^(gemini|mistral|deepseek)$/, name: "ready composer", test: readyAngleComposer,
    note: "composer drawn, the task did not show as a turn" },
  { harness: /^dsh$/, name: "removed helper", test: () => true, note: "dsh was removed on 2026-11-06" },
  { harness: /./, name: "blank", test: (s) => !s.trim(), note: "nothing drawn before the deadline" },
];

const args = process.argv.slice(2);
const flag = (name: string) => { const i = args.indexOf(name); return i < 0 ? undefined : args[i + 1]; };
const dir = flag("--dir") ?? join(defaultRuntimeLayout.ahelpaHomeDir(), "launch-failures");
const since = flag("--since");
if (!existsSync(dir)) { console.log(`no launch failures kept (${dir} does not exist)`); process.exit(0); }

interface Row { id: string; harness: string; day: string; shape: string; note: string; cliVersion?: string | null; error?: string; tail: string }
const rows: Row[] = [];
for (const file of readdirSync(dir).filter((f) => f.endsWith(".txt")).sort()) {
  const id = file.slice(0, -4);
  const path = join(dir, file);
  const screen = readFileSync(path, "utf8");
  const record = existsSync(join(dir, `${id}.json`)) ? JSON.parse(readFileSync(join(dir, `${id}.json`), "utf8")) : undefined;
  const day = (record?.failedAt ?? statSync(path).mtime.toISOString()).slice(0, 10);
  if (since && day < since) continue;
  const name = id.replace(/-[0-9a-f]{12}$/, "");
  const shape = SHAPES.find((s) => s.harness.test(name) && s.test(screen));
  const tail = screen.trimEnd().split("\n").filter((l) => l.trim()).slice(-3).map((l) => l.trim().slice(0, 70)).join(" | ");
  rows.push({ id, harness: name, day, shape: shape?.name ?? "unknown", note: shape?.note ?? "", cliVersion: record?.cliVersion, error: record?.error, tail });
}

if (args.includes("--json")) { console.log(JSON.stringify(rows, null, 2)); process.exit(0); }
const groups = new Map<string, Row[]>();
for (const row of rows) groups.set(`${row.harness}\t${row.shape}`, [...(groups.get(`${row.harness}\t${row.shape}`) ?? []), row]);
console.log(`${rows.length} failed launches in ${dir}${since ? ` since ${since}` : ""}\n`);
for (const [key, group] of [...groups].sort((a, b) => b[1].length - a[1].length)) {
  const [harness, shape] = key.split("\t");
  const days = group.map((r) => r.day).sort();
  const versions = [...new Set(group.map((r) => r.cliVersion).filter(Boolean))];
  console.log(`${String(group.length).padStart(3)}  ${harness.padEnd(12)} ${shape.padEnd(32)} ${days[0]}..${days.at(-1)}${versions.length ? `  cli ${versions.join(",")}` : ""}`);
  if (shape === "unknown") for (const r of group) console.log(`       ${r.id}  ${r.error ? r.error.slice(0, 90) : r.tail}`);
  else if (group[0].note) console.log(`       ${group[0].note}`);
}
