import type {
  AutomationCapabilities,
  AutomationDefinition,
  AutomationEntry,
  AutomationRunState,
  AutomationRunSummary,
  AutomationState,
  SessionState,
} from "@microsoft/agent-host-protocol";
import type { HydraRest, Schedule, ScheduleRun, ScheduleTarget, ScheduleTrigger } from "../hydra/rest.js";
import type { ActionDecision } from "../protocol/backend.js";
import { AUTOMATIONS_URI, AUTOMATION_PREFIX, AUTOMATION_RUN_PREFIX } from "../protocol/channels.js";
import type { ProtocolCore } from "../protocol/core.js";
import { runStream } from "../hydra/session-stream.js";
import { ErrorCodes, RpcError } from "../rpc/peer.js";
import { logger } from "../util/log.js";
import type { Catalog } from "./catalog.js";
import { isModelBound, modelConfigKey, optionIdOf, optionOfModelKey, propertyId } from "./config.js";
import { cwdToUri, uriToCwd } from "./ids.js";

const log = logger("automations");

const RUN_HISTORY_LIMIT = 50;
const ONE_YEAR_MS = 365 * 24 * 60 * 60_000;
// Where a schedule keeps what AHP knows about it that Hydra has no field for.
const META_KEY = "hydra-acp/ahp";

const action = (value: Record<string, unknown>) => value as never;

interface AhpMeta {
  resource?: string;
  definitionMeta?: Record<string, unknown>;
  // The client's own session settings, which VS Code must get back to consider an edit saved.
  sessionConfig?: Record<string, unknown>;
}

export interface AutomationsOptions {
  rest: HydraRest;
  catalog: Catalog;
  // The name Hydra runs this extension under, which is what it records as the owner of schedules made here.
  extensionName: string;
}

interface ScheduleFrame {
  schedules: Schedule[];
  removed: string[];
}

function toFrame(raw: unknown): ScheduleFrame {
  const body = raw as Partial<ScheduleFrame>;
  return { schedules: body.schedules ?? [], removed: body.removed ?? [] };
}

class Invalid extends Error {}

function foreignSettings(template: AutomationDefinition["session"]): Record<string, unknown> | undefined {
  const foreign = Object.entries(template.config ?? {}).filter(([property]) => optionIdOf(property) === undefined);
  return foreign.length > 0 ? Object.fromEntries(foreign) : undefined;
}

function metaOf(schedule: Schedule): AhpMeta {
  return (schedule._meta?.[META_KEY] ?? {}) as AhpMeta;
}

function resourceOf(schedule: Schedule): string {
  return metaOf(schedule).resource ?? `${AUTOMATION_PREFIX}${schedule.id}`;
}

function runUri(scheduleId: string, runId: string): string {
  return `${AUTOMATION_RUN_PREFIX}${scheduleId}/${runId}`;
}

function parseRunUri(uri: string): { scheduleId: string; runId: string } | undefined {
  const [scheduleId, runId, extra] = uri.slice(AUTOMATION_RUN_PREFIX.length).split("/");
  return scheduleId && runId && extra === undefined ? { scheduleId, runId } : undefined;
}

function lifecycleOf(run: ScheduleRun): Record<string, unknown> {
  const createdAt = run.createdAt;
  const startedAt = run.startedAt ?? createdAt;
  const completedAt = run.completedAt ?? startedAt;
  switch (run.status) {
    case "pending":
      return { status: "pending", createdAt };
    case "running":
      return { status: "running", createdAt, startedAt };
    case "completed":
      return { status: "completed", createdAt, startedAt, completedAt };
    case "cancelled":
      return { status: "cancelled", createdAt, ...(run.startedAt ? { startedAt } : {}), completedAt };
    case "failed":
      return {
        status: "failed",
        createdAt,
        ...(run.startedAt ? { startedAt } : {}),
        completedAt,
        error: { errorType: "ScheduleRunFailed", message: run.error ?? "the run failed" },
      };
  }
}

function originOf(run: ScheduleRun): Record<string, unknown> {
  if (run.origin === "manual") {
    return { kind: "manual" };
  }
  return {
    kind: "trigger",
    triggerId: run.triggerId ?? "",
    ...(run.scheduledFor ? { scheduledFor: run.scheduledFor } : {}),
    ...(run.catchUp ? { catchUp: true } : {}),
  };
}

// AHP has no one-time trigger, so a pending one reads as the matching date, allowed to run once.
function oneTimeExpression(time: number): { expression: string; timeZone: string } {
  const date = new Date(time);
  return {
    expression: `${date.getMinutes()} ${date.getHours()} ${date.getDate()} ${date.getMonth() + 1} *`,
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
  };
}

// Schedules as AHP automations: the catalogue channel, a channel per run, and the writes back to Hydra.
export class Automations {
  capabilities: AutomationCapabilities | undefined;
  private core!: ProtocolCore;
  private schedules: Schedule[] = [];
  private refreshing: Promise<void> = Promise.resolve();
  private readonly abort = new AbortController();
  // Set while the next frame holds every schedule, as a connection's first does.
  private whole = true;
  private readonly openRuns = new Set<string>();
  // Run sessions the catalog has already been asked to look for, so a deleted one is not sought on every refresh.
  private readonly sought = new Set<string>();

  constructor(private readonly options: AutomationsOptions) {}

  async start(core: ProtocolCore): Promise<void> {
    this.core = core;
    try {
      this.schedules = (await this.options.rest.listSchedules()).schedules;
    } catch (err) {
      log.info("this daemon serves no schedules, so no automations", err instanceof Error ? err.message : err);
      return;
    }
    // VS Code's "Same Chat". Newer than the protocol package's types.
    this.capabilities = {
      create: {},
      schedules: {},
      runCancellation: {},
      runHistoryLimit: RUN_HISTORY_LIMIT,
      targets: { previousSession: {} },
    } as AutomationCapabilities;
    core.createChannel(AUTOMATIONS_URI, { entries: this.listed().map((schedule) => this.entryOf(schedule)) } as AutomationState);
    // A run's session can reach the catalog after the run does, and only then can be linked.
    this.options.catalog.onChange(() => this.publishChanges());
    void runStream(
      {
        open: (_since, signal) => this.options.rest.streamSchedules(signal),
        signal: this.abort.signal,
        onFrame: (frame) => void this.applyFrame(frame),
        onDisconnect: () => {
          this.whole = true;
        },
      },
      toFrame,
    ).then((outcome) => {
      if (outcome === "unsupported") {
        log.warn("this daemon has no schedule stream, so automations only update on use; restart or upgrade it");
      }
    });
  }

  stop(): void {
    this.abort.abort();
  }

  private applyFrame(frame: ScheduleFrame): Promise<void> {
    // A schedule removed while the stream was down is named by no later frame.
    const whole = this.whole;
    this.whole = false;
    return this.update(async () => {
      const next = new Map(whole ? [] : this.schedules.map((schedule) => [schedule.id, schedule]));
      for (const schedule of frame.schedules) {
        next.set(schedule.id, schedule);
      }
      for (const id of frame.removed) {
        next.delete(id);
      }
      return [...next.values()];
    });
  }

  // Reads the schedules now rather than waiting for the stream, after a write or before acting on one.
  refresh(): Promise<void> {
    return this.update(async () => (await this.options.rest.listSchedules()).schedules);
  }

  // Queued, so that a refresh asked for after a write never publishes what was read before it.
  private update(read: () => Promise<Schedule[]>): Promise<void> {
    this.refreshing = this.refreshing.then(async () => {
      if (!this.capabilities) {
        return;
      }
      try {
        this.schedules = await read();
        await this.findRunSessions();
        this.publishChanges();
      } catch (err) {
        log.warn("reading schedules failed", err instanceof Error ? err.message : err);
      }
    });
    return this.refreshing;
  }

  // A client opens a run's session as soon as it is linked, so the catalog has to hold it first.
  private async findRunSessions(): Promise<void> {
    const unknown = this.schedules
      .flatMap((schedule) => schedule.runs.map((run) => run.sessionId))
      .filter((id): id is string => id !== undefined && !this.sought.has(id) && !this.options.catalog.entry(id));
    if (unknown.length === 0) {
      return;
    }
    for (const id of unknown) {
      this.sought.add(id);
    }
    await this.options.catalog.pollAgain();
  }

  // A finished one-time schedule is still held, for its runs, but not offered.
  private listed(): Schedule[] {
    return this.schedules.filter(
      (schedule) =>
        !(
          schedule.ranAt !== undefined &&
          schedule.triggers.length > 0 &&
          schedule.triggers.every((trigger) => trigger.kind === "at" && trigger.nextRunAt === undefined)
        ),
    );
  }

  private publishChanges(): void {
    const held = new Map(
      (this.core.store.state(AUTOMATIONS_URI) as AutomationState).entries.map((entry) => [entry.resource, entry]),
    );
    for (const schedule of this.listed()) {
      const entry = this.entryOf(schedule);
      if (JSON.stringify(held.get(entry.resource)) !== JSON.stringify(entry)) {
        this.core.publish(AUTOMATIONS_URI, action({ type: "automation/set", automation: entry }));
      }
      held.delete(entry.resource);
    }
    for (const resource of held.keys()) {
      this.core.publish(AUTOMATIONS_URI, action({ type: "automation/removed", resource }));
    }
    for (const uri of this.openRuns) {
      this.publishRun(uri);
    }
  }

  private publishRun(uri: string): void {
    const next = this.runState(uri);
    const held = this.core.store.state(uri) as AutomationRunState | undefined;
    if (!next || !held) {
      return;
    }
    const session = next.primarySession;
    if (session && held.primarySession !== session) {
      this.core.publish(uri, action({ type: "automationRun/sessionSet", session }));
      this.core.publish(uri, action({ type: "automationRun/primarySessionChanged", primarySession: session }));
    }
    if (JSON.stringify(held.lifecycle) !== JSON.stringify(next.lifecycle)) {
      this.core.publish(uri, action({ type: "automationRun/lifecycleChanged", lifecycle: next.lifecycle }));
    }
  }

  private find(resource: string): Schedule | undefined {
    return this.schedules.find((schedule) => resourceOf(schedule) === resource);
  }

  private owns(schedule: Schedule): boolean {
    return schedule.owner.kind === "extension" && schedule.owner.name === this.options.extensionName;
  }

  // A schedule an agent made was made for the user, who may change it from here.
  private manages(schedule: Schedule): boolean {
    return this.owns(schedule) || schedule.owner.kind === "session";
  }

  private defaultProvider(): string | undefined {
    return this.options.catalog.agents()[0]?.provider;
  }

  private summaryOf(schedule: Schedule, run: ScheduleRun): AutomationRunSummary {
    // Only a listed session can be opened, so an ancillary or deleted one is not linked.
    const session = run.sessionId && this.options.catalog.isListed(run.sessionId) ? this.options.catalog.groupOf(run.sessionId) : undefined;
    return {
      resource: runUri(schedule.id, run.id),
      automation: resourceOf(schedule),
      origin: originOf(run),
      lifecycle: lifecycleOf(run),
      ...(session ? { primarySession: session } : {}),
      sessionCount: session ? 1 : 0,
    } as unknown as AutomationRunSummary;
  }

  private templateOf(target: ScheduleTarget, foreign?: Record<string, unknown>): Record<string, unknown> {
    const { agentId, cwd, model, config } = target.new;
    const provider = agentId ?? this.defaultProvider();
    const settings: Record<string, unknown> = { ...foreign };
    const modelConfig: Record<string, string> = {};
    for (const [id, value] of Object.entries(config ?? {})) {
      if (isModelBound(id) || id === "mode") {
        modelConfig[modelConfigKey(id)] = value;
      } else {
        settings[propertyId(id)] = value;
      }
    }
    return {
      ...(provider ? { provider } : {}),
      ...(model ? { model: { id: model, ...(Object.keys(modelConfig).length > 0 ? { config: modelConfig } : {}) } } : {}),
      ...(cwd ? { workingDirectories: [cwdToUri(cwd)] } : {}),
      ...(Object.keys(settings).length > 0 ? { config: settings } : {}),
    };
  }

  private definitionOf(schedule: Schedule): AutomationDefinition {
    const owner = schedule.owner;
    const label = this.owns(schedule) || owner.kind === "user" || owner.kind === "session" ? undefined : owner.name;
    const conditions: Array<Record<string, unknown>> = [];
    const triggers: Array<Record<string, unknown>> = [];
    for (const trigger of schedule.triggers) {
      const id = trigger.id ?? "";
      const misfire = trigger.misfire ? { misfirePolicy: trigger.misfire } : {};
      if (trigger.kind === "cron") {
        triggers.push({ id, kind: "schedule", schedule: { expression: trigger.expression, timeZone: trigger.timeZone }, ...misfire });
      } else if (trigger.nextRunAt && Date.parse(trigger.nextRunAt) - Date.now() < ONE_YEAR_MS) {
        triggers.push({ id, kind: "schedule", schedule: oneTimeExpression(Date.parse(trigger.nextRunAt)), ...misfire });
        if (schedule.triggers.length === 1 && schedule.disableAfterRuns === undefined) {
          conditions.push({ kind: "afterRuns", max: schedule.runCount + 1 });
        }
      }
    }
    if (schedule.disableAfterRuns !== undefined) {
      conditions.push({ kind: "afterRuns", max: schedule.disableAfterRuns });
    }
    if (schedule.disableAfterDate !== undefined) {
      conditions.push({ kind: "afterDate", date: schedule.disableAfterDate });
    }
    const meta = metaOf(schedule).definitionMeta;
    return {
      title: label ? `${schedule.title} (${label})` : schedule.title,
      message: { text: schedule.prompt, origin: { kind: "automation" } },
      session: this.templateOf(schedule.target, metaOf(schedule).sessionConfig),
      target: { kind: schedule.target.reuse ? "previousSession" : "newSession" },
      enabled: schedule.enabled,
      triggers,
      ...(conditions.length > 0 ? { disableConditions: conditions } : {}),
      ...(meta ? { _meta: meta } : {}),
    } as unknown as AutomationDefinition;
  }

  private entryOf(schedule: Schedule): AutomationEntry {
    const operations = this.manages(schedule) ? ["update", "remove", "run"] : ["run"];
    return {
      resource: resourceOf(schedule),
      definition: this.definitionOf(schedule),
      ...(schedule.nextRunAt ? { nextRunAt: schedule.nextRunAt } : {}),
      ...(schedule.disableAfterRuns !== undefined ? { runCount: schedule.runCount } : {}),
      runs: [...schedule.runs].reverse().map((run) => this.summaryOf(schedule, run)),
      operations,
      createdAt: schedule.createdAt,
      modifiedAt: schedule.updatedAt,
      _meta: {
        "hydra-acp/schedule": {
          id: schedule.id,
          owner: schedule.owner,
          ...(schedule.suspended ? { suspended: schedule.suspended } : {}),
          ...(schedule.waitingOn ? { waitingOn: schedule.waitingOn } : {}),
        },
      },
    } as unknown as AutomationEntry;
  }

  private runState(uri: string): AutomationRunState | undefined {
    const parsed = parseRunUri(uri);
    const schedule = this.schedules.find((candidate) => candidate.id === parsed?.scheduleId);
    const run = schedule?.runs.find((candidate) => candidate.id === parsed?.runId);
    if (!schedule || !run) {
      return undefined;
    }
    const { sessionCount: _count, ...summary } = this.summaryOf(schedule, run);
    return { ...summary, sessions: summary.primarySession ? [summary.primarySession] : [] } as AutomationRunState;
  }

  // Where a session came from, when a run of a schedule created it. The schedule may be gone by now.
  sessionOrigin(hydraId: string): SessionState["origin"] {
    const by = this.options.catalog.entry(hydraId)?.scheduledBy;
    if (!by) {
      return undefined;
    }
    const schedule = this.schedules.find((candidate) => candidate.id === by.scheduleId);
    const automation = schedule ? resourceOf(schedule) : `${AUTOMATION_PREFIX}${by.scheduleId}`;
    return { kind: "automation", automation, run: runUri(by.scheduleId, by.runId) } as unknown as SessionState["origin"];
  }

  async attachRun(uri: string): Promise<void> {
    if (!this.runState(uri)) {
      await this.refresh();
    }
    const state = this.runState(uri);
    if (state && !this.core.store.has(uri)) {
      this.core.createChannel(uri, state);
      this.openRuns.add(uri);
    }
  }

  detachRun(uri: string): void {
    this.openRuns.delete(uri);
    this.core.removeChannel(uri);
  }

  async handleAction(channel: string, next: { type: string } & Record<string, unknown>): Promise<ActionDecision> {
    try {
      if (channel === AUTOMATIONS_URI) {
        await this.handleCatalogueAction(next);
      } else {
        await this.cancel(channel, next.type);
      }
      return { accept: true };
    } catch (err) {
      return { accept: false, reason: err instanceof Error ? err.message : String(err) };
    }
  }

  private async handleCatalogueAction(next: { type: string } & Record<string, unknown>): Promise<void> {
    const resource = next.resource;
    if (typeof resource !== "string" || !resource.startsWith(AUTOMATION_PREFIX)) {
      throw new Invalid(`resource must be an ${AUTOMATION_PREFIX} URI`);
    }
    await this.refresh();
    const schedule = this.find(resource);
    switch (next.type) {
      case "automation/createRequested": {
        if (schedule) {
          throw new Invalid("that automation already exists");
        }
        const definition = (next.definition ?? {}) as Partial<AutomationDefinition>;
        for (const key of ["title", "message", "session", "enabled", "triggers"] as const) {
          if (definition[key] === undefined) {
            throw new Invalid(`definition.${key} is required`);
          }
        }
        const created = this.fieldsOf(definition);
        this.applyTargetKind(created, definition);
        const sessionConfig = foreignSettings(definition.session!);
        await this.options.rest.createSchedule({
          ...created,
          _meta: {
            [META_KEY]: {
              resource,
              ...(definition._meta ? { definitionMeta: definition._meta } : {}),
              ...(sessionConfig ? { sessionConfig } : {}),
            },
          },
        });
        break;
      }
      case "automation/updateRequested": {
        if (!schedule) {
          throw new Invalid("no such automation");
        }
        this.requireOperation(schedule, "update");
        const changes = (next.changes ?? {}) as Partial<AutomationDefinition>;
        const fields = this.fieldsOf(changes);
        this.applyTargetKind(fields, changes, schedule.target);
        if (changes.disableConditions !== undefined) {
          fields.disableAfterRuns ??= null;
          fields.disableAfterDate ??= null;
        }
        if (changes._meta !== undefined || changes.session !== undefined) {
          const meta: AhpMeta = { ...metaOf(schedule) };
          if (changes._meta !== undefined) {
            meta.definitionMeta = changes._meta;
          }
          if (changes.session !== undefined) {
            meta.sessionConfig = foreignSettings(changes.session);
          }
          fields._meta = { ...schedule._meta, [META_KEY]: meta };
        }
        await this.options.rest.patchSchedule(schedule.id, fields);
        break;
      }
      case "automation/removed": {
        if (!schedule) {
          return;
        }
        this.requireOperation(schedule, "remove");
        await this.options.rest.deleteSchedule(schedule.id);
        // The accepted action takes the entry out of the channel.
        return;
      }
      default:
        throw new Invalid("this host does not accept that action");
    }
    await this.refresh();
  }

  private requireOperation(schedule: Schedule, operation: "update" | "remove"): void {
    if (!(this.entryOf(schedule).operations as string[]).includes(operation)) {
      throw new Invalid(`this automation belongs to something else and cannot be changed here (${operation})`);
    }
  }

  // The Hydra fields for whichever parts of a definition are given.
  private fieldsOf(definition: Partial<AutomationDefinition>): Record<string, unknown> {
    const fields: Record<string, unknown> = {};
    if (definition.title !== undefined) {
      fields.title = definition.title;
    }
    if (definition.message !== undefined) {
      const message = definition.message as { text?: unknown; origin?: { kind?: string }; attachments?: unknown[] };
      if (message.origin?.kind !== "automation") {
        throw new Invalid("the message origin must be automation");
      }
      if (message.attachments?.length) {
        throw new Invalid("Hydra cannot attach files to a scheduled prompt");
      }
      if (typeof message.text !== "string" || message.text === "") {
        throw new Invalid("the message is empty");
      }
      fields.prompt = message.text;
    }
    if (definition.session !== undefined) {
      fields.target = this.targetOf(definition.session);
    }
    if (definition.enabled !== undefined) {
      fields.enabled = definition.enabled;
    }
    if (definition.triggers !== undefined) {
      fields.triggers = definition.triggers.map((raw): ScheduleTrigger => {
        const trigger = raw as unknown as { id?: string; kind: string; schedule?: { expression: string; timeZone: string }; misfirePolicy?: "runOnce" | "skip" };
        if (trigger.kind !== "schedule" || !trigger.schedule) {
          throw new Invalid("only schedule triggers are supported");
        }
        return {
          ...(trigger.id ? { id: trigger.id } : {}),
          kind: "cron",
          expression: trigger.schedule.expression,
          timeZone: trigger.schedule.timeZone,
          ...(trigger.misfirePolicy ? { misfire: trigger.misfirePolicy } : {}),
        };
      });
    }
    const seen = new Set<string>();
    for (const condition of definition.disableConditions ?? []) {
      const { kind, max, date } = condition as unknown as { kind: string; max?: number; date?: string };
      if (seen.has(kind)) {
        throw new Invalid(`${kind} is given twice`);
      }
      seen.add(kind);
      if (kind === "afterRuns") {
        fields.disableAfterRuns = max;
      } else if (kind === "afterDate") {
        fields.disableAfterDate = date;
      } else {
        throw new Invalid(`unknown disable condition: ${kind}`);
      }
    }
    return fields;
  }

  // Whether runs share a session is a field beside the session template, and either can change alone.
  private applyTargetKind(fields: Record<string, unknown>, definition: Partial<AutomationDefinition>, held?: ScheduleTarget): void {
    const kind = (definition as { target?: { kind?: string } }).target?.kind;
    if (kind !== undefined && kind !== "newSession" && kind !== "previousSession") {
      throw new Invalid(`this host cannot run an automation in a ${kind}`);
    }
    const target = (fields.target ?? held) as ScheduleTarget | undefined;
    if (!target || (kind === undefined && fields.target === undefined)) {
      return;
    }
    const reuse = kind === undefined ? held?.reuse === true : kind === "previousSession";
    fields.target = { new: target.new, ...(reuse ? { reuse } : {}) };
  }

  private targetOf(template: AutomationDefinition["session"]): ScheduleTarget {
    const { provider, model, agent, workingDirectories, config, customizations } = template;
    if (agent) {
      throw new Invalid("Hydra cannot run a scheduled prompt under a custom agent");
    }
    if (customizations?.length) {
      throw new Invalid("this host does not take customizations");
    }
    if (provider !== undefined && !this.options.catalog.hasAgent(provider)) {
      throw new Invalid(`no agent for provider ${provider}`);
    }
    if ((workingDirectories?.length ?? 0) > 1) {
      throw new Invalid("a schedule runs in one directory");
    }
    const directory = workingDirectories?.[0];
    const cwd = directory === undefined ? undefined : uriToCwd(directory);
    if (directory !== undefined && !cwd) {
      throw new Invalid("workingDirectories must be file: URIs");
    }
    if (config?.isolation === "worktree" || config?.target === "worktree") {
      throw new Invalid("schedules cannot start in a worktree");
    }
    const options: Record<string, string> = {};
    for (const [property, value] of Object.entries(config ?? {})) {
      // VS Code sends settings of its own alongside ours, which are not Hydra's.
      const id = optionIdOf(property);
      if (id !== undefined && typeof value === "string") {
        options[id] = value;
      }
    }
    const known = this.options.catalog.knownConfigFor(provider);
    for (const [key, value] of Object.entries(model?.config ?? {})) {
      const id = optionOfModelKey(known, key)?.id;
      if (id !== undefined && typeof value === "string") {
        options[id] = value;
      }
    }
    return {
      new: {
        ...(provider ? { agentId: provider } : {}),
        ...(cwd ? { cwd } : {}),
        ...(model?.id ? { model: model.id } : {}),
        ...(Object.keys(options).length > 0 ? { config: options } : {}),
      },
    };
  }

  private async cancel(channel: string, type: string): Promise<void> {
    const parsed = parseRunUri(channel);
    if (type !== "automationRun/cancelRequested" || !parsed) {
      throw new Invalid("this host does not accept that action");
    }
    const state = this.runState(channel);
    if (!state || (state.lifecycle.status !== "pending" && state.lifecycle.status !== "running")) {
      throw new Invalid("the run is not in progress");
    }
    const schedule = this.schedules.find((candidate) => candidate.id === parsed.scheduleId) as Schedule;
    if (!this.manages(schedule)) {
      throw new Invalid("only the schedule's owner can cancel its run");
    }
    await this.options.rest.cancelScheduleRun(parsed.scheduleId, parsed.runId);
    await this.refresh();
  }

  handles(method: string): boolean {
    return method === "runAutomation" || method === "fetchAutomationRuns" || method === "listAutomationTriggerDefinitions";
  }

  async handleCommand(method: string, params: Record<string, unknown>): Promise<unknown> {
    if (!this.capabilities) {
      throw new RpcError(ErrorCodes.MethodNotFound, `method not found: ${method}`);
    }
    if (method === "listAutomationTriggerDefinitions") {
      return { items: [] };
    }
    if (method === "fetchAutomationRuns") {
      // Every retained run is already in the entry.
      return {};
    }
    const { automation, requestId } = params;
    if (typeof automation !== "string" || typeof requestId !== "string" || requestId === "") {
      throw new RpcError(ErrorCodes.InvalidParams, "automation and requestId are required");
    }
    await this.refresh();
    const schedule = this.find(automation);
    if (!schedule) {
      throw new RpcError(ErrorCodes.InvalidParams, "no such automation");
    }
    let runId: string;
    try {
      runId = (await this.options.rest.runSchedule(schedule.id, requestId)).runId;
    } catch (err) {
      throw new RpcError(ErrorCodes.InternalError, err instanceof Error ? err.message : String(err));
    }
    await this.refresh();
    return { resource: runUri(schedule.id, runId) };
  }
}
