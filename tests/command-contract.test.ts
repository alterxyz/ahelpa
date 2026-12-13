import { describe, expect, test } from "bun:test";
import { COMMAND_CONTRACTS, renderHelpText, renderModelsText, resolveParentId, resolveWaitTimeoutMs } from "../src/command-contract";
import { DEFAULT_WAIT_TIMEOUT_MS } from "../src/commands/wait";

describe("command contract", () => {
  test("defines the default wait timeout once", () => {
    expect(DEFAULT_WAIT_TIMEOUT_MS).toBe(500000);
    expect(resolveWaitTimeoutMs()).toBe(DEFAULT_WAIT_TIMEOUT_MS);
  });

  test("converts wait timeout CLI seconds to internal milliseconds", () => {
    expect(resolveWaitTimeoutMs(2)).toBe(2000);
  });

  test("rejects negative wait timeout seconds", () => {
    expect(() => resolveWaitTimeoutMs(-1)).toThrow("--timeout must be >= 0 seconds");
  });

  test("resolves parent identity from agent environment", () => {
    expect(resolveParentId({ ANTIGRAVITY_CONVERSATION_ID: "agy-conv" }, () => 123)).toBe("agy-conv");
    expect(resolveParentId({ CODEX_COMPANION_SESSION_ID: "codex-companion", ANTIGRAVITY_CONVERSATION_ID: "agy-conv" }, () => 123)).toBe("codex-companion");
    expect(resolveParentId({ CODEX_THREAD_ID: "codex-thread", ANTIGRAVITY_CONVERSATION_ID: "agy-conv" }, () => 123)).toBe("codex-thread");
    expect(resolveParentId({ CLAUDE_CODE_SESSION_ID: "claude-session", CODEX_THREAD_ID: "codex-thread", ANTIGRAVITY_CONVERSATION_ID: "agy-conv" }, () => 123)).toBe("claude-session");
    expect(resolveParentId({ AHELPA_PARENT_ID: "explicit-parent", CLAUDE_CODE_SESSION_ID: "claude-session", ANTIGRAVITY_CONVERSATION_ID: "agy-conv" }, () => 123)).toBe("explicit-parent");
    expect(resolveParentId({}, () => 123)).toBe("cli-123");
  });

  test("renders help from the command catalog", () => {
    const help = renderHelpText();

    expect(help).toContain("ahelpa - Agent Help Agent");
    expect(help).toContain("wait (<id...> | --job <id>) [--all] [--timeout <seconds>]");
    for (const command of COMMAND_CONTRACTS) {
      expect(help).toContain(command.usage);
      expect(help).toContain(command.description);
    }
  });

  test("every contract names its required flags in its usage text", () => {
    for (const contract of COMMAND_CONTRACTS) {
      for (const [name, spec] of Object.entries(contract.flags ?? {})) {
        if (spec.required) {
          expect(contract.usage).toContain(`--${name}`);
        }
      }
    }
  });

  test("only wait accepts unbounded positional arguments", () => {
    for (const contract of COMMAND_CONTRACTS) {
      const min = contract.minPositionals ?? 0;
      const max = contract.maxPositionals ?? min;
      expect(max).toBeGreaterThanOrEqual(min);
      expect(Number.isFinite(max)).toBe(contract.name !== "wait");
    }
    expect(COMMAND_CONTRACTS.find((contract) => contract.name === "models")?.maxPositionals).toBe(1);
  });

  test("renders all available agent model catalogs", () => {
    const text = renderModelsText();

    expect(text).toContain("Available models");
    expect(text).toContain("codex");
    expect(text).toContain("gpt-6-astra (effort: low, medium, high, xhigh, max, ultra; default: medium)");
    expect(text).toContain("gpt-5.6 (effort: low, medium, high, xhigh, max, ultra; default: low)");
    expect(text).toContain("gpt-5.6-sol (effort: low, medium, high, xhigh, max, ultra; default: low)");
    expect(text).toContain("gpt-5.6-terra (effort: low, medium, high, xhigh, max, ultra; default: medium)");
    expect(text).toContain("gpt-5.6-luna (effort: low, medium, high, xhigh, max; default: medium)");
    expect(text).toContain("gpt-6.3-astra (effort: low, medium, high, xhigh, max, ultra, persistent; default: medium)");
    expect(text).toContain("gpt-6-luna (effort: low, medium, high, xhigh, max; default: medium)");
    // No longer offered by Codex 0.177.3 (2026-12-12); --model still passes them through.
    expect(text).not.toContain("gpt-5.5 (");
    expect(text).not.toContain("gpt-5.2 (");
    expect(text).not.toContain("gpt-5.3-codex-spark");
    expect(text).toContain("claude-code");
    expect(text).toContain("sonnet");
    expect(text).toContain("kimi");
  });

  test("renders one agent model catalog by name", () => {
    const text = renderModelsText("codex");

    expect(text).toContain("Available models");
    expect(text).toContain("codex");
    expect(text).toContain("gpt-5.6");
    expect(text).toContain("gpt-5.6-sol");
    expect(text).toContain("gpt-6.3-astra");
    expect(text).not.toContain("claude-code");
  });

  test("shows role launch defaults separately from native model defaults", () => {
    const codex = renderModelsText("codex");
    expect(codex).toContain("worker (default): gpt-6.3-astra; effort: medium");
    expect(codex).toContain("reviewer: gpt-6.3-astra; effort: medium");
    expect(codex).not.toContain("advisor");
    const claude = renderModelsText("claude-code");
    expect(claude).toContain("advisor (default): claude-fable-5-2; effort: medium");
    expect(claude).toContain("worker: claude-sonnet-5-5; effort: high");
    expect(claude).toContain("model defaults may differ from launch defaults");
    expect(renderModelsText("kimi-code")).not.toContain("Launch defaults");
  });

  test("rejects an unknown model catalog agent", () => {
    expect(() => renderModelsText("unknown")).toThrow('Unknown helper name: "unknown"');
  });

  test("rejects an empty-string model catalog agent", () => {
    expect(() => renderModelsText("")).toThrow('Unknown helper name: ""');
  });
});

test("Pi catalog renders the standard DeepSeek API defaults", () => {
  const catalog = renderModelsText("pi");
  expect(catalog).toContain("worker (default): cc-switch-deep-seek/deepseek-flash; effort: high");
  expect(catalog).toContain("reviewer: cc-switch-deep-seek/deepseek-flash; effort: high");
  expect(catalog).toContain("--model <provider>/<model>");
  expect(catalog).not.toContain("undefined");
});


test("default model catalogs expose new types and hide harness aliases", () => {
  const text = renderModelsText();
  for (const name of ["mistral", "deepseek", "deepseek-pi", "glm", "minimax", "devin"]) expect(text).toContain(`\n${name}\n`);
  for (const name of ["vibe", "pi"]) expect(text).not.toContain(`\n${name}\n`);
  expect(text).not.toContain("glm-5-3");
  expect(renderModelsText("vibe")).toBe(renderModelsText("mistral"));
  expect(renderModelsText("pi")).toBe(renderModelsText("deepseek-pi"));
});
