import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { FSWatcher } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ResourceWatchService } from "../src/files/watch.js";
import type { ClientContext } from "../src/protocol/backend.js";
import type { ProtocolCore } from "../src/protocol/core.js";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let dir: string | undefined;
let service: ResourceWatchService | undefined;

afterEach(() => {
  service?.stop();
  service = undefined;
  if (dir) {
    rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  }
});

// A watch over a real directory whose OS events the test fires by hand.
async function watchedRoot(onActivity: (path: string) => void, options: { nativeRecursive?: boolean; maxDirectories?: number } = {}) {
  dir = mkdtempSync(join(tmpdir(), "ahp-activity-"));
  mkdirSync(join(dir, "src"));
  const listeners = new Map<string, (event: string, name: string | null) => void>();
  const published: Array<{ uri: string; type: string }> = [];
  const channels = new Set<string>();
  const core = {
    store: channels,
    createChannel: (uri: string) => channels.add(uri),
    removeChannel: (uri: string) => channels.delete(uri),
    publish: (_uri: string, action: { changes: { items: Array<{ uri: string; type: string }> } }) => published.push(...action.changes.items),
    hasSubscribers: () => true,
  } as unknown as ProtocolCore;
  service = new ResourceWatchService({
    files: { authorizeWatch: async () => dir as string } as never,
    watch: (path, listener) => {
      listeners.set(path, listener as never);
      return { on: () => undefined, close: () => undefined } as unknown as FSWatcher;
    },
    debounceMs: 5,
    nativeRecursive: false,
    ...options,
    onActivity,
  });
  service.start(core);
  const client = { token: { level: "full" } } as unknown as ClientContext;
  const { channel } = await service.handle("createResourceWatch", { uri: `file://${dir}`, recursive: true }, client);
  await service.attach(channel);
  return { root: dir, listeners, published, channel };
}

describe("resource watch activity", () => {
  it("reports a change under a watched tree to the activity hook", async () => {
    const seen: string[] = [];
    const { root, listeners } = await watchedRoot((path) => seen.push(path));
    listeners.get(join(root, "src"))?.("change", "a.ts");
    await sleep(20);
    expect(seen).toEqual([join(root, "src", "a.ts")]);
  });

  it("does not report version-control or package directories", async () => {
    const seen: string[] = [];
    const { root, listeners } = await watchedRoot((path) => seen.push(path));
    listeners.get(root)?.("change", ".git");
    listeners.get(root)?.("change", "node_modules");
    await sleep(20);
    expect(seen).toEqual([]);
  });
});

describe("native recursive watch", () => {
  const type = (published: Array<{ uri: string; type: string }>, name: string) =>
    published.filter((change) => change.uri.endsWith(name)).map((change) => change.type);

  it("covers the tree with one OS watcher and filters by path", async () => {
    const seen: string[] = [];
    const { root, listeners } = await watchedRoot((path) => seen.push(path), { nativeRecursive: true });
    expect([...listeners.keys()]).toEqual([root]);
    listeners.get(root)?.("change", join("src", "a.ts"));
    listeners.get(root)?.("change", join("src", "node_modules", "pkg", "index.js"));
    expect(seen).toEqual([join(root, "src", "a.ts")]);
  });

  it("reports a directory moved into the tree with its contents, each once", async () => {
    const { root, listeners, published } = await watchedRoot(() => undefined, { nativeRecursive: true });
    mkdirSync(join(root, "moved"));
    writeFileSync(join(root, "moved", "in.txt"), "x");
    listeners.get(root)?.("rename", "moved");
    await vi.waitFor(() => expect(type(published, "/moved/in.txt")).toEqual(["added"]));
    expect(type(published, "/moved")).toEqual(["added"]);
  });

  it("still reports changes below the directories it listed", async () => {
    const { root, listeners, published } = await watchedRoot(() => undefined, { nativeRecursive: true, maxDirectories: 1 });
    writeFileSync(join(root, "src", "old.ts"), "x");
    listeners.get(root)?.("change", join("src", "old.ts"));
    listeners.get(root)?.("rename", join("src", "gone.ts"));
    await vi.waitFor(() => expect(type(published, "/src/gone.ts")).toEqual(["deleted"]));
    expect(type(published, "/src/old.ts")).toEqual(["updated"]);
  });
});
