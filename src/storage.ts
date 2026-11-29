// Copyright 2026 Mounir IDRASSI
// SPDX-License-Identifier: Apache-2.0

import { link, lstat, mkdir, mkdtemp, realpath, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { command, type Command } from "./transport.ts";

// Reports go in the repository's Git directory, which Git never tracks or pushes and linked worktrees share.
export async function reportPath(
  root: string,
  inventory: { start: number; end: number; capturedAt: string },
  signal?: AbortSignal,
  cmd: Command = command,
): Promise<string> {
  const result = await cmd("git", ["rev-parse", "--git-common-dir"], { cwd: root, signal });
  const gitDir = result.stdout.replace(/\r?\n$/, "");
  if (result.code !== 0 || !gitDir) throw new Error("Cannot locate this checkout's Git directory");
  const stamp = new Date(inventory.capturedAt)
    .toISOString()
    .replace(/\.\d+Z$/, "Z")
    .replace(/[-:]/g, "");
  const name = `openssl-triage-${inventory.start}-${inventory.end}-${stamp}.md`;
  return join(await realpath(resolve(root, gitDir)), "openssl-triage", name);
}

/** `id` changes whenever the file is replaced or modified. */
export type FileVersion = { id: string; size: number };

export async function fileVersion(path: string): Promise<FileVersion | undefined> {
  try {
    const stat = await lstat(path, { bigint: true });
    if (!stat.isFile()) throw new Error(`Refusing to replace a symlink or non-regular file: ${path}`);
    return { id: [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":"), size: Number(stat.size) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** `expected` is the version id the file must still have, or undefined if it must not exist. */
type Publication = { expected?: string; signal: AbortSignal; onCommit?: () => void };

// Writes through a private temp directory on the same filesystem, so replacing the file is one atomic step.
export async function atomicWrite(path: string, data: string, publication?: Publication): Promise<void> {
  publication?.signal.throwIfAborted();
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const dir = await mkdtemp(join(dirname(path), ".pi-openssl-triage-"));
  const temp = join(dir, "output");
  try {
    await writeFile(temp, data, { flag: "wx", mode: 0o600, signal: publication?.signal });
    if (!publication) {
      await rename(temp, path);
      return;
    }
    if ((await fileVersion(path))?.id !== publication.expected) {
      throw new Error(`The report changed during this run; it was not overwritten: ${path}`);
    }
    publication.signal.throwIfAborted();
    publication.onCommit?.();
    // A hard link fails rather than replace a file that appeared since approval.
    if (publication.expected === undefined) await link(temp, path);
    else await rename(temp, path);
  } finally {
    await rm(dir, { force: true, recursive: true }).catch(() => {});
  }
}
