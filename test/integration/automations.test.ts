import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AutomationEntry, AutomationState } from "@microsoft/agent-host-protocol";
import { connectAhp, Driver, type AhpConnection } from "../support/driver.js";
import { ScratchDaemon, until, WORK_URI } from "../support/scratch.js";

const CATALOGUE = "ahp-automations://";
const RESOURCE = "ahp-automation:/integration";

describe("automations against a scratch daemon", () => {
  let daemon: ScratchDaemon;
  let driver: Driver;
  let ahp: AhpConnection;
  let served = false;

  beforeAll(async () => {
    daemon = await ScratchDaemon.create({ name: "automations" });
    driver = await Driver.open(daemon);
    ahp = await connectAhp(daemon, driver, await driver.newSession());
    // A daemon built before schedules answers 404, and then there is nothing here to test.
    served = await daemon.admin.listSchedules().then(() => true, () => false);
  });

  afterAll(async () => {
    await ahp.session.shutdown();
    driver.close();
    await daemon.destroy();
  });

  async function entry(): Promise<AutomationEntry | undefined> {
    const result = await ahp.session.client.subscribe(CATALOGUE);
    return (result.result.snapshot?.state as AutomationState).entries.find((candidate) => candidate.resource === RESOURCE);
  }

  it("creates a schedule it owns, runs it, and removes it", async (context) => {
    if (!served) {
      context.skip();
    }
    await ahp.session.client.subscribe(CATALOGUE);
    ahp.session.client.dispatch(CATALOGUE, {
      type: "automation/createRequested",
      resource: RESOURCE,
      definition: {
        title: "Integration",
        message: { text: "ping", origin: { kind: "automation" } },
        session: { provider: "fake", workingDirectories: [WORK_URI] },
        enabled: true,
        triggers: [{ id: "t", kind: "schedule", schedule: { expression: "0 3 1 1 *", timeZone: "UTC" } }],
      },
    } as never);
    const created = await until("automation created", entry);
    expect(created.operations).toEqual(["update", "remove", "run"]);
    expect(created.nextRunAt).toBeDefined();
    const [schedule] = (await daemon.admin.listSchedules()).schedules;
    expect(schedule?.owner).toEqual({ kind: "extension", name: "ahp" });

    const request = { channel: CATALOGUE, automation: RESOURCE, requestId: "once" };
    const first = (await ahp.session.client.request("runAutomation" as never, request as never)) as unknown as { resource: string };
    const again = (await ahp.session.client.request("runAutomation" as never, request as never)) as unknown as { resource: string };
    expect(again.resource).toBe(first.resource);
    // The link arrives once the session is listed, which can be after the run completes.
    const run = await until("run completed and linked", async () => {
      const found = (await entry())?.runs.find((candidate) => candidate.resource === first.resource);
      return found?.lifecycle.status === "completed" && found.primarySession ? found : undefined;
    });
    const opened = await ahp.session.client.subscribe(run.primarySession as string);
    expect((opened.result.snapshot?.state as { origin?: unknown }).origin).toEqual({ kind: "automation", automation: RESOURCE, run: first.resource });

    // A change made outside this client arrives on its own, over the schedule stream.
    await daemon.admin.patchSchedule(schedule?.id as string, { title: "Renamed" });
    await ahp.session.waitFor((envelope) => (envelope.action as { automation?: { definition?: { title?: string } } }).automation?.definition?.title === "Renamed", 10_000);

    ahp.session.client.dispatch(CATALOGUE, { type: "automation/removed", resource: RESOURCE } as never);
    await until("schedule deleted", async () => (await daemon.admin.listSchedules()).schedules.length === 0);
  });
});
