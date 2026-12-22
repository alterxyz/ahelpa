import { describe, expect, test } from "bun:test";
import {
  agyLatest, catalogDiff, compareVersions, dotsToDashes, mergeSnapshot, modelDelta, parseAgyChangelog,
  parseAgyModels, parseCodexCache, parseDevinFamilies, parseGrokModels, parsePiModels, parseVersion,
  missingModels, publicReason, recentModels, renderReport, sourceDelta, versionStatus, type Report,
} from "../scripts/upstream-check";

const row = (over: Partial<Report["harnesses"][number]>): Report["harnesses"][number] => ({
  name: "claude", installed: "1.10.0", latest: "1.10.0", status: "current", update: "claude update", note: null, ...over,
});

describe("upstream-check", () => {
  test("1.10.0 is newer than 1.9.0", () => {
    expect(compareVersions("1.10.0", "1.9.0")).toBe(1);
    expect(compareVersions("1.9.0", "1.10.0")).toBe(-1);
    expect(compareVersions("3000.18.2", "3000.18.2")).toBe(0);
    expect(versionStatus("1.9.0", "1.10.0")).toBe("behind");
    expect(versionStatus("1.10.0", "1.10.0")).toBe("current");
    expect(versionStatus("1.0.0", null)).toBe("unknown");
    expect(parseVersion("codex-cli 0.179.0\n")).toBe("0.179.0");
    expect(parseVersion("grok 1.0.116 (d45bc0d81417) [stable]")).toBe("1.0.116");
    expect(parseVersion("devin 3000.18.2 (b22fc24837bd)")).toBe("3000.18.2");
  });

  test("agy model ids drop the effort suffix", () => {
    const text = "Fetching available models...\ngemini-4-neon-high\tGemini Neon (High)\ngemini-4-neon-xhigh\tGemini Neon (XHigh)\ngemini-pro-orchestrator\tOrchestrator\n";
    expect(parseAgyModels(text)).toEqual(["gemini-4-neon", "gemini-pro-orchestrator"]);
  });

  test("devin families are the column-0 ids", () => {
    const text = "Available models (63 families)\n\nSWE-2.1 (swe-2.1)\n  swe-2-1-medium            SWE-2.1 Medium\nSWE-2 Flash (swe-2-flash)\n  aliases: swe\n";
    expect(parseDevinFamilies(text)).toEqual(["swe-2.1", "swe-2-flash"]);
  });

  test("grok and pi lists keep the model id", () => {
    expect(parseGrokModels("Default model: grok-4.7\n\nAvailable models:\n  * grok-4.7 (default)\n  - grok-4.6\n")).toEqual(["grok-4.7", "grok-4.6"]);
    const pi = "provider             model                                context\ncc-switch-deep-seek  deepseek-flash                       1M\nmagpie               opencode-go/glm-5.3                  1M\n";
    expect(parsePiModels(pi)).toEqual(["cc-switch-deep-seek/deepseek-flash", "magpie/opencode-go/glm-5.3"]);
  });

  test("codex cache keeps listed slugs only", () => {
    const parsed = parseCodexCache(JSON.stringify({
      fetched_at: "2026-12-22T00:00:00Z", identity: "secret-user",
      models: [{ slug: "gpt-shown", visibility: "list" }, { slug: "gpt-hidden", visibility: "hide" }],
    }));
    expect(parsed).toEqual({ fetchedAt: "2026-12-22T00:00:00Z", ids: ["gpt-shown"] });
    expect(JSON.stringify(parsed)).not.toContain("secret");
  });

  test("an agy changelog of only the installed version is not a latest release", () => {
    expect(parseAgyChangelog("1.6.2:\nnotes\n1.6.1:\nolder\n")).toEqual(["1.6.2", "1.6.1"]);
    expect(agyLatest(["1.6.2"], "1.6.2")).toBeNull();
    expect(agyLatest(["1.6.2", "1.6.1"], "1.6.2")).toBe("1.6.2");
    expect(agyLatest(["1.6.3", "1.6.2"], "1.6.2")).toBe("1.6.3");
  });

  test("models.dev keeps keys released in the last 60 days", () => {
    const api = { anthropic: { models: {
      "claude-new": { release_date: "2026-12-01", id: "not-the-key" },
      "on-cutoff": { release_date: "2026-10-23" },
      "too-old": { release_date: "2026-10-22" },
      "claude-nodate": {},
    } } };
    expect(recentModels(api, "2026-12-22")).toEqual([
      { source: "anthropic", id: "claude-new", date: "2026-12-01" },
      { source: "anthropic", id: "on-cutoff", date: "2026-10-23" },
    ]);
  });

  test("a failed source is not gone, and a models.dev id aging out is not gone", () => {
    expect(modelDelta(["a", "b"], null, true)).toBeNull();
    expect(sourceDelta("agy", ["a", "b"], null)).toBeNull();
    expect(sourceDelta("agy", ["old", "keep"], ["keep", "new"])).toEqual({ fresh: ["new"], gone: ["old"] });
    expect(sourceDelta("models.dev/openai", ["aged-out"], ["still-new"])).toEqual({ fresh: ["still-new"], gone: [] });
    expect(sourceDelta("pi", undefined, ["everything"])).toEqual({ fresh: [], gone: [] });
  });

  test("a failed read keeps the previous snapshot entry", () => {
    expect(mergeSnapshot({ savedAt: "t0", sources: { pi: ["a"], agy: ["b"] } }, { pi: null, agy: ["c"] }, "t1"))
      .toEqual({ savedAt: "t1", sources: { pi: ["a"], agy: ["c"] } });
  });

  test("catalog diffs both ways, and a missing default is BROKEN DEFAULT", () => {
    expect(catalogDiff(["swe-2", "swe-2-flash"], ["swe-2.1", "swe-2", "swe-2-flash"], dotsToDashes))
      .toEqual({ listedNotCatalog: ["swe-2-1"], catalogNotListed: [] });
    expect(catalogDiff(["gemini-4-neon", "gone-model"], ["gemini-4-neon", "gemini-helium"]))
      .toEqual({ listedNotCatalog: ["gemini-helium"], catalogNotListed: ["gone-model"] });
    const notes = missingModels([
      { name: "glm", defaults: ["magpie/opencode-go/glm-5.3"], catalog: ["magpie/opencode-go/glm-5.3", "magpie/other"] },
      { name: "kimi", defaults: ["magpie/tokener/kimi-k3"], catalog: ["magpie/tokener/kimi-k3"] },
    ], new Set(["magpie/tokener/kimi-k3"]));
    expect(notes.map((note) => note.kind)).toEqual(["BROKEN DEFAULT", "in the catalog, no longer listed"]);
    expect(notes[0]).toEqual({ helper: "glm", kind: "BROKEN DEFAULT", model: "magpie/opencode-go/glm-5.3" });
  });

  test("a read failure is not no change, and a quiet week is one line per part", () => {
    const failed = renderReport({
      harnesses: [row({})], snapshot: "2026-12-01T00:00:00.000Z", codexFetchedAt: null,
      errors: [{ source: "pi", reason: "timed out" }], changes: [], recent: [], catalog: [], unchecked: ["pi"],
    });
    expect(failed).toContain("could not read pi: timed out");
    expect(failed).not.toContain("no change");
    expect(failed).not.toContain("Catalog matches");
    const quiet = renderReport({
      harnesses: [row({}), row({ name: "devin", installed: "3000.18.2", latest: null, status: "unknown", update: "devin update", note: "run `devin update` to check" })],
      snapshot: "2026-12-01T00:00:00.000Z", codexFetchedAt: "2026-12-22T00:00:00Z",
      errors: [], changes: [], recent: [], catalog: [], unchecked: [],
    }).trim().split("\n").filter(Boolean);
    expect(quiet).toHaveLength(3);
    expect(quiet[0]).toContain("nothing behind");
    expect(quiet[0]).toContain("devin 3000.18.2");
    expect(quiet[1]).toContain("no change since 2026-12-01");
    expect(quiet[1]).toContain("fetched_at 2026-12-22T00:00:00Z");
    expect(renderReport({
      harnesses: [row({ name: "codex", installed: "0.1.0", latest: "0.2.0", status: "behind", update: "codex update" })],
      snapshot: "2026-12-01T00:00:00.000Z", codexFetchedAt: null, errors: [], changes: [], recent: [], catalog: [], unchecked: [],
    })).toContain("`codex update`");
  });

  test("reasons do not keep a home path", () => {
    expect(publicReason(new Error("ENOENT: open '/Users/someone/.codex/models_cache.json'"))).toBe("not found");
    const timeout = new Error("aborted");
    timeout.name = "TimeoutError";
    expect(publicReason(timeout)).toBe("timed out");
  });
});
