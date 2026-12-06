// Copyright 2026 Mounir IDRASSI
// SPDX-License-Identifier: Apache-2.0

import { realpath } from "node:fs/promises";
import {
  FEATURE_BRANCH,
  integrationRemotes,
  integrationLookup,
  type IntegrationLookup,
  isReleaseTag,
  RELEASE_BRANCH,
  sortBranches,
  TRAILER,
} from "./integration.ts";
import { command, OutputLimitError, type Command } from "./transport.ts";

/** `integrationFrom` names the fork whose branches stand in for openssl/openssl's, if any. */
export type Checkout = { root: string; head: string; integrationFrom?: string };

export type SourceCheckout = Checkout & Pick<IntegrationLookup, "sourceRefs">;

export const MAX_SEARCH_TEXT = 160;
export const MAX_PATH = 300;
export const MAX_REF = 120;
export const MAX_READ_LINES = 150;
export const MAX_MATCHES = 40;
export const MAX_MATCHES_PER_FILE = 4;
export const MAX_LIST_ENTRIES = 200;
export const MAX_LOG_LIMIT = 30;
export const DEFAULT_LOG_LIMIT = 15;
const MAX_MATCH_CHARS = 300;
const MAX_DIFF_LINE_CHARS = 400;
const MAX_COMMIT_CHARS = 8_500;
const FULL_SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const HEX_SHA = /^[a-fA-F0-9]{7,64}$/;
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
  if (head.code !== 0 || !FULL_SHA.test(head.stdout.trim())) throw new Error("Cannot resolve checkout HEAD");
  return { root, head: head.stdout.trim(), ...(source.canonical ? {} : { integrationFrom: source.repo }) };
}

export async function requirePinnedCommit(
  checkout: SourceCheckout,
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

function singleLine(text: string, label: string, maxLength = MAX_SEARCH_TEXT): string {
  if (!text.trim() || text.length > maxLength || /[\x00-\x1f\x7f]/.test(text)) {
    throw new Error(`Enter a single-line ${label} of 1–${maxLength} characters`);
  }
  return text;
}

type ResolvedRef = { oid: string; label: string; explicit: boolean };

async function resolveCommitOid(
  checkout: SourceCheckout,
  rev: string,
  signal: AbortSignal | undefined,
  cmd: Command,
): Promise<string | undefined> {
  const result = await cmd("git", ["rev-parse", "--verify", "--quiet", `${rev}^{commit}`], {
    cwd: checkout.root,
    signal,
  });
  const oid = result.stdout.trim();
  return result.code === 0 && FULL_SHA.test(oid) ? oid : undefined;
}

class SourceRefError extends Error {}
/**
 * Resolves a model-supplied ref strictly to pinned HEAD, a fetched public OpenSSL branch
 * (from refs/remotes/<integration-remote>/, never local refs/heads/), an OpenSSL release tag,
 * or a commit SHA reachable from pinned HEAD or those public OpenSSL refs.
 */
async function resolveSourceRef(
  checkout: SourceCheckout,
  ref: string | undefined,
  signal: AbortSignal | undefined,
  cmd: Command,
): Promise<ResolvedRef> {
  if (!ref || ref === "HEAD") return { oid: checkout.head, label: "pinned HEAD", explicit: false };
  if (ref.length > MAX_REF || /[\x00-\x20\x7f]/.test(ref) || ref.startsWith("-")) {
    throw new Error(
      'Invalid ref. Use "HEAD", a fetched OpenSSL branch (e.g. master, openssl-3.5), a release tag (e.g. openssl-3.0.15), or a public commit SHA',
    );
  }
  const getRefs = checkout.sourceRefs ?? integrationLookup(checkout, cmd, { upstream: true }).sourceRefs;
  if (RELEASE_BRANCH.test(ref) || FEATURE_BRANCH.test(ref) || isReleaseTag(ref)) {
    const refs = await getRefs(signal);
    const oid = refs.get(ref);
    if (oid) return { oid, label: ref, explicit: true };
    const names = sortBranches([...refs.keys()].filter(name => RELEASE_BRANCH.test(name)));
    const kind = isReleaseTag(ref) ? "Release tag" : "Branch";
    throw new SourceRefError(
      `${kind} "${ref}" is not a verified fetched ref (available branches: ${names.join(", ") || "none"})`,
    );
  }
  if (HEX_SHA.test(ref)) {
    const oid = await resolveCommitOid(checkout, ref.toLowerCase(), signal, cmd);
    const opts = { cwd: checkout.root, signal };
    if (oid) {
      if (
        oid === checkout.head ||
        (await cmd("git", ["merge-base", "--is-ancestor", oid, checkout.head], opts)).code === 0
      ) {
        return { oid, label: oid.slice(0, 12), explicit: true };
      }
      const tips = [...new Set((await getRefs(signal)).values())];
      if (tips.length) {
        const walk = await cmd("git", ["rev-list", "-1", oid, "--not", ...tips, "--"], opts);
        if (walk.code === 0 && !walk.stdout.trim()) return { oid, label: oid.slice(0, 12), explicit: true };
      }
    }
    throw new SourceRefError(`Commit "${ref}" is unavailable on pinned HEAD or verified OpenSSL refs`);
  }
  throw new Error(
    `Invalid ref "${ref}". Use "HEAD", a fetched OpenSSL branch (e.g. master, openssl-3.5), a release tag (e.g. openssl-3.0.15), or a public commit SHA`,
  );
}

export type SourceSearchOptions = { ref?: string; ignoreCase?: boolean };

// Searches Git's objects at pinned HEAD or a fetched public OpenSSL ref, never the working tree.
export async function sourceSearch(
  checkout: SourceCheckout,
  text: string,
  path?: string,
  signal?: AbortSignal,
  cmd: Command = command,
  options?: SourceSearchOptions,
): Promise<string> {
  singleLine(text, "literal");
  const paths = path ? [sourcePath(path)] : [];
  const target = await resolveSourceRef(checkout, options?.ref, signal, cmd);
  const perFile = (await grepHasMaxCount(cmd, signal)) ? ["-m", String(MAX_MATCHES_PER_FILE)] : [];
  const fold = options?.ignoreCase ? ["-i"] : [];
  const args = [
    "--no-pager",
    "grep",
    "--no-ext-grep",
    "--no-recurse-submodules",
    "--no-textconv",
    "-n",
    "-F",
    "-I",
    ...fold,
    ...perFile,
    "-e",
    text,
  ];
  let result: Awaited<ReturnType<Command>>;
  try {
    result = await cmd("git", [...args, target.oid, "--", ...paths], {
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
  if (result.code === 1 && !result.stderr.trim()) return `No matches at ${target.label}`;
  if (result.code !== 0) throw new Error("Git source search failed");
  const perFileCount = new Map<string, number>();
  const lines = result.stdout
    .trimEnd()
    .split("\n")
    .map(line => (line.startsWith(target.oid + ":") ? line.slice(target.oid.length + 1) : line))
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
  if (target.explicit) {
    for (let i = 0; i < shown.length; i++)
      shown[i] = shown[i].replace(/^(.+?:\d+):/, (_, loc) => `\`${target.oid}:${loc}\`:`);
    shown.unshift(`[Ref: ${target.label} (${target.oid})]`);
  }
  return shown.join("\n");
}

export type SourceReadOptions = { ref?: string };

// A revision-qualified citation uses exactly the same access check as its original read.
export async function sourceLineCount(
  checkout: SourceCheckout,
  path: string,
  signal?: AbortSignal,
  cmd: Command = command,
  ref?: string,
): Promise<number | undefined> {
  let safePath: string;
  try {
    safePath = sourcePath(path);
  } catch {
    return undefined;
  }
  let target: ResolvedRef;
  try {
    target = await resolveSourceRef(checkout, ref, signal, cmd);
  } catch (error) {
    if (error instanceof SourceRefError) return undefined;
    throw error;
  }
  const result = await cmd("git", ["cat-file", "blob", `${target.oid}:${safePath}`], {
    cwd: checkout.root,
    signal,
    maxBuffer: MAX_SOURCE_BYTES,
  });
  if (result.code !== 0 || result.stdout.includes("\0")) return undefined;
  return textLines(result.stdout).length;
}

function textLines(text: string): string[] {
  if (!text) return [];
  return (text.endsWith("\n") ? text.slice(0, -1) : text).split("\n");
}

export async function sourceRead(
  checkout: SourceCheckout,
  path: string,
  first: number,
  count: number,
  signal?: AbortSignal,
  cmd: Command = command,
  options?: SourceReadOptions,
): Promise<string> {
  const safePath = sourcePath(path);
  const target = await resolveSourceRef(checkout, options?.ref, signal, cmd);
  // cat-file reads the committed bytes without checking out files or running Git filters.
  const result = await cmd("git", ["cat-file", "blob", `${target.oid}:${safePath}`], {
    cwd: checkout.root,
    signal,
    maxBuffer: MAX_SOURCE_BYTES,
  });
  if (result.code !== 0 || result.stdout.includes("\0")) {
    throw new Error(`Path is not a readable text blob at ${target.label}`);
  }
  const lines = textLines(result.stdout);
  const at = target.explicit ? `${target.label} (${target.oid})` : target.oid;
  const header = `${safePath} at ${at} (${lines.length} lines)`;
  if (first > lines.length) return `${header}\n(requested line ${first} is past end of file)`;
  const range = lines.slice(first - 1, first - 1 + count).map((line, i) => `${first + i}: ${line}`);
  const citation = target.explicit
    ? `\nCitation: \`${target.oid}:${safePath}:${first}-${first + range.length - 1}\``
    : "";
  return `${header}${citation}\n${range.join("\n")}`;
}

export type SourceListOptions = { path?: string; ref?: string; filter?: string };

// Lists committed directory entries from Git's tree object at pinned HEAD or a public OpenSSL ref.
export async function sourceList(
  checkout: SourceCheckout,
  options: SourceListOptions = {},
  signal?: AbortSignal,
  cmd: Command = command,
): Promise<string> {
  const safePath = options.path ? sourcePath(options.path) : undefined;
  const needle = options.filter !== undefined ? singleLine(options.filter, "filter").toLowerCase() : undefined;
  const target = await resolveSourceRef(checkout, options.ref, signal, cmd);
  const spec = safePath ? `${target.oid}:${safePath}` : target.oid;
  if (safePath) {
    const kind = await cmd("git", ["cat-file", "-t", spec], { cwd: checkout.root, signal });
    if (kind.code !== 0 || kind.stdout.trim() !== "tree") {
      throw new Error(`Path "${safePath}" is not a directory at ${target.label}`);
    }
  }
  const result = await cmd("git", ["ls-tree", "-z", spec], {
    cwd: checkout.root,
    signal,
    maxBuffer: MAX_SOURCE_BYTES,
  });
  if (result.code !== 0) throw new Error("Git directory listing failed");
  const entries = result.stdout
    .split("\0")
    .filter(Boolean)
    .flatMap(record => {
      const tab = record.indexOf("\t");
      if (tab < 0) return [];
      const type = record.slice(0, tab).split(" ")[1];
      const name = record.slice(tab + 1);
      if (needle && !name.toLowerCase().includes(needle)) return [];
      return [{ name, type }];
    })
    .sort((a, b) => Number(b.type === "tree") - Number(a.type === "tree") || a.name.localeCompare(b.name));
  const where = safePath ? `${safePath}/` : "(root)";
  const at = target.explicit ? `${target.label} (${target.oid.slice(0, 12)})` : target.oid;
  if (!entries.length) {
    return needle ? `No entries matching "${options.filter}" in ${where} at ${at}` : `No entries in ${where} at ${at}`;
  }
  const shown = entries.slice(0, MAX_LIST_ENTRIES).map(({ name, type }) => {
    if (type === "tree") return `${name}/`;
    if (type === "commit") return `${name} [submodule]`;
    return name;
  });
  if (entries.length > MAX_LIST_ENTRIES) {
    shown.push(`[${entries.length - MAX_LIST_ENTRIES} more entries omitted; pass filter or a deeper path]`);
  }
  const countLabel = `${entries.length} ${entries.length === 1 ? "entry" : "entries"}`;
  const filterNote = needle ? ` matching "${options.filter}"` : "";
  return `${where} at ${at} (${countLabel}${filterNote})\n${shown.join("\n")}`;
}

export type SourceCommitOptions = { path?: string; statOnly?: boolean };

// Reads commit metadata, diffstat, and bounded unified diff for a commit on pinned HEAD or public OpenSSL refs.
export async function sourceCommit(
  checkout: SourceCheckout,
  commit: string,
  options: SourceCommitOptions = {},
  signal?: AbortSignal,
  cmd: Command = command,
): Promise<string> {
  if (!HEX_SHA.test(commit)) throw new Error("Enter a commit SHA (7–64 hexadecimal characters)");
  const safePath = options.path ? sourcePath(options.path) : undefined;
  const target = await resolveSourceRef(checkout, commit, signal, cmd);
  const paths = safePath ? [safePath] : [];
  const common = [
    "--no-pager",
    "show",
    "--no-show-signature",
    "--no-color",
    "--no-ext-diff",
    "--no-textconv",
    "--submodule=short",
    "-m",
    "--first-parent",
  ];
  const opts = { cwd: checkout.root, signal, maxBuffer: MAX_SOURCE_BYTES };
  const [header, stats] = await Promise.all([
    cmd("git", [...common, "-s", "--format=commit %H%nAuthorDate: %aI%nCommitDate: %cI%n%n%B", target.oid, "--"], opts),
    cmd("git", [...common, "--stat", "--format=", target.oid, "--", ...paths], opts),
  ]);
  if (header.code !== 0 || stats.code !== 0) throw new Error("Git commit inspection failed");
  const stat = stats.stdout.trim();
  const intro = [header.stdout.trimEnd()];
  if (stat) intro.push("", stat);
  else if (safePath) intro.push("", `(This commit does not modify ${safePath})`);
  const prefix = intro.join("\n");
  if (options.statOnly || (safePath && !stat)) return prefix;

  let patchResult: Awaited<ReturnType<Command>>;
  try {
    patchResult = await cmd("git", [...common, "--patch", "-U3", "--format=", target.oid, "--", ...paths], {
      cwd: checkout.root,
      signal,
      maxBuffer: MAX_SOURCE_BYTES,
    });
  } catch (error) {
    if (error instanceof OutputLimitError) {
      return `${prefix}\n\n[Patch too large to display; pass path to inspect a specific file]`;
    }
    throw error;
  }
  if (patchResult.code !== 0) throw new Error("Git commit diff failed");
  const patch = patchResult.stdout.trim();
  if (!patch) return prefix;
  const budget = Math.max(0, MAX_COMMIT_CHARS - prefix.length - 2);
  if (budget === 0) return `${prefix}\n\n[Diff omitted due to size; pass path to inspect a specific file]`;
  const lines = patch.split("\n");
  const kept: string[] = [];
  let used = 0;
  let clipped = false;
  for (const raw of lines) {
    const line = raw.length > MAX_DIFF_LINE_CHARS ? `${raw.slice(0, MAX_DIFF_LINE_CHARS)} [line clipped]` : raw;
    if (used + line.length + (kept.length ? 1 : 0) > budget) {
      clipped = true;
      break;
    }
    kept.push(line);
    used += line.length + (kept.length > 1 ? 1 : 0);
  }
  const suffix = clipped ? "\n[Diff clipped; pass path to inspect a specific file]" : "";
  return `${prefix}\n\n${kept.join("\n")}${suffix}`;
}

export type SourceLogOptions = {
  path?: string;
  ref?: string;
  since?: string;
  grep?: string;
  symbol?: string;
  limit?: number;
};

// Reads recent commit history on pinned HEAD or public OpenSSL refs, optionally across a release range.
export async function sourceLog(
  checkout: SourceCheckout,
  options: SourceLogOptions = {},
  signal?: AbortSignal,
  cmd: Command = command,
): Promise<string> {
  const safePath = options.path ? sourcePath(options.path) : undefined;
  const grep = options.grep !== undefined ? singleLine(options.grep, "grep string") : undefined;
  const symbol = options.symbol !== undefined ? singleLine(options.symbol, "symbol") : undefined;
  if (symbol && !safePath && !options.since) {
    throw new Error("Provide path or since when searching commit diffs by symbol");
  }
  const limit = options.limit ?? DEFAULT_LOG_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LOG_LIMIT) {
    throw new Error(`limit must be an integer from 1 to ${MAX_LOG_LIMIT}`);
  }
  const target = await resolveSourceRef(checkout, options.ref, signal, cmd);
  const base = options.since ? await resolveSourceRef(checkout, options.since, signal, cmd) : undefined;
  const range = base ? `${base.oid}..${target.oid}` : target.oid;
  const args = [
    "--no-pager",
    "log",
    "--no-show-signature",
    "--no-color",
    "--no-ext-diff",
    "--no-textconv",
    "--submodule=short",
    "-n",
    String(limit),
    "--format=%H%x1f%cs%x1f%s%x1f%B%x1e",
    ...(grep ? ["-F", "-i", `--grep=${grep}`] : []),
    ...(symbol ? [`-S${symbol}`] : []),
    range,
    "--",
    ...(safePath ? [safePath] : []),
  ];
  const result = await cmd("git", args, { cwd: checkout.root, signal, maxBuffer: MAX_SOURCE_BYTES });
  if (result.code !== 0) throw new Error("Git commit log failed");
  const lines = result.stdout.split("\x1e").flatMap(record => {
    const [sha = "", date = "", subject = "", body = ""] = record.replace(/^\n+/, "").split("\x1f");
    if (!FULL_SHA.test(sha)) return [];
    const prs = [...new Set([...body.matchAll(TRAILER)].map(match => Number(match[1])))];
    const suffix = prs.length ? ` [PR ${prs.map(n => `#${n}`).join(", ")}]` : "";
    const line = `${sha} ${date} ${subject}${suffix}`;
    return [line.length > MAX_MATCH_CHARS ? `${line.slice(0, MAX_MATCH_CHARS)} [line clipped]` : line];
  });
  const scope = [
    `at ${target.label}`,
    base ? `since ${base.label}` : undefined,
    safePath ? `touching ${safePath}` : undefined,
  ]
    .filter(Boolean)
    .join(" ");
  if (!lines.length) return `No matching commits ${scope}`;
  return `Commits ${scope} (${lines.length} shown)\n${lines.join("\n")}`;
}
