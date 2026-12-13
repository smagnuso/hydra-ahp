import { execFile } from "node:child_process";
import { readFile, realpath, stat } from "node:fs/promises";
import { join, resolve } from "node:path";

const MAX_BUFFER = 64 * 1024 * 1024;
// Untracked files are counted line by line; past this size they are shown without a count.
const MAX_COUNTED_BYTES = 1024 * 1024;

export interface ChangedFile {
  // Path relative to the repository root, as git prints it.
  path: string;
  inHead: boolean;
  onDisk: boolean;
  added?: number;
  removed?: number;
}

export interface WorkingChanges {
  root: string;
  files: ChangedFile[];
}

// Optional locks off, so polling never holds index.lock against the user's own git commands.
const GIT_ENV = { ...process.env, GIT_OPTIONAL_LOCKS: "0" };

function git(cwd: string, args: string[]): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    execFile("git", args, { cwd, env: GIT_ENV, maxBuffer: MAX_BUFFER, encoding: "buffer" }, (err, stdout) => {
      if (err) {
        reject(err);
        return;
      }
      resolve(stdout);
    });
  });
}

function fields(output: Buffer): string[] {
  return output.toString("utf8").split("\0").filter((entry) => entry !== "");
}

// Prefers the root reached by walking up from cwd, so files keep the path the session uses rather than the one
// --show-toplevel resolves symlinks to; a cwd that is itself a symlink into the repository gets git's own root.
export async function repoRoot(cwd: string): Promise<string | undefined> {
  try {
    const [top, prefix] = (await git(cwd, ["rev-parse", "--show-toplevel", "--show-prefix"])).toString("utf8").split("\n");
    if (!top) {
      return undefined;
    }
    const depth = (prefix ?? "").split("/").filter((segment) => segment !== "").length;
    const walked = resolve(cwd, ...Array<string>(depth).fill(".."));
    return (await sameDirectory(walked, top)) ? walked : top;
  } catch {
    return undefined;
  }
}

// The branch HEAD is on; undefined when detached or outside a repository.
export async function currentBranch(cwd: string): Promise<string | undefined> {
  try {
    const name = (await git(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"])).toString("utf8").trim();
    return name === "" ? undefined : name;
  } catch {
    return undefined;
  }
}

// Local and remote branches whose name contains the query, the current one first; hydra's own workspace branches are left out.
export async function branchNames(cwd: string, query: string, limit: number): Promise<string[]> {
  try {
    const out = (await git(cwd, ["for-each-ref", "--format=%(refname:short)", "--sort=-committerdate", "refs/heads", "refs/remotes"])).toString("utf8");
    const needle = query.toLowerCase();
    const names = out
      .split("\n")
      .filter((name) => name !== "" && !name.endsWith("/HEAD") && !name.startsWith("hydra/") && name.toLowerCase().includes(needle));
    const current = await currentBranch(cwd);
    const ordered = current !== undefined && names.includes(current) ? [current, ...names.filter((name) => name !== current)] : names;
    return ordered.slice(0, limit);
  } catch {
    return [];
  }
}

async function sameDirectory(a: string, b: string): Promise<boolean> {
  try {
    return (await realpath(a)) === (await realpath(b));
  } catch {
    return false;
  }
}

async function hasHead(root: string): Promise<boolean> {
  try {
    await git(root, ["rev-parse", "--verify", "--quiet", "HEAD"]);
    return true;
  } catch {
    return false;
  }
}

// What differs from HEAD in the working tree, staged or not, untracked files included; undefined outside a repository.
export async function workingChanges(cwd: string): Promise<WorkingChanges | undefined> {
  const root = await repoRoot(cwd);
  if (!root) {
    return undefined;
  }
  const headExists = await hasHead(root);
  const status = fields(await git(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames"]));
  const counts = new Map<string, { added?: number; removed?: number }>();
  if (headExists) {
    const numstat = fields(await git(root, ["diff", "HEAD", "--numstat", "-z", "--no-renames"]));
    for (const line of numstat) {
      const [added, removed, path] = line.split("\t");
      if (path === undefined) {
        continue;
      }
      counts.set(path, {
        ...(added !== "-" ? { added: Number(added) } : {}),
        ...(removed !== "-" ? { removed: Number(removed) } : {}),
      });
    }
  }
  const files: ChangedFile[] = [];
  for (const entry of status) {
    const index = entry[0];
    const tree = entry[1];
    const path = entry.slice(3);
    const inHead = headExists && entry.slice(0, 2) !== "??" && index !== "A";
    const onDisk = index !== "D" && tree !== "D";
    if (!inHead && !onDisk) {
      continue;
    }
    const counted = counts.get(path) ?? (inHead ? {} : await countLines(join(root, path)));
    files.push({ path, inHead, onDisk, ...counted });
  }
  return { root, files };
}

async function countLines(file: string): Promise<{ added?: number }> {
  try {
    if ((await stat(file)).size > MAX_COUNTED_BYTES) {
      return {};
    }
    const bytes = await readFile(file);
    if (bytes.includes(0)) {
      return {};
    }
    const text = bytes.toString("utf8");
    if (text === "") {
      return { added: 0 };
    }
    return { added: text.split("\n").length - (text.endsWith("\n") ? 1 : 0) };
  } catch {
    return {};
  }
}

// A file's content at a revision, HEAD or a commit sha.
export async function contentAt(root: string, rev: string, path: string): Promise<Buffer> {
  return git(root, ["show", `${rev}:${path}`]);
}
