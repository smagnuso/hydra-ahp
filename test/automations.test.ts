import { afterEach, describe, expect, it } from "vitest";
import type { AutomationEntry, AutomationRunState, AutomationState } from "@microsoft/agent-host-protocol";
import { AUTOMATIONS_URI } from "../src/protocol/channels.js";
import { ROW, SCHEDULE, startBridgeHarness, type BridgeHarness, type FakeHydra } from "./support/bridge-harness.js";
import type { Session } from "./support/harness.js";
import { WORK_DIR, WORK_URI } from "./support/scratch.js";

let harness: BridgeHarness | undefined;

afterEach(async () => {
  await harness?.stop();
  harness = undefined;
});

const RESOURCE = "ahp-automation:/made-here";
const OURS = { kind: "extension", name: "ahp" } as const;

const definition = (overrides: Record<string, unknown> = {}) => ({
  title: "Morning",
  message: { text: "check the build", origin: { kind: "automation" } },
  session: { provider: "fake", workingDirectories: [WORK_URI] },
  enabled: true,
  triggers: [{ id: "t", kind: "schedule", schedule: { expression: "0 9 * * *", timeZone: "UTC" } }],
  ...overrides,
});

async function open(setup: (hydra: FakeHydra) => void): Promise<Session> {
  harness = await startBridgeHarness((hydra) => {
    hydra.agents = [{ id: "fake", name: "Fake" }];
    hydra.schedules = [];
    setup(hydra);
  });
  const session = await harness.connect();
  await session.client.initialize({ clientId: "c1", protocolVersions: ["0.9.0"] });
  return session;
}

async function entries(session: Session): Promise<AutomationEntry[]> {
  const result = await session.client.subscribe(AUTOMATIONS_URI);
  return (result.result.snapshot?.state as AutomationState).entries;
}

const send = (session: Session, channel: string, action: Record<string, unknown>) =>
  session.client.dispatch(channel, action as never).clientSeq;

const echo = (session: Session, clientSeq: number) => session.waitFor((envelope) => envelope.origin?.clientSeq === clientSeq);

describe("automations", () => {
  it("advertises no catalogue when the daemon has no schedules", async () => {
    harness = await startBridgeHarness();
    const session = await harness.connect();
    const init = await session.client.initialize({ clientId: "c1", protocolVersions: ["0.9.0"] });
    expect((init as { automations?: unknown }).automations).toBeUndefined();
    await expect(session.client.subscribe(AUTOMATIONS_URI)).rejects.toBeDefined();
  });

  it("advertises the catalogue with the mark VS Code requires", async () => {
    harness = await startBridgeHarness((hydra) => {
      hydra.schedules = [];
    });
    const session = await harness.connect();
    const init = await session.client.initialize({ clientId: "c1", protocolVersions: ["0.9.0"] });
    expect(init).toMatchObject({ automations: { create: {}, schedules: {} }, _meta: { "vscode.autonomousAutomations": true } });
  });

  it("serves the catalogue under the URI VS Code re-serializes it to", async () => {
    const session = await open((hydra) => {
      hydra.schedules = [SCHEDULE()];
    });
    const result = await session.client.subscribe("ahp-automations:");
    expect((result.result.snapshot?.state as AutomationState).entries).toHaveLength(1);
  });

  it("lists every schedule, and lets each be changed", async () => {
    const session = await open((hydra) => {
      hydra.schedules = [
        SCHEDULE({ id: "mine", owner: OURS, target: { new: { agentId: "fake", model: "m1", config: { effort: "high", sandbox: "on" } } } }),
        SCHEDULE({ id: "pinned", owner: OURS, target: { new: { agentId: "fake", cwd: WORK_DIR }, reuse: true } }),
        SCHEDULE({ id: "agents", title: "Standup", owner: { kind: "session", sessionId: "h1" }, target: { new: {} } }),
        SCHEDULE({ id: "theirs", owner: { kind: "extension", name: "summarizer" }, disableAfterRuns: 3, runCount: 1 }),
      ];
    });
    const [mine, pinned, agents, theirs] = await entries(session);
    expect(mine?.operations).toEqual(["update", "remove", "run"]);
    expect(mine?.definition.session).toEqual({
      provider: "fake",
      model: { id: "m1", config: { reasoningEffort: "high" } },
      config: { "acp.sandbox": "on" },
    });
    expect(pinned?.definition).toMatchObject({ target: { kind: "previousSession" }, session: { provider: "fake" } });
    expect(agents?.operations).toEqual(["update", "remove", "run"]);
    expect(agents?.definition.title).toBe("Standup");
    expect(theirs?.operations).toEqual(["update", "remove", "run"]);
    expect(theirs?.definition.title).toBe("Nightly");
    expect(theirs?.definition.disableConditions).toEqual([{ kind: "afterRuns", max: 3 }]);
    expect(theirs?.runCount).toBe(1);
  });

  it("shows a pending one-time schedule as its date, allowed to run once", async () => {
    const next = new Date(Date.now() + 3 * 24 * 60 * 60_000);
    next.setSeconds(0, 0);
    const session = await open((hydra) => {
      hydra.schedules = [SCHEDULE({ triggers: [{ id: "t", kind: "at", time: next.toISOString(), nextRunAt: next.toISOString() }] })];
    });
    const [entry] = await entries(session);
    const trigger = entry?.definition.triggers[0] as { schedule: { expression: string } };
    expect(trigger.schedule.expression).toBe(`${next.getMinutes()} ${next.getHours()} ${next.getDate()} ${next.getMonth() + 1} *`);
    expect(entry?.definition.disableConditions).toEqual([{ kind: "afterRuns", max: 1 }]);
  });

  it("creates, updates and removes a schedule of its own", async () => {
    const session = await open(() => undefined);
    await entries(session);

    const created = send(session, AUTOMATIONS_URI, { type: "automation/createRequested", resource: RESOURCE, definition: definition() });
    expect((await echo(session, created)).rejectionReason).toBeUndefined();
    const set = await session.waitFor((envelope) => envelope.action.type === "automation/set");
    expect((set.action as unknown as { automation: AutomationEntry }).automation.resource).toBe(RESOURCE);
    expect(harness?.hydra.writes.find((write) => write.method === "POST schedule")?.params).toMatchObject({
      prompt: "check the build",
      target: { new: { agentId: "fake", cwd: WORK_DIR } },
      triggers: [{ id: "t", kind: "cron", expression: "0 9 * * *", timeZone: "UTC" }],
    });

    const updated = send(session, AUTOMATIONS_URI, { type: "automation/updateRequested", resource: RESOURCE, changes: { enabled: false, disableConditions: [] } });
    expect((await echo(session, updated)).rejectionReason).toBeUndefined();
    expect(harness?.hydra.writes.find((write) => write.method === "PATCH schedule")?.params).toEqual({
      enabled: false,
      disableAfterRuns: null,
      disableAfterDate: null,
    });

    const removed = send(session, AUTOMATIONS_URI, { type: "automation/removed", resource: RESOURCE });
    expect((await echo(session, removed)).rejectionReason).toBeUndefined();
    expect(harness?.hydra.schedules).toEqual([]);
    expect((harness?.core.store.state(AUTOMATIONS_URI) as AutomationState).entries).toEqual([]);
  });

  it("maps Same Chat to reusing a session, and keeps it across an edit that does not name it", async () => {
    const session = await open(() => undefined);
    await entries(session);
    const created = send(session, AUTOMATIONS_URI, {
      type: "automation/createRequested",
      resource: RESOURCE,
      definition: definition({ target: { kind: "previousSession" } }),
    });
    expect((await echo(session, created)).rejectionReason).toBeUndefined();
    expect(harness?.hydra.writes.at(-1)?.params).toMatchObject({ target: { new: { agentId: "fake" }, reuse: true } });
    const targetAfter = async (changes: Record<string, unknown>) => {
      const sent = send(session, AUTOMATIONS_URI, { type: "automation/updateRequested", resource: RESOURCE, changes });
      expect((await echo(session, sent)).rejectionReason).toBeUndefined();
      return (harness?.hydra.writes.at(-1)?.params as { target?: unknown }).target;
    };
    expect(await targetAfter({ session: { provider: "fake" } })).toEqual({ new: { agentId: "fake" }, reuse: true });
    expect(await targetAfter({ target: { kind: "newSession" } })).toEqual({ new: { agentId: "fake" } });
    expect(await targetAfter({ enabled: false })).toBeUndefined();
  });

  it("echoes the client's own session settings, which it does not use", async () => {
    const session = await open(() => undefined);
    await entries(session);
    const shown = async (sent: number) => {
      expect((await echo(session, sent)).rejectionReason).toBeUndefined();
      return (await entries(session))[0]!.definition.session.config;
    };
    const config = { target: "workspace", isolation: "folder" };
    const created = send(session, AUTOMATIONS_URI, { type: "automation/createRequested", resource: RESOURCE, definition: definition({ session: { provider: "fake", config } }) });
    expect(await shown(created)).toEqual(config);
    expect(harness!.hydra.schedules[0]!.target.new).not.toHaveProperty("config");
    const changes = { session: { provider: "fake", config: { target: "workspace" } } };
    expect(await shown(send(session, AUTOMATIONS_URI, { type: "automation/updateRequested", resource: RESOURCE, changes }))).toEqual({ target: "workspace" });
  });

  it("shows Hydra's default agent for a schedule that names none, and leaves it unset", async () => {
    const session = await open((hydra) => {
      hydra.agents = [{ id: "first", name: "First" }, { id: "fake", name: "Fake" }];
      hydra.defaultAgent = "fake";
      hydra.schedules = [SCHEDULE({ target: { new: {} } })];
    });
    const [entry] = await entries(session);
    expect(entry?.definition.session).toEqual({ provider: "fake" });
    const savedAs = async (provider: string) => {
      const sent = send(session, AUTOMATIONS_URI, { type: "automation/updateRequested", resource: "ahp-automation:/sched_a", changes: { session: { provider } } });
      expect((await echo(session, sent)).rejectionReason).toBeUndefined();
      return (harness?.hydra.writes.at(-1)?.params as { target?: unknown }).target;
    };
    expect(await savedAs("fake")).toEqual({ new: {} });
    expect(await savedAs("first")).toEqual({ new: { agentId: "first" } });
  });

  it("leaves out a finished one-time schedule", async () => {
    const session = await open((hydra) => {
      const fired = [{ id: "t", kind: "at" as const, time: "2026-03-02T09:00:00Z" }];
      hydra.schedules = [
        SCHEDULE({ id: "done", triggers: fired, ranAt: "2026-03-02T09:00:00Z" }),
        SCHEDULE({ id: "failed", triggers: fired }),
        SCHEDULE({ id: "live", ranAt: "2026-03-02T09:00:00Z" }),
      ];
    });
    expect((await entries(session)).map((entry) => entry.resource)).toEqual(["ahp-automation:/failed", "ahp-automation:/live"]);
  });

  it("refuses what Hydra cannot do", async () => {
    const session = await open((hydra) => {
      hydra.schedules = [SCHEDULE()];
    });
    await entries(session);
    const refusals = [
      { type: "automation/createRequested", resource: RESOURCE, definition: definition({ session: { config: { isolation: "worktree" } } }) },
      { type: "automation/createRequested", resource: RESOURCE, definition: definition({ triggers: [{ id: "e", kind: "event" }] }) },
    ];
    for (const refusal of refusals) {
      const sent = send(session, AUTOMATIONS_URI, refusal);
      expect((await echo(session, sent)).rejectionReason).toBeDefined();
    }
    expect(harness?.hydra.writes).toEqual([]);
  });

  it("runs one now, follows the run, cancels it and records where its session came from", async () => {
    const session = await open((hydra) => {
      hydra.rows = [ROW({ scheduledBy: { scheduleId: "sched_a", runId: "run_1" } })];
      hydra.schedules = [SCHEDULE({ owner: OURS })];
    });
    await entries(session);
    const result = (await session.client.request("runAutomation" as never, {
      channel: AUTOMATIONS_URI,
      automation: "ahp-automation:/sched_a",
      requestId: "r1",
    } as never)) as unknown as { resource: string };
    expect(result.resource).toBe("ahp-automation-run:/sched_a/run_1");

    const run = (await session.client.subscribe(result.resource)).result.snapshot?.state as AutomationRunState;
    expect(run.lifecycle.status).toBe("running");
    expect(run.primarySession).toBe("fake:/h1");
    const opened = (await session.client.subscribe("fake:/h1")).result.snapshot?.state as { origin?: unknown };
    expect(opened.origin).toEqual({ kind: "automation", automation: "ahp-automation:/sched_a", run: result.resource });

    const cancelled = send(session, result.resource, { type: "automationRun/cancelRequested" });
    expect((await echo(session, cancelled)).rejectionReason).toBeUndefined();
    const change = await session.waitFor((envelope) => envelope.action.type === "automationRun/lifecycleChanged");
    expect((change.action as unknown as { lifecycle: { status: string } }).lifecycle.status).toBe("cancelled");
  });

  it("follows changes made elsewhere, and keeps a session's origin after its schedule is gone", async () => {
    const session = await open((hydra) => {
      hydra.rows = [ROW({ scheduledBy: { scheduleId: "gone", runId: "run_9" } })];
    });
    await entries(session);
    harness?.hydra.schedules?.push(SCHEDULE());
    harness?.hydra.pushSchedules();
    await session.waitFor((envelope) => envelope.action.type === "automation/set");
    harness!.hydra.schedules = [];
    harness?.hydra.pushSchedules(["sched_a"]);
    await session.waitFor((envelope) => envelope.action.type === "automation/removed");

    const opened = (await session.client.subscribe("fake:/h1")).result.snapshot?.state as { origin?: unknown };
    expect(opened.origin).toEqual({ kind: "automation", automation: "ahp-automation:/gone", run: "ahp-automation-run:/gone/run_9" });
  });
});
