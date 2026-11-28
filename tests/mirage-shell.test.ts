import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { planLaunch, resume } from "../src/commands/launch";
import { check, clean } from "../src/commands/session-ops";
import { claudeCodeDriver } from "../src/drivers/claude-code";
import { createMirageWorkspace, deleteMirageWorkspace, metadataOnlyScript, mirageShellEnv, mirageWorkspaceConfig, NO_PRIVATE_KEYS, parseHide, parseMetadataOnly, resolveMetadataOnly } from "../src/mirage-shell";
import { defaultRuntimeLayout } from "../src/runtime-layout";
import { StateDB } from "../src/state";
import { Tmux } from "../src/tmux";

describe("--shell mirage", () => {
  let root: string;
  let db: StateDB;
  let project: string;

  beforeEach(() => {
    root = mkdtempSync(join(realpathSync(tmpdir()), "ahelpa-mirage-"));
    project = join(root, "project");
    mkdirSync(project);
    db = new StateDB(join(root, "state.db"));
  });

  afterEach(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  test("the workspace mounts the project read-only, the results writable, and hides the host-run settings", () => {
    const delivery = join(project, ".ahelpa", "s1");
    const config = mirageWorkspaceConfig({ project, deliveryDir: delivery, taskFile: join(root, "tmp", "ahelpa-task-s1.md"), scratchDir: join(root, "tmp", "scratch", "s1") }) as any;
    expect(config.mounts[project].mode).toBe("read");
    expect(config.mounts[delivery].mode).toBe("write");
    expect(config.mounts[join(root, "tmp")].mode).toBe("read");
    expect(config.profile).toBe("reviewer");
    const hide: string[] = config.profiles.reviewer.paths.hide;
    expect(hide).toContain(join(delivery, "claude-settings.json"));
    expect(hide).toEqual(expect.arrayContaining([join(project, ".env"), join(project, "**", ".env")]));
    // Other sessions' results and scratch are hidden; this session's are re-opened by shows.
    expect(hide).toEqual(expect.arrayContaining([join(project, ".ahelpa"), join(root, "tmp", "scratch")]));
    expect(config.profiles.reviewer.paths.show).toEqual([delivery, join(root, "tmp", "scratch", "s1")]);
    // The show re-opens what a shallower pattern hides, so patterns are anchored again inside the results.
    expect(hide).toEqual(expect.arrayContaining([join(delivery, "*.key"), join(delivery, "**", "**/.env")]));
    expect(config.profiles.reviewer.commands.gh).toBe("deny");
  });

  test("the claude command gets the mirage shell and only the Bash tool", () => {
    const command = claudeCodeDriver.buildLaunchCommand({ cwd: project, mirage: { workspace: "ahelpa-s1", shell: "/bin/mirage-bash" } });
    expect(command).toContain(`${mirageShellEnv("ahelpa-s1", "/bin/mirage-bash")} claude `);
    expect(command).toContain("--tools Bash --strict-mcp-config --no-chrome --disallowedTools 'mcp__*'");
    expect(claudeCodeDriver.buildLaunchCommand({ cwd: project })).not.toContain("CLAUDE_CODE_SHELL");
  });

  test("the daemon home and address go along only when set", () => {
    expect(mirageShellEnv("w", "/s", {})).toBe("CLAUDE_CODE_SHELL='/s' MIRAGE_WORKSPACE='w'");
    expect(mirageShellEnv("w", "/s", { MIRAGE_DAEMON_URL: "http://127.0.0.1:8766" })).toContain("MIRAGE_DAEMON_URL='http://127.0.0.1:8766'");
    // A daemon under its own MIRAGE_HOME refuses (401) a client that reads the default home's login.
    expect(mirageShellEnv("w", "/s", { MIRAGE_HOME: "/x/mh" })).toContain("MIRAGE_HOME='/x/mh'");
  });

  test("only a claude reviewer may ask for it", () => {
    const base = { db, task: "t", projectPath: project, parentId: "host", shell: "mirage" };
    expect(() => planLaunch({ ...base, agentType: "claude-code" })).toThrow(/--role reviewer/);
    expect(() => planLaunch({ ...base, agentType: "codex", role: "reviewer" })).toThrow(/claude helper/);
    expect(() => planLaunch({ ...base, agentType: "claude-code", role: "reviewer", shell: "bash" })).toThrow(/only mirage/);
  });

  test.skipIf(!Bun.which("mirage-bash"))("a claude reviewer launch command runs in the session's workspace", () => {
    const plan = planLaunch({ db, agentType: "claude-code", task: "t", projectPath: project, parentId: "host", role: "reviewer", shell: "mirage" });
    expect(plan.launchCmd).toContain(`MIRAGE_WORKSPACE='ahelpa-${plan.sessionId}'`);
  });

  test("--hide adds project-relative globs; a plain directory also hides what is under it", () => {
    const hide: string[] = (mirageWorkspaceConfig({ project, deliveryDir: join(project, ".ahelpa", "s1"), taskFile: join(root, "t", "task.md"), scratchDir: join(root, "t", "scratch", "s1"), hide: parseHide("./secrets/,*.sqlite") }) as any).profiles.reviewer.paths.hide;
    expect(hide).toEqual(expect.arrayContaining([join(project, "secrets"), join(project, "secrets", "**"), join(project, "*.sqlite"), join(project, ".env")]));
    expect(hide).not.toContain(join(project, "*.sqlite", "**"));
    expect(() => parseHide("../outside")).toThrow(/--hide/);
    expect(() => parseHide("/etc/passwd")).toThrow(/--hide/);
    expect(() => planLaunch({ db, agentType: "claude-code", task: "t", projectPath: project, parentId: "host", role: "reviewer", hide: "secrets" })).toThrow(/--hide requires --shell mirage/);
  });

  test("--hide also covers every zero-directory form of **/ and refuses entries that cannot be expanded", () => {
    const config = (hide: string) => (mirageWorkspaceConfig({ project, deliveryDir: join(project, ".ahelpa", "s1"), taskFile: join(root, "t", "task.md"), scratchDir: join(root, "t", "scratch", "s1"), hide: parseHide(hide) }) as any).profiles.reviewer.paths.hide as string[];
    expect(config("**/credentials.json,config/**/secret.yml")).toEqual(expect.arrayContaining([
      join(project, "**/credentials.json"), join(project, "credentials.json"),
      join(project, "config/**/secret.yml"), join(project, "config/secret.yml"),
    ]));
    // Every combination of dropped **/ segments (a single left-to-right pass misses **/secrets/token.txt).
    expect(config("**/secrets/**/token.txt")).toEqual(expect.arrayContaining(["**/secrets/**/token.txt", "secrets/**/token.txt", "**/secrets/token.txt", "secrets/token.txt"].map((glob) => join(project, glob))));
    expect(config("logs/**")).toContain(join(project, "logs/**"));
    // Mirage's * crosses /, so the result directory is kept by the show, not by refusing globs.
    expect(() => config(".*")).not.toThrow();
    expect(() => parseHide(".ahelpa/s1")).toThrow(/result directories/);
    expect(() => parseHide("foo**/token.txt")).toThrow(/whole path segment/);
    expect(() => parseHide("**/a/**/b/**/c/**/d/**/e")).toThrow(/more than 4/);
  });

  test("the network commands Mirage has are denied", () => {
    const commands = (mirageWorkspaceConfig({ project, deliveryDir: join(project, ".ahelpa", "s1"), taskFile: join(root, "t", "task.md"), scratchDir: join(root, "t", "scratch", "s1") }) as any).profiles.reviewer.commands;
    expect(commands).toMatchObject({ curl: "deny", wget: "deny", gh: "deny", git: { clone: "deny", fetch: "deny", "ls-remote": "deny", commit: "deny" } });
  });

  test("the posture is on the session row: check reports it and resume refuses it", async () => {
    db.createSession({ id: "claude-mir1", parentId: "host", agentType: "claude-code", task: "t", ownerToken: "tok", projectPath: project, role: "reviewer", shell: "mirage" });
    db.createSession({ id: "claude-host1", parentId: "host", agentType: "claude-code", task: "t", ownerToken: "tok2", projectPath: project });
    expect(db.getSession("claude-mir1")!.shell).toBe("mirage");
    expect(db.getSession("claude-host1")!.shell).toBeNull();
    const rows = check(db, "host", undefined, "host");
    expect(rows.find((row) => row.id === "claude-mir1")!.shell).toBe("mirage");
    db.updateStatus("claude-mir1", "dead");
    db.updateResumeId("claude-mir1", "uuid-1");
    await expect(resume({ db, sessionId: "claude-mir1", ownerToken: "tok" })).rejects.toThrow(/--shell mirage/);
  });

  describe("--metadata-only", () => {
    const paths = (metadataOnly?: string) => ({ project, deliveryDir: join(project, ".ahelpa", "s1"), taskFile: join(root, "t", "task.md"), scratchDir: join(root, "t", "scratch", "s1"), metadataOnly });

    test("takes project-relative paths or **/<name>, nothing else", () => {
      expect(parseMetadataOnly("./证件/, **/税务")).toBe("证件,**/税务");
      for (const bad of ["docs/*.txt", "**/a/b", "**/", ".ahelpa", "**/.ahelpa", "../x", "/etc"]) expect(() => parseMetadataOnly(bad)).toThrow(/--metadata-only/);
      expect(() => planLaunch({ db, agentType: "claude-code", task: "t", projectPath: project, parentId: "host", role: "reviewer", metadataOnly: "证件" })).toThrow(/requires --shell mirage/);
    });

    test("adds the two policy scripts, hidden beside the config; without it there is no policy", () => {
      const config = mirageWorkspaceConfig(paths("证件")) as any;
      const delivery = join(project, ".ahelpa", "s1");
      expect(config.profiles.reviewer.policy).toEqual({
        pre_vfs: [{ script: join(delivery, "mirage-metadata-only.py") }],
        post_vfs: [{ script: join(delivery, "mirage-no-private-keys.py") }],
      });
      expect(config.profiles.reviewer.paths.hide).toEqual(expect.arrayContaining([join(delivery, "mirage-metadata-only.py"), join(delivery, "mirage-no-private-keys.py")]));
      expect((mirageWorkspaceConfig(paths()) as any).profiles.reviewer.policy).toBeUndefined();
    });

    // The scripts run in Mirage's Monty; here the same Python checks what they decide.
    test.skipIf(!Bun.which("python3"))("the scripts let names, sizes and dates through and refuse contents and private keys", () => {
      const delivery = join(project, ".ahelpa", "s1");
      const script = `${metadataOnlyScript(project, { prefixes: [join(project, "证件")], names: ["税务", "artifacts"] }, [delivery, join(root, "t", "scratch", "s1")])}\n${NO_PRIVATE_KEYS}
import json, sys
cases = json.loads(sys.argv[1])
print(json.dumps([("deny" if (pre_vfs({"path": p, "call": {"name": n, "effect": e}}) or {}).get("kind") == "deny" else "allow") for p, n, e in cases]))
print(json.dumps([post_vfs({"result": "-----BEGIN OPENSSH PRIVATE KEY-----"})["kind"], post_vfs({"result": {"text": "a PRIVATE KEY"}})["kind"], post_vfs({"result": "hello"})]))
`;
      const cases = [
        [join(project, "证件", "scan.txt"), "stat", "metadata"],
        [join(project, "证件"), "readdir", "read"],
        [join(project, "证件", "scan.txt"), "read", "read"],
        [join(project, "证件", "scan.txt"), "checksum", "read"],
        [join(project, "证件", "new.txt"), "write", "write"],
        [join(project, "a", "税务", "2025.txt"), "read", "read"],
        [join(project, "a", "税务x", "2025.txt"), "read", "read"],
        [join(project, "证件x.txt"), "read", "read"],
        [join(project, "normal", "readme.txt"), "read", "read"],
        [join(root, "elsewhere", "证件", "x"), "read", "read"],
        // git show HEAD:证件/scan.txt reads the blob, not the path.
        [join(project, ".git", "objects", "ab", "cdef"), "read", "read"],
        [join(project, ".git", "objects", "ab"), "readdir", "read"],
        // A nested repository: git -C nested show HEAD:证件/x reads nested/.git, not the project's .git.
        [join(project, "nested", ".git", "objects", "ab", "cdef"), "read", "read"],
        // find and du walk with read_tree, and walks start with before_full_walk.
        [join(project, "证件"), "read_tree", "read"],
        [join(project, "a", "税务"), "before_full_walk", "read"],
        // The helper's own results are exempt, even under a listed name (**/artifacts).
        [join(delivery, "artifacts", "log.txt"), "write", "write"],
        // Outside the project: the early return, not a slice of another path, decides.
        [`${project.slice(0, -1)}X/税务/a`, "read", "read"],
      ];
      const run = Bun.spawnSync(["python3", "-I", "-c", script, JSON.stringify(cases)], { stdout: "pipe", stderr: "pipe" });
      expect(run.stderr.toString()).toBe("");
      const [pre, post] = run.stdout.toString().trim().split("\n").map((line) => JSON.parse(line));
      expect(pre).toEqual(["allow", "allow", "deny", "deny", "deny", "deny", "allow", "allow", "allow", "allow", "deny", "allow", "deny", "allow", "allow", "allow", "allow"]);
      expect(post).toEqual(["deny", "deny", null]);
    });
  });

  test("entries are rewritten to their spellings on disk; a missing entry is refused", () => {
    mkdirSync(join(project, "Tax"));
    const nfd = "Re\u0301sume\u0301";
    mkdirSync(join(project, "docs", nfd), { recursive: true });
    mkdirSync(join(project, "a", "TAX"), { recursive: true });
    const resolved = resolveMetadataOnly(project, parseMetadataOnly(`tax,docs/${nfd.normalize("NFC")},**/tax`));
    // A case-insensitive volume lists one of Tax/TAX at the top; either way the on-disk names are what count.
    expect(resolved.prefixes).toEqual(expect.arrayContaining([join(project, "Tax"), join(project, "docs", nfd)]));
    expect(resolved.names).toEqual(expect.arrayContaining(["tax", "Tax", "TAX"]));
    expect(() => resolveMetadataOnly(project, "does-not-exist")).toThrow(/does not exist/);
  });

  test.skipIf(!Bun.which("python3"))("a project path that itself contains a listed name is not itself metadata-only", () => {
    const inside = "/w/税务/repo";
    const script = `${metadataOnlyScript(inside, { prefixes: [], names: ["税务"] }, [])}
print((pre_vfs({"path": "/w/税务/repo/src/a.ts", "call": {"name": "read", "effect": "read"}}) or {}).get("kind"))`;
    expect(Bun.spawnSync(["python3", "-I", "-c", script], { stdout: "pipe" }).stdout.toString().trim()).toBe("None");
  });

  describe("workspace cleanup", () => {
    let bin: string;
    let calls: string;
    let savedPath: string | undefined;
    beforeEach(() => {
      bin = join(root, "bin");
      calls = join(root, "mirage-calls");
      mkdirSync(bin);
      savedPath = process.env.PATH;
      process.env.PATH = `${bin}:/usr/bin:/bin`;
      mkdirSync(defaultRuntimeLayout.ahelpaHomeDir(), { recursive: true });
    });
    afterEach(() => { process.env.PATH = savedPath; });
    const fakeMirage = (exitCode: number, stderr = "") => {
      writeFileSync(join(bin, "mirage"), `#!/bin/sh\necho "$@" >> '${calls}'\necho '${stderr}' >&2\nexit ${exitCode}\n`);
      chmodSync(join(bin, "mirage"), 0o755);
    };

    test("clean deletes the workspace of each mirage row it removes, and only those", async () => {
      fakeMirage(0);
      db.createSession({ id: "claude-mir2", parentId: "host", agentType: "claude-code", task: "t", ownerToken: "tok", projectPath: project, role: "reviewer", shell: "mirage" });
      db.createSession({ id: "claude-host2", parentId: "host", agentType: "claude-code", task: "t", ownerToken: "tok2", projectPath: project });
      db.updateStatus("claude-mir2", "dead");
      db.updateStatus("claude-host2", "dead");
      spyOn(Tmux, "hasSession").mockResolvedValue(false);
      expect((await clean(db)).removed).toBe(2);
      expect(readFileSync(calls, "utf8").trim()).toBe("workspace delete ahelpa-claude-mir2");
    });

    test("a failed create still asks the daemon to delete, since a timeout may follow a successful create", () => {
      fakeMirage(1, "boom");
      const delivery = join(project, ".ahelpa", "s9");
      mkdirSync(delivery, { recursive: true });
      expect(() => createMirageWorkspace("s9", { project, deliveryDir: delivery, taskFile: join(root, "t", "task.md"), scratchDir: join(root, "t", "scratch", "s9") })).toThrow(/create failed: boom/);
      expect(readFileSync(calls, "utf8")).toContain("workspace delete ahelpa-s9");
    });

    test("a daemon without the monty runtime fails the launch with what to do, and the workspace goes (even on exit 0, as Mirage 0.1.0 can)", () => {
      fakeMirage(0);
      writeFileSync(join(bin, "mirage-bash"), `#!/bin/sh\necho "policy denied: profile 'reviewer' policy names runtime 'monty': the monty runtime needs the 'monty' extra" >&2\nexit 0\n`);
      chmodSync(join(bin, "mirage-bash"), 0o755);
      const delivery = join(project, ".ahelpa", "s8");
      mkdirSync(delivery, { recursive: true });
      mkdirSync(join(project, "证件"), { recursive: true });
      expect(() => createMirageWorkspace("s8", { project, deliveryDir: delivery, taskFile: join(root, "t", "task.md"), scratchDir: join(root, "t", "scratch", "s8"), metadataOnly: "证件" }))
        .toThrow(/needs a Mirage daemon with the monty runtime.*restart the daemon/);
      expect(readFileSync(calls, "utf8")).toContain("workspace delete ahelpa-s8");
    });

    const fakeMirageBash = (body: string) => {
      writeFileSync(join(bin, "mirage-bash"), `#!/bin/sh\n${body}\n`);
      chmodSync(join(bin, "mirage-bash"), 0o755);
    };
    const metadataLaunch = (id: string) => {
      const delivery = join(project, ".ahelpa", id);
      mkdirSync(delivery, { recursive: true });
      mkdirSync(join(project, "证件"), { recursive: true });
      return () => createMirageWorkspace(id, { project, deliveryDir: delivery, taskFile: join(root, "t", "task.md"), scratchDir: join(root, "t", "scratch", id), metadataOnly: "证件" });
    };

    test("a probe that cannot read the project fails the launch, and the workspace goes", () => {
      fakeMirage(0);
      fakeMirageBash('echo "boom" >&2; exit 1');
      expect(metadataLaunch("s6")).toThrow(/could not read the project: boom/);
      expect(readFileSync(calls, "utf8")).toContain("workspace delete ahelpa-s6");
    });

    test("a policy that does not refuse a read of .git fails the launch", () => {
      fakeMirage(0);
      mkdirSync(join(project, ".git"), { recursive: true });
      writeFileSync(join(project, ".git", "HEAD"), "ref: refs/heads/main\n");
      fakeMirageBash("exit 0");
      expect(metadataLaunch("s5")).toThrow(/policy did not refuse/);
      fakeMirageBash('case "$2" in cat*) echo "policy denied: metadata only (ahelpa --metadata-only)" >&2; exit 1;; esac; exit 0');
      expect(metadataLaunch("s4")).not.toThrow();
    });

    test("both policy scripts are written beside the config, where the workspace config points", () => {
      mkdirSync(join(project, "证件"), { recursive: true });
      fakeMirage(0);
      writeFileSync(join(bin, "mirage-bash"), "#!/bin/sh\nexit 0\n");
      chmodSync(join(bin, "mirage-bash"), 0o755);
      const delivery = join(project, ".ahelpa", "s7");
      mkdirSync(delivery, { recursive: true });
      createMirageWorkspace("s7", { project, deliveryDir: delivery, taskFile: join(root, "t", "task.md"), scratchDir: join(root, "t", "scratch", "s7"), metadataOnly: "证件" });
      const config = JSON.parse(readFileSync(join(delivery, "mirage-workspace.json"), "utf8"));
      for (const hook of ["pre_vfs", "post_vfs"]) {
        const script = config.profiles.reviewer.policy[hook][0].script;
        expect(readFileSync(script, "utf8")).toContain(`def ${hook}(ctx):`);
      }
    });

    test("a workspace that will not go away is one daemon.log line, never an error; already gone is silent", () => {
      const logPath = defaultRuntimeLayout.daemonLogPath();
      const before = existsSync(logPath) ? readFileSync(logPath, "utf8") : "";
      fakeMirage(2, "error 404: workspace not found");
      expect(() => deleteMirageWorkspace("s-gone")).not.toThrow();
      fakeMirage(1, "connection refused");
      expect(() => deleteMirageWorkspace("s-stuck")).not.toThrow();
      process.env.PATH = "/nonexistent";
      expect(() => deleteMirageWorkspace("s-nobin")).not.toThrow();
      const added = (existsSync(logPath) ? readFileSync(logPath, "utf8") : "").slice(before.length);
      expect(added).not.toContain("s-gone");
      expect(added).toContain("s-stuck: mirage workspace ahelpa-s-stuck not deleted: connection refused");
      expect(added).toContain("s-nobin: mirage workspace ahelpa-s-nobin not deleted");
    });
  });
});
