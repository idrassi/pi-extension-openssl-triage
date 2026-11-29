// Copyright 2026 Mounir IDRASSI
// SPDX-License-Identifier: Apache-2.0

import { realpath } from "node:fs/promises";
import { integrationRemotes } from "./integration.ts";
import { command, OutputLimitError, type Command } from "./transport.ts";

/** `integrationFrom` names the fork whose branches stand in for openssl/openssl's, if any. */
export type Checkout = { root: string; head: string; integrationFrom?: string };

export const MAX_SEARCH_TEXT = 160;
export const MAX_PATH = 300;
export const MAX_READ_LINES = 150;
export const MAX_MATCHES = 40;
export const MAX_MATCHES_PER_FILE = 4;
const MAX_MATCH_CHARS = 300;
// Committed test vectors reach about 21 MB.
const MAX_SOURCE_BYTES = 64 * 1024 * 1024;

export async function inspectCheckout(cwd: string, signal?: AbortSignal, cmd: Command = command): Promise<Checkout> {
  const top = await cmd("git", ["rev-parse", "--show-toplevel"], { cwd, signal });
  if (top.code !== 0 || !top.stdout.trim()) throw new Error("Run from a Git checkout of openssl/openssl");
  const root = await realpath(top.stdout.replace(/\r?\n$/, ""));
  const remotes = await cmd("git", ["config", "--get-regexp", "^remote\\..*\\.url$"], { cwd: root, signal });
  const [source] = remotes.code === 0 ? integrationRemotes(remotes.stdout) : [];
  if (!source) {
    throw new Error(
      "The checkout must have a remote pointing to github.com/openssl/openssl or a fork of it (github.com/<owner>/openssl)",
    );
  }
  const head = await cmd("git", ["rev-parse", "--verify", "HEAD^{commit}"], { cwd: root, signal });
  if (head.code !== 0 || !/^[a-f0-9]{40,64}$/.test(head.stdout.trim())) throw new Error("Cannot resolve checkout HEAD");
  return { root, head: head.stdout.trim(), ...(source.canonical ? {} : { integrationFrom: source.repo }) };
}

export async function requirePinnedCommit(
  checkout: Checkout,
  signal: AbortSignal,
  cmd: Command = command,
): Promise<void> {
  const result = await cmd("git", ["cat-file", "-t", checkout.head], { cwd: checkout.root, signal });
  if (result.code !== 0 || result.stdout.trim() !== "commit") {
    throw new Error(`Saved source commit ${checkout.head} is unavailable in this checkout. Checkpoint retained.`);
  }
}

// `git grep -m` arrived in Git 2.38. Matches past each file's first few are dropped below either
// way, so it only spares reading them.
const grepMaxCount = new WeakMap<Command, Promise<boolean>>();
function grepHasMaxCount(cmd: Command, signal?: AbortSignal): Promise<boolean> {
  let known = grepMaxCount.get(cmd);
  if (!known) {
    known = cmd("git", ["--version"], { signal })
      .then(({ stdout }) => {
        const [major = 0, minor = 0] = (/(\d+)\.(\d+)/.exec(stdout) ?? []).slice(1).map(Number);
        return major > 2 || (major === 2 && minor >= 38);
      })
      .catch(() => {
        grepMaxCount.delete(cmd);
        return false;
      });
    grepMaxCount.set(cmd, known);
  }
  return known;
}

// A plain path from the repository root: no pathspec magic or wildcards, and no empty, "." or ".." parts.
function sourcePath(path: string): string {
  const parts = path.split("/");
  if (!/^[A-Za-z0-9_./+-]+$/.test(path) || parts.some(part => !part || part === "." || part === "..")) {
    throw new Error("Use a committed path from the repository root, such as ssl/record or .github/workflows");
  }
  return path;
}

// Searches Git's objects at the pinned commit, never the working tree.
export async function sourceSearch(
  checkout: Checkout,
  text: string,
  path?: string,
  signal?: AbortSignal,
  cmd: Command = command,
): Promise<string> {
  if (!text.trim() || /[\x00-\x1f\x7f]/.test(text)) {
    throw new Error(`Enter a single-line literal of 1–${MAX_SEARCH_TEXT} characters`);
  }
  const paths = path ? [sourcePath(path)] : [];
  const perFile = (await grepHasMaxCount(cmd, signal)) ? ["-m", String(MAX_MATCHES_PER_FILE)] : [];
  const args = ["--no-pager", "grep", "--no-ext-grep", "--no-textconv", "-n", "-F", "-I", ...perFile, "-e", text];
  let result: Awaited<ReturnType<Command>>;
  try {
    result = await cmd("git", [...args, checkout.head, "--", ...paths], {
      cwd: checkout.root,
      signal,
      maxBuffer: MAX_SOURCE_BYTES,
    });
  } catch (error) {
    // Only Git before 2.38 can get here.
    if (error instanceof OutputLimitError) {
      throw new Error("Too many matching lines; search for a more specific string or narrow by path");
    }
    throw error;
  }
  if (result.code === 1 && !result.stderr.trim()) return "No matches at pinned HEAD";
  if (result.code !== 0) throw new Error("Git source search failed");
  const perFileCount = new Map<string, number>();
  const lines = result.stdout
    .replaceAll(`${checkout.head}:`, "")
    .trimEnd()
    .split("\n")
    .filter(line => {
      const file = /^(.*?):\d+:/.exec(line)?.[1] ?? line;
      const count = (perFileCount.get(file) ?? 0) + 1;
      perFileCount.set(file, count);
      return count <= MAX_MATCHES_PER_FILE;
    });
  // A test-vector line can run to many kilobytes and crowd out the other matches.
  const shown = lines
    .slice(0, MAX_MATCHES)
    .map(line => (line.length > MAX_MATCH_CHARS ? `${line.slice(0, MAX_MATCH_CHARS)} [line clipped]` : line));
  if (lines.length > MAX_MATCHES) shown.push("[More matches omitted; narrow by path or symbol]");
  return shown.join("\n");
}

export async function sourceRead(
  checkout: Checkout,
  path: string,
  first: number,
  count: number,
  signal?: AbortSignal,
  cmd: Command = command,
): Promise<string> {
  const safePath = sourcePath(path);
  // cat-file reads the committed bytes without checking out files or running Git filters.
  const result = await cmd("git", ["cat-file", "blob", `${checkout.head}:${safePath}`], {
    cwd: checkout.root,
    signal,
    maxBuffer: MAX_SOURCE_BYTES,
  });
  if (result.code !== 0 || result.stdout.includes("\0")) {
    throw new Error("Path is not a readable text blob at pinned HEAD");
  }
  const lines = result.stdout.split("\n");
  const range = lines.slice(first - 1, first - 1 + count).map((line, i) => `${first + i}: ${line}`);
  return `${safePath} at ${checkout.head} (${lines.length} lines)\n${range.join("\n")}`;
}
