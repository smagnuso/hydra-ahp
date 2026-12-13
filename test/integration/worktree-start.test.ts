import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connectAhp, Driver, ROOT, type AhpConnection } from "../support/driver.js";
import { act } from "../support/harness.js";
import { ScratchDaemon, until, WORK_URI } from "../support/scratch.js";
import { cwdToUri, defaultChatUri } from "../../src/bridge/ids.js";

type Offered = { schema: { properties: Record<string, { enum?: string[] }> }; values: Record<string, unknown> };

describe("starting a session in a worktree against a scratch daemon", () => {
  let daemon: ScratchDaemon;
  let driver: Driver;
  let ahp: AhpConnection;
  let repo: string;

  beforeAll(async () => {
    repo = realpathSync(mkdtempSync(join(tmpdir(), "ahp-worktree-")));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "ignore" });
    git("init", "-q");
    writeFileSync(join(repo, "a.txt"), "a\n");
    git("add", "a.txt");
    git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "init");
    daemon = await ScratchDaemon.create({ name: "worktree-start" });
    driver = await Driver.open(daemon);
    ahp = await connectAhp(daemon, driver, await driver.newSession(), { version: "1.0.0" });
  });

  afterAll(async () => {
    await ahp.session.shutdown();
    driver.close();
    await daemon.destroy();
    rmSync(repo, { recursive: true, force: true });
  });

  const resolve = (workingDirectory: string, config?: Record<string, unknown>) =>
    ahp.session.client.request("resolveSessionConfig", {
      channel: ROOT,
      provider: "fake",
      workingDirectory,
      ...(config ? { config } : {}),
    } as never) as unknown as Promise<Offered>;

  it("offers the choice only for a git repository, and defaults to the folder", async () => {
    const inRepo = await resolve(cwdToUri(repo));
    expect(inRepo.schema.properties.target?.enum).toEqual(["workspace", "worktree"]);
    expect(inRepo.values.target).toBe("workspace");
    expect((await resolve(cwdToUri(repo), { target: "worktree" })).values.target).toBe("worktree");
    expect((await resolve(cwdToUri(repo), { target: "bogus" })).values.target).toBe("workspace");
    expect((await resolve(WORK_URI)).schema.properties).not.toHaveProperty("target");
  });

  // As VS Code does: a draft with no settings, then its own settings and the pick in one configChanged, then the first turn.
  async function startAsVsCode(channel: string, target: string, extra: Record<string, unknown> = {}) {
    const before = new Set((await daemon.admin.listSessions({ includeNonInteractive: true })).sessions.map((row) => row.sessionId));
    await ahp.session.client.request("createSession", { channel, provider: "fake", workingDirectories: [cwdToUri(repo)], config: {} } as never);
    const chat = defaultChatUri(channel);
    await ahp.session.client.subscribe(channel);
    await ahp.session.client.subscribe(chat);
    const { clientSeq } = ahp.session.client.dispatch(
      channel,
      act({ type: "session/configChanged", config: { sensitiveEditLocations: [{ path: ".github/agents", isDirectory: true }], target, ...extra } }),
    );
    const echo = await ahp.session.waitFor((e) => e.origin?.clientSeq === clientSeq, 8000);
    expect(echo.rejectionReason).toBeUndefined();
    ahp.session.client.dispatch(
      chat,
      act({ type: "chat/turnStarted", turnId: `vscode-${target}`, startedAt: new Date().toISOString(), message: { text: "ping", origin: { kind: "user" } } }),
    );
    return until("session created", async () => {
      const rows = (await daemon.admin.listSessions({ includeNonInteractive: true })).sessions;
      return rows.find((row) => !before.has(row.sessionId));
    });
  }

  it("takes the pick alongside the settings VS Code sends itself", async () => {
    const row = (await startAsVsCode("fake:/6f1c1d52-0a64-4c3e-9d0e-7c9a2f1b8e03", "worktree")) as { cwd?: string; workspace?: { sourceCwd: string } };
    expect(row.workspace?.sourceCwd).toBe(repo);
    expect(row.cwd).not.toBe(repo);
  });

  it("offers the base branch once a worktree is picked, and lists branches for it", async () => {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
    const main = git("symbolic-ref", "--short", "HEAD");
    git("branch", "release");
    git("branch", "hydra/s-internal");
    expect((await resolve(cwdToUri(repo))).schema.properties).not.toHaveProperty("baseBranch");
    const offered = await resolve(cwdToUri(repo), { target: "worktree" });
    expect(offered.schema.properties.baseBranch).toMatchObject({ enumDynamic: true });
    expect(offered.values.baseBranch).toBe(main);
    const complete = (query: string) =>
      ahp.session.client.request("sessionConfigCompletions", {
        channel: ROOT,
        provider: "fake",
        workingDirectory: cwdToUri(repo),
        property: "baseBranch",
        query,
      } as never) as unknown as Promise<{ items: Array<{ value: string }> }>;
    expect((await complete("")).items.map((item) => item.value)).toEqual(expect.arrayContaining([main, "release"]));
    expect((await complete("")).items.map((item) => item.value)).not.toContain("hydra/s-internal");
    expect((await complete("rele")).items.map((item) => item.value)).toEqual(["release"]);
  });

  it("starts the worktree from the chosen branch", async () => {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "ignore" });
    git("branch", "-f", "release", "HEAD");
    writeFileSync(join(repo, "later.txt"), "later\n");
    git("add", "later.txt");
    git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "later");
    const row = (await startAsVsCode("fake:/6f1c1d52-0a64-4c3e-9d0e-7c9a2f1b8e04", "worktree", { baseBranch: "release" })) as { cwd?: string };
    expect(existsSync(join(row.cwd as string, "a.txt"))).toBe(true);
    expect(existsSync(join(row.cwd as string, "later.txt"))).toBe(false);
  });

  async function start(channel: string, target: string | undefined) {
    const before = new Set((await daemon.admin.listSessions({ includeNonInteractive: true })).sessions.map((row) => row.sessionId));
    await ahp.session.client.request("createSession", {
      channel,
      provider: "fake",
      workingDirectories: [cwdToUri(repo)],
      ...(target ? { config: { target } } : {}),
    } as never);
    const chat = defaultChatUri(channel);
    await ahp.session.client.subscribe(channel);
    await ahp.session.client.subscribe(chat);
    ahp.session.client.dispatch(
      chat,
      act({ type: "chat/turnStarted", turnId: `first-${target}`, startedAt: new Date().toISOString(), message: { text: "ping", origin: { kind: "user" } } }),
    );
    return until("session created", async () => {
      const rows = (await daemon.admin.listSessions({ includeNonInteractive: true })).sessions;
      return rows.find((row) => !before.has(row.sessionId));
    });
  }

  it("runs the session in its own worktree when asked", async () => {
    const row = (await start("fake:/6f1c1d52-0a64-4c3e-9d0e-7c9a2f1b8e01", "worktree")) as { cwd?: string; workspace?: { sourceCwd: string } };
    expect(row.workspace?.sourceCwd).toBe(repo);
    expect(row.cwd).not.toBe(repo);
  });

  it("runs the session in the folder otherwise", async () => {
    const row = (await start("fake:/6f1c1d52-0a64-4c3e-9d0e-7c9a2f1b8e02", undefined)) as { cwd?: string; workspace?: unknown };
    expect(row.workspace).toBeUndefined();
    expect(row.cwd).toBe(repo);
  });
});
