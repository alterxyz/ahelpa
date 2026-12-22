#!/usr/bin/env bun
// Weekly read-only look: which helper CLIs are behind their newest release, and which model ids are new.
// Claude Code and Vibe have no command that lists models: for them only the models.dev lines speak, and
// scripts/drift-check.ts shows a default they no longer know.
// Installs nothing, launches no helper, sends no prompt. A failed source is one line, never "no change".
//   bun run scripts/upstream-check.ts [--json] [--save]
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "fs";
import { homedir } from "os";
import { dirname, join } from "path";
import { HELPER_NAMES } from "../src/drivers/registry";
import { defaultRuntimeLayout } from "../src/runtime-layout";

const QUIET = {
  AGY_CLI_DISABLE_AUTO_UPDATE: "true", GROK_DISABLE_AUTOUPDATER: "1", VIBE_ENABLE_AUTO_UPDATE: "false",
  VIBE_ENABLE_UPDATE_CHECKS: "false", KIMI_CODE_NO_AUTO_UPDATE: "1", DISABLE_AUTOUPDATER: "1",
};
const TIMEOUT = 30_000;
export const MODELS_DEV_PROVIDERS = ["anthropic", "openai", "google", "mistral", "deepseek", "moonshotai", "zai", "minimax", "xai"] as const;
const EFFORT = /-(?:low|medium|high|xhigh)$/;
const DEVIN_NOTE = "run `devin update` to check";
const AGY_NOTE = "run `agy update` to check";
const HARNESS = [
  { name: "claude", update: "claude update", kind: "npm", pkg: "@anthropic-ai/claude-code" },
  { name: "codex", update: "codex update", kind: "npm", pkg: "@openai/codex" },
  { name: "pi", update: "pi update --self", kind: "npm", pkg: "@earendil-works/pi-coding-agent" },
  { name: "kimi", update: "kimi update -y", kind: "npm", pkg: "@moonshot-ai/kimi-code" },
  { name: "vibe", update: "uv tool upgrade mistral-vibe", kind: "pypi", pkg: "mistral-vibe" },
  { name: "grok", update: "grok update", kind: "grok", pkg: "" },
  { name: "agy", update: "agy update", kind: "agy", pkg: "" },
  { name: "devin", update: "devin update", kind: "none", pkg: "" },
] as const;

export interface HarnessRow { name: string; installed: string | null; latest: string | null; status: "behind" | "current" | "unknown" | "not installed"; update: string; note: string | null }
export interface CatalogNote { helper: string; kind: "BROKEN DEFAULT" | "listed, not in the catalog" | "in the catalog, no longer listed"; model: string }
export interface Report {
  harnesses: HarnessRow[]; snapshot: string | null; codexFetchedAt: string | null;
  errors: { source: string; reason: string }[]; changes: { source: string; fresh: string[]; gone: string[] }[];
  recent: { source: string; id: string; date: string }[]; catalog: CatalogNote[]; unchecked: string[];
}
export interface Snapshot { savedAt: string; sources: Record<string, string[]> }
type Got = { text: string } | { missing: true } | { error: string };
type Ids = { ids: string[] } | { error: string };
type JsonGot = { value: unknown } | { error: string };

export function parseVersion(text: string): string | null { return text.match(/\d+\.\d+\.\d+/)?.[0] ?? null; }
export function compareVersions(a: string, b: string): number {
  const nums = (value: string) => (value.match(/\d+/g) ?? []).map(Number);
  const left = nums(a), right = nums(b);
  for (let i = 0; i < Math.max(left.length, right.length); i++) { const diff = (left[i] ?? 0) - (right[i] ?? 0); if (diff) return diff > 0 ? 1 : -1; }
  return 0;
}
export function versionStatus(installed: string | null, latest: string | null): HarnessRow["status"] {
  if (!installed || !latest) return "unknown";
  return compareVersions(installed, latest) < 0 ? "behind" : "current";
}
function ids(text: string, pattern: RegExp): string[] {
  return text.split("\n").flatMap((line) => { const id = pattern.exec(line)?.[1]; return id ? [id] : []; });
}
export function parseAgyModels(text: string): string[] {
  const found = new Set<string>();
  for (const line of text.split("\n")) { const tab = line.indexOf("\t"); if (tab > 0) found.add(line.slice(0, tab).replace(EFFORT, "")); }
  found.delete("");
  return [...found];
}
export function parseDevinFamilies(text: string): string[] { return ids(text, /^\S.* \(([a-z][\w.-]*)\)\r?$/); }
export function parseGrokModels(text: string): string[] { return ids(text, /^ {2}[*-] (\S+)/); }
export function parsePiModels(text: string): string[] {
  return text.split("\n").flatMap((line) => { const match = /^(\S+)\s+(\S+)/.exec(line); return match && match[1] !== "provider" ? [`${match[1]}/${match[2]}`] : []; });
}
export function parseCodexCache(raw: string): { fetchedAt: string | null; ids: string[] } {
  const data = JSON.parse(raw) as { fetched_at?: unknown; models?: { slug?: unknown; visibility?: unknown }[] };
  return { fetchedAt: typeof data.fetched_at === "string" ? data.fetched_at : null, ids: (data.models ?? []).flatMap((model) => model.visibility === "list" && typeof model.slug === "string" ? [model.slug] : []) };
}
export function parseNpmVersion(data: unknown): string | null { const version = (data as { version?: unknown } | null)?.version; return typeof version === "string" ? version : null; }
export function parsePypiVersion(data: unknown): string | null { const version = (data as { info?: { version?: unknown } } | null)?.info?.version; return typeof version === "string" ? version : null; }
export function parseGrokLatest(text: string): string | null { const version = (JSON.parse(text) as { latestVersion?: unknown }).latestVersion; return typeof version === "string" ? version : null; }
export function parseOpenCodeIds(data: unknown): string[] {
  const rows = (data as { data?: { id?: unknown }[] } | null)?.data;
  if (!Array.isArray(rows)) throw new Error("unexpected shape");
  return rows.flatMap((row) => typeof row.id === "string" ? [row.id] : []);
}
export function parseAgyChangelog(text: string): string[] { return [...text.matchAll(/^(\d+\.\d+\.\d+):/gm)].map((match) => match[1]); }
// A changelog that names only the installed build describes that binary, not the newest release.
export function agyLatest(versions: string[], installed: string | null): string | null {
  if (!versions.length || (installed !== null && versions.every((version) => version === installed))) return null;
  return versions[0];
}
export function shiftDate(iso: string, days: number): string {
  const [year, month, day] = iso.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day) + days * 86_400_000).toISOString().slice(0, 10);
}
export function recentModels(api: unknown, today: string, days = 60): { source: string; id: string; date: string }[] {
  const root = (api && typeof api === "object" ? api : {}) as Record<string, { models?: unknown }>;
  const cutoff = shiftDate(today, -days);
  const rows: { source: string; id: string; date: string }[] = [];
  for (const source of MODELS_DEV_PROVIDERS) {
    const models = root[source]?.models;
    if (!models || typeof models !== "object") continue;
    for (const [id, meta] of Object.entries(models as Record<string, { release_date?: unknown }>)) {
      const date = meta?.release_date;
      if (typeof date === "string" && date >= cutoff && date <= today) rows.push({ source, id, date });
    }
  }
  return rows.sort((a, b) => a.source.localeCompare(b.source) || b.date.localeCompare(a.date) || a.id.localeCompare(b.id));
}
export function modelDelta(previous: string[] | undefined, current: string[] | null, reportGone: boolean): { fresh: string[]; gone: string[] } | null {
  if (current === null) return null;
  if (!Array.isArray(previous)) return { fresh: [], gone: [] };
  const before = new Set(previous), after = new Set(current);
  return { fresh: [...after].filter((id) => !before.has(id)).sort(), gone: reportGone ? [...before].filter((id) => !after.has(id)).sort() : [] };
}
// models.dev only stores the 60-day window, so an id leaving that window is not a removal.
export function sourceDelta(source: string, previous: string[] | undefined, current: string[] | null) {
  return modelDelta(previous, current, !source.startsWith("models.dev/"));
}
export const dotsToDashes = (id: string) => id.replaceAll(".", "-");
export function catalogDiff(catalog: readonly string[], listed: readonly string[], map: (id: string) => string = (id) => id) {
  const have = new Set(catalog.map(map)), live = new Set(listed.map(map));
  return { listedNotCatalog: [...live].filter((id) => !have.has(id)).sort(), catalogNotListed: [...have].filter((id) => !live.has(id)).sort() };
}
export function missingModels(helpers: { name: string; defaults: string[]; catalog: string[] }[], listed: ReadonlySet<string>): CatalogNote[] {
  const notes: CatalogNote[] = [];
  for (const helper of helpers) for (const model of helper.defaults) if (!listed.has(model)) notes.push({ helper: helper.name, kind: "BROKEN DEFAULT", model });
  for (const helper of helpers) { const defaults = new Set(helper.defaults); for (const model of helper.catalog) if (!listed.has(model) && !defaults.has(model)) notes.push({ helper: helper.name, kind: "in the catalog, no longer listed", model }); }
  return notes;
}
export function mergeSnapshot(prev: Snapshot | null, read: Record<string, string[] | null>, savedAt: string): Snapshot {
  const sources: Record<string, string[]> = {};
  for (const [key, value] of Object.entries(prev?.sources ?? {})) if (Array.isArray(value)) sources[key] = value.filter((id) => typeof id === "string");
  for (const [key, value] of Object.entries(read)) if (value) sources[key] = value;
  return { savedAt, sources };
}
export function publicReason(err: unknown): string {
  if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) return "timed out";
  const one = (err instanceof Error ? err.message : String(err)).split("\n")[0].replace(/\/(?:Users|home)\/\S+/g, "~");
  return one.includes("ENOENT") ? "not found" : (one.slice(0, 180) || "failed");
}

function quietUnknown(row: HarnessRow): boolean { return row.status === "unknown" && (row.note === DEVIN_NOTE || row.note === AGY_NOTE); }
function harnessBit(row: HarnessRow): string { return row.status === "unknown" ? `${row.name} ${row.installed ?? "unknown"} unknown${row.note ? ` (${row.note})` : ""}` : `${row.name} ${row.installed}`; }
function bucket(groups: Map<string, string[]>, key: string, value: string) { (groups.get(key) ?? groups.set(key, []).get(key)!).push(value); }
export function renderReport(report: Report): string {
  const news = report.harnesses.filter((row) => row.status === "behind" || row.status === "not installed" || (row.status === "unknown" && !quietUnknown(row)));
  const rest = report.harnesses.filter((row) => !news.includes(row));
  const harness = news.length === 0 ? `Harnesses: nothing behind (${rest.map(harnessBit).join(", ")}).` : `Harnesses:\n${news.map((row) => row.status === "not installed" ? `- ${row.name}: not installed` : row.status === "behind" ? `- ${row.name}: ${row.installed} behind ${row.latest} — \`${row.update}\`` : `- ${row.name}: ${row.installed ?? "unknown"} unknown (${row.note ?? "no latest"})`).join("\n")}${rest.length ? `\n${rest.map(harnessBit).join(", ")}.` : ""}`;
  const fetched = report.codexFetchedAt ? `codex cache fetched_at ${report.codexFetchedAt}.` : "";
  const errors = report.errors.map((error) => `could not read ${error.source}: ${error.reason}`);
  const changes = report.changes.flatMap((change) => [change.fresh.length ? `- ${change.source} new: ${change.fresh.join(", ")}` : "", change.gone.length ? `- ${change.source} gone: ${change.gone.join(", ")}` : ""].filter(Boolean));
  let models: string;
  if (!report.snapshot) {
    const grouped = new Map<string, string[]>();
    for (const row of report.recent) bucket(grouped, row.source, `${row.id} (${row.date})`);
    const lines = grouped.size ? MODELS_DEV_PROVIDERS.flatMap((source) => grouped.get(source) ? [`- ${source}: ${grouped.get(source)!.join(", ")}`] : []) : ["- nothing released"];
    models = ["Models: No snapshot yet. models.dev, last 60 days:", ...lines, ...changes, ...errors, fetched].filter(Boolean).join("\n");
  } else if (changes.length === 0 && errors.length === 0) models = `Models: no change since ${report.snapshot.slice(0, 10)}.${fetched ? ` ${fetched}` : ""}`;
  else models = ["Models:", ...changes, ...errors, fetched].filter(Boolean).join("\n");
  const groups = new Map<string, string[]>();
  for (const note of report.catalog) bucket(groups, note.kind === "BROKEN DEFAULT" ? `BROKEN DEFAULT ${note.helper}` : `${note.helper}: ${note.kind}`, note.model);
  const catalogLines = [...groups].map(([key, models]) => `- ${key}: ${models.join(", ")}`);
  if (report.unchecked.length) catalogLines.push(`not checked: ${report.unchecked.join(", ")}.`);
  const catalog = catalogLines.length ? `Catalog:\n${catalogLines.join("\n")}` : "Catalog matches the CLI lists.";
  return `${harness}\n\n${models}\n\n${catalog}\n`;
}

function namesFor(harnessId: string): string[] {
  return [...new Set(HELPER_NAMES.filter((entry) => entry.harnessId === harnessId).flatMap((entry) => entry.driver.modelCatalog.models.map((model) => model.name)))];
}
function helpersOn(harnessId: string) {
  return HELPER_NAMES.filter((entry) => entry.harnessId === harnessId).map((entry) => ({
    name: entry.name,
    defaults: [...new Set(Object.values(entry.driver.launchProfiles?.profiles ?? {}).flatMap((profile) => profile?.model ? [profile.model] : []))],
    catalog: entry.driver.modelCatalog.models.map((model) => model.name),
  }));
}
async function capture(cmd: string[]): Promise<Got> {
  try {
    const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe", env: { ...process.env, ...QUIET }, signal: AbortSignal.timeout(TIMEOUT) });
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    if (code !== 0) return { error: publicReason(new Error((err || out).trim().split("\n")[0] || `exit ${code}`)) };
    return { text: out.trim() ? out : err };
  } catch (err) { return (err as NodeJS.ErrnoException).code === "ENOENT" ? { missing: true } : { error: publicReason(err) }; }
}
async function readJson(url: string): Promise<JsonGot> {
  try { const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT) }); if (!res.ok) throw new Error(`HTTP ${res.status}`); return { value: await res.json() }; }
  catch (err) { return { error: publicReason(err) }; }
}
function latestFrom(kind: typeof HARNESS[number]["kind"], installed: string, extra: Got | JsonGot | null): { latest: string | null; note: string | null } {
  if (kind === "none") return { latest: null, note: DEVIN_NOTE };
  if (extra && "error" in extra) return { latest: null, note: extra.error };
  if (!extra || "missing" in extra) return { latest: null, note: kind === "agy" ? AGY_NOTE : "no latest" };
  try {
    const body = extra as { text?: string; value?: unknown };
    if (kind === "npm" || kind === "pypi") { const latest = kind === "npm" ? parseNpmVersion(body.value) : parsePypiVersion(body.value); return { latest, note: latest ? null : "no latest" }; }
    if (kind === "grok") { const latest = parseGrokLatest(body.text ?? ""); return { latest, note: latest ? null : "no latest" }; }
    const latest = agyLatest(parseAgyChangelog(body.text ?? ""), installed);
    return { latest, note: latest ? null : AGY_NOTE };
  } catch (err) { return { latest: null, note: publicReason(err) }; }
}
async function oneHarness(spec: typeof HARNESS[number]): Promise<HarnessRow> {
  const [got, extra] = await Promise.all([
    capture([spec.name, "--version"]),
    spec.kind === "npm" ? readJson(`https://registry.npmjs.org/${spec.pkg}/latest`) : spec.kind === "pypi" ? readJson(`https://pypi.org/pypi/${spec.pkg}/json`) : spec.kind === "grok" ? capture(["grok", "update", "--check", "--json"]) : spec.kind === "agy" ? capture(["agy", "changelog"]) : Promise.resolve(null),
  ]);
  const base = { name: spec.name, update: spec.update, installed: null as string | null, latest: null as string | null };
  if ("missing" in got) return { ...base, status: "not installed", note: null };
  if ("error" in got) return { ...base, status: "unknown", note: got.error };
  const installed = parseVersion(got.text);
  if (!installed) return { ...base, status: "unknown", note: "no version" };
  const resolved = latestFrom(spec.kind, installed, extra);
  const status = versionStatus(installed, resolved.latest);
  return { ...base, installed, latest: resolved.latest, status, note: status === "unknown" ? (resolved.note ?? "no latest") : null };
}
function fromText(got: Got, parse: (text: string) => string[]): Ids {
  if ("missing" in got) return { error: "not installed" };
  if ("error" in got) return got;
  try { return { ids: parse(got.text) }; } catch (err) { return { error: publicReason(err) }; }
}
function loadSnapshot(path: string): Snapshot | null {
  try { const data = JSON.parse(readFileSync(path, "utf8")) as Snapshot; return data && typeof data.sources === "object" ? { savedAt: String(data.savedAt ?? ""), sources: data.sources } : null; }
  catch { return null; }
}
async function collect(prev: Snapshot | null): Promise<{ report: Report; read: Record<string, string[] | null> }> {
  const [harnesses, agy, devin, grok, pi, opencode, modelsDev, codexRaw] = await Promise.all([
    Promise.all(HARNESS.map(oneHarness)),
    capture(["agy", "models"]), capture(["devin", "models"]), capture(["grok", "models"]), capture(["pi", "--list-models"]),
    readJson("https://opencode.ai/zen/go/v1/models"), readJson("https://models.dev/api.json"),
    Promise.resolve().then((): { fetchedAt: string | null; ids: string[] } | { error: string } => { try { return parseCodexCache(readFileSync(join(homedir(), ".codex", "models_cache.json"), "utf8")); } catch (err) { return { error: publicReason(err) }; } }),
  ]);
  const errors: Report["errors"] = [], changes: Report["changes"] = [], catalog: CatalogNote[] = [], unchecked: string[] = [], read: Record<string, string[] | null> = {};
  const take = (source: string, got: Ids, stamp?: (id: string) => string) => {
    if ("error" in got) { errors.push({ source, reason: got.error }); read[source] = null; return null; }
    read[source] = got.ids;
    const delta = sourceDelta(source, prev?.sources?.[source], got.ids);
    if (prev && delta && (delta.fresh.length || delta.gone.length)) changes.push({ source, fresh: delta.fresh.map((id) => stamp?.(id) ?? id), gone: delta.gone });
    return got.ids;
  };
  const agyIds = take("agy", fromText(agy, parseAgyModels));
  const devinIds = take("devin", fromText(devin, parseDevinFamilies));
  const grokIds = take("grok", fromText(grok, parseGrokModels));
  const piIds = take("pi", fromText(pi, parsePiModels));
  take("opencode-go", "error" in opencode ? opencode : (() => { try { return { ids: parseOpenCodeIds(opencode.value) }; } catch (err) { return { error: publicReason(err) }; } })());
  const codexIds = "error" in codexRaw ? take("codex", codexRaw) : take("codex", { ids: codexRaw.ids });
  let recent: Report["recent"] = [];
  if ("error" in modelsDev) errors.push({ source: "models.dev", reason: modelsDev.error });
  else {
    try { recent = recentModels(modelsDev.value, new Date().toISOString().slice(0, 10)); }
    catch (err) { errors.push({ source: "models.dev", reason: publicReason(err) }); }
    if (!errors.some((error) => error.source === "models.dev")) for (const source of MODELS_DEV_PROVIDERS) {
      const rows = recent.filter((row) => row.source === source);
      const dates = new Map(rows.map((row) => [row.id, row.date]));
      take(`models.dev/${source}`, { ids: rows.map((row) => row.id) }, (id) => `${id} (${dates.get(id)})`);
    }
  }
  if (piIds) catalog.push(...missingModels(helpersOn("pi"), new Set(piIds))); else unchecked.push("pi");
  for (const [helper, listed, map] of [[ "agy", agyIds ], [ "devin", devinIds, dotsToDashes ], [ "grok", grokIds ], [ "codex", codexIds ]] as [string, string[] | null, ((id: string) => string) | undefined][]) {
    if (!listed) { unchecked.push(helper); continue; }
    // Devin resells every vendor's models; only its own SWE family is worth a helper there.
    const found = catalogDiff(namesFor(helper), listed, map).listedNotCatalog.filter((id) => helper !== "devin" || id.startsWith("swe-"));
    for (const model of found) catalog.push({ helper, kind: "listed, not in the catalog", model });
    catalog.push(...missingModels(helpersOn(helper), new Set(listed.map(map ?? ((id) => id)))));
  }
  return { read, report: { harnesses, snapshot: prev?.savedAt ?? null, codexFetchedAt: "error" in codexRaw ? null : codexRaw.fetchedAt, errors, changes, recent: prev ? [] : recent, catalog, unchecked } };
}
async function main() {
  const args = new Set(process.argv.slice(2));
  const path = join(defaultRuntimeLayout.ahelpaHomeDir(), "upstream-models.json");
  const { report, read } = await collect(loadSnapshot(path));
  if (args.has("--save")) {
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(mergeSnapshot(loadSnapshot(path), read, new Date().toISOString()))}\n`);
    renameSync(tmp, path);
  }
  console.log(args.has("--json") ? JSON.stringify(report, null, 2) : renderReport(report));
}
if (import.meta.main) main().catch((err) => { console.error(`could not read upstream-check: ${publicReason(err)}`); });
