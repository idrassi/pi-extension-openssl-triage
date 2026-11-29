// Copyright 2026 Mounir IDRASSI
// SPDX-License-Identifier: Apache-2.0

import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Checkout } from "./source.ts";
import { command, type Command } from "./transport.ts";
import { compact, errorMessage } from "./util.ts";

// OpenSSL integrates a PR by pushing its commits itself, so GitHub keeps merged=false. Each
// integration commit, and each cherry-pick of it to another branch, names its PR in a trailer:
// "Merged-from: <PR URL>" now, "(Merged from <PR URL>)" in older history.
const TRAILER = /Merged[- ]from:? https:\/\/github\.com\/openssl\/openssl\/pull\/([1-9]\d*)(?!\d)/g;
const trailerPattern = (n: number) => `Merged[- ]from:? https://github\\.com/openssl/openssl/pull/${n}([^0-9]|$)`;
// The first trailer is PR #952's, from April 2016, but integrations carried one reliably only from
// February 2017; until then many had an informal "GH: #N" line or nothing.
const TRAILERS_FROM = Date.parse("2017-02-01T00:00:00Z");
// `git revert` names the commit it undoes, and a cherry-picked revert keeps that line.
const REVERTS = /This reverts commit ([a-f0-9]{40,64})/g;
const COMMIT_URL = "https://github.com/openssl/openssl/commit/";
// A fork keeps the repository name, so github.com/<owner>/openssl is openssl/openssl or a fork of it.
const REMOTE_URL =
  /^(?:(?:https?:\/\/|ssh:\/\/(?:git@)?|git:\/\/)github\.com\/|git@github\.com:)([\w.-]+)\/openssl(?:\.git)?\/?$/i;
// Integration targets. Other remote branches, such as PR staging or bot branches, are not evidence.
const RELEASE_BRANCH = /^(?:master|main|openssl-\d+\.\d+|OpenSSL_\d+_\d+_\d+[a-z]*-stable)$/;
const FEATURE_BRANCH = /^feature\/[\w.\/-]+$/;
// Release tags still reach backports that a shallow fetch cut from a branch.
const RELEASE_TAGS = ["--tags=openssl-*", "--tags=OpenSSL_*"];
const LOG_FORMAT = "--format=%H%x1f%B%x1e";
const SHA = /^[a-f0-9]{40,64}$/;
const MAX_COMMIT_URLS = 3;
const MAX_GAPS_SHOWN = 6;
const DAY_MS = 24 * 60 * 60 * 1000;
// Read outside any repository and without the user's Git configuration, so no URL rewrite, mirror or
// credential prompt applies; the environment's proxy settings still do.
const UPSTREAM = "https://github.com/openssl/openssl.git";
const ISOLATED = {
  GIT_DIR: "/nonexistent",
  HOME: "/nonexistent",
  XDG_CONFIG_HOME: "/nonexistent",
  GIT_CONFIG_NOSYSTEM: "1",
};
// A release series with no release in the year before a PR closed took no changes by then.
const DORMANT_MS = 365 * DAY_MS;

export type PrIntegration = {
  status: "integrated" | "feature branch only" | "not integrated" | "unknown";
  branches?: string[];
  feature_branches?: string[];
  releases?: string[];
  commits?: string[];
  commit_count?: number;
  /** Release branches this checkout could not check for the PR: its changes may be on them too. */
  unverified_branches?: string[];
  /** Branches where a later commit reverted the change, and the earliest release of each series with that revert. */
  reverted_on?: string[];
  reverted_in?: string[];
  reverts?: string[];
  /** Set only when the branches could not be compared with openssl/openssl: their newest commit's date. */
  refs_current_to?: string;
  note?: string;
};
export type BriefIntegration = Pick<
  PrIntegration,
  "status" | "branches" | "feature_branches" | "releases" | "unverified_branches" | "reverted_on" | "note"
> & { commit?: string };
export type CommitFacts = {
  in_checkout: boolean;
  integrates_prs?: number[];
  branches?: string[];
  feature_branches?: string[];
};
export type PrState = { number?: unknown; state?: unknown; closed_at?: unknown };

/** How complete the checkout's integration evidence is, for the confirmation and the report. */
export type IntegrationBaseline = {
  /** Whether the checkout has fetched OpenSSL branches at all. */
  fetched: boolean;
  /** Whether its branches were compared with openssl/openssl's current ones, and if not, why. */
  compared: boolean;
  unchecked?: string;
  /** Release branches whose copy here may lack openssl/openssl's commits, newest first, and why. */
  gaps: { branch: string; why: string }[];
};
export type IntegrationLookup = {
  prs: (items: PrState[], signal?: AbortSignal) => Promise<Map<number, PrIntegration>>;
  commits: (shas: string[], signal?: AbortSignal) => Promise<Map<string, CommitFacts>>;
  baseline: (signal?: AbortSignal) => Promise<IntegrationBaseline>;
};

/**
 * The short form for search hits, which repeat for every PR on a page: one citable commit, and a
 * note only when the status does not explain itself.
 */
export function briefIntegration(facts: PrIntegration): BriefIntegration {
  const { status, branches, feature_branches, releases, commits, unverified_branches, reverted_on, note } = facts;
  return compact({
    status,
    branches,
    feature_branches,
    releases,
    commit: commits?.[0],
    unverified_branches,
    reverted_on,
    note: status === "unknown" ? note : undefined,
  });
}

/** The integration evidence's state in a few words, after the name of its source. */
export function baselineText({ fetched, compared, unchecked, gaps }: IntegrationBaseline): string {
  if (!fetched) return "no fetched OpenSSL branches, so PR integration is reported as unknown";
  const shown = gaps.slice(0, MAX_GAPS_SHOWN).map(({ branch, why }) => `${branch} ${why}`);
  if (gaps.length > MAX_GAPS_SHOWN) shown.push(`${gaps.length - MAX_GAPS_SHOWN} more`);
  const listed = shown.join("; ");
  if (!compared) {
    const why = unchecked ?? "not attempted";
    return `not compared with openssl/openssl (${why}), so it may be out of date${listed ? `; ${listed}` : ""}`;
  }
  if (!listed) return "up to date with openssl/openssl";
  return `${listed}. PR integration on these branches is reported as unverified; fetch them for complete results`;
}

// Why the checkout's copy of a public branch may lack openssl/openssl's commits on it: the branch is
// missing here (`series`: when its series' newest release was tagged, if known), its copy stopped at
// `behind` while openssl/openssl moved on, or a shallow fetch left out the commits before `cut`.
type Gap = { release: boolean; missing?: boolean; series?: number; behind?: number; cut?: number };
type BranchCopy = { sha: string; time: number; release: boolean };
type PublicRefs = {
  refs: string[];
  branches: Map<string, { name: string; release: boolean }>;
  /** Commit time of the newest public branch tip. */
  newest?: number;
  compared: boolean;
  unchecked?: string;
  gaps: Map<string, Gap>;
};
type Containment = { branches: string[]; featureBranches: string[]; releases: string[] };
type LocalFacts = Containment & { commits: string[]; reverts?: string[]; revertedOn?: string[]; revertedIn?: string[] };
const NOWHERE: Containment = { branches: [], featureBranches: [], releases: [] };

const day = (time?: number) =>
  time === undefined || !Number.isFinite(time) ? undefined : new Date(time).toISOString().slice(0, 10);

export type OpensslRemote = { name: string; repo: string; canonical: boolean };

/** Remotes whose fetch URL is github.com/openssl/openssl or a fork of it, from `git config --get-regexp`. */
function opensslRemotes(config: string): OpensslRemote[] {
  return config.split(/\r?\n/).flatMap(line => {
    const match = /^remote\.(.+)\.url\s+(\S+)\s*$/.exec(line);
    const url = match && REMOTE_URL.exec(match[2]);
    if (!match || !url) return [];
    return [{ name: match[1], repo: `${url[1]}/openssl`, canonical: url[1].toLowerCase() === "openssl" }];
  });
}

/**
 * The remotes whose branches and tags are integration evidence: openssl/openssl whenever the checkout
 * has it, else one fork (possibly through several remotes). Mixing sources would mix evidence of
 * different freshness.
 */
export function integrationRemotes(config: string): OpensslRemote[] {
  const all = opensslRemotes(config);
  const canonical = all.filter(remote => remote.canonical);
  if (canonical.length) return canonical;
  return all.filter(remote => remote.repo === all[0]?.repo);
}

function versionKey(name: string): number[] {
  const current = /^openssl-(\d+)\.(\d+)/.exec(name);
  if (current) return [+current[1], +current[2]];
  const legacy = /^OpenSSL_(\d+)_(\d+)_(\d+)/.exec(name);
  return legacy ? [+legacy[1], +legacy[2], +legacy[3]] : [];
}

function compareKeys(a: number[], b: number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const diff = (a[i] ?? -1) - (b[i] ?? -1);
    if (diff) return diff;
  }
  return 0;
}

// master first, then the newest release branches.
function sortBranches(names: Iterable<string>): string[] {
  const isMaster = (name: string) => Number(name === "master" || name === "main");
  return [...new Set(names)].sort(
    (a, b) => isMaster(b) - isMaster(a) || compareKeys(versionKey(b), versionKey(a)) || a.localeCompare(b),
  );
}

type Release = { tag: string; series: string; final: boolean; key: number[] };

function parseRelease(tag: string): Release | undefined {
  const current = /^openssl-(\d+)\.(\d+)\.(\d+)(?:-(alpha|beta)(\d+))?$/.exec(tag);
  if (current) {
    const [, major, minor, patch, stage, number] = current;
    const stageKey = stage === "alpha" ? 0 : stage ? 1 : 2;
    return {
      tag,
      series: `${major}.${minor}`,
      final: !stage,
      key: [+major, +minor, +patch, 0, stageKey, +(number ?? 0)],
    };
  }
  // Before 3.0, letters numbered the patch releases of a series: 1.1.1 < 1.1.1a < 1.1.1z < 1.1.1za.
  const legacy = /^OpenSSL_(\d+)_(\d+)_(\d+)([a-z]{0,2})(?:-pre(\d+))?$/.exec(tag);
  if (!legacy) return undefined;
  const [, major, minor, patch, letters, pre] = legacy;
  const letter = [...letters].reduce((sum, ch) => sum * 26 + ch.charCodeAt(0) - 96, 0) + (letters.length > 1 ? 26 : 0);
  const final = pre === undefined;
  return {
    tag,
    series: `${major}.${minor}.${patch}`,
    final,
    key: [+major, +minor, +patch, letter, final ? 2 : 0, +(pre ?? 0)],
  };
}

// The release series a branch carries, named as parseRelease names it.
function branchSeries(name: string): string | undefined {
  const current = /^openssl-(\d+)\.(\d+)$/.exec(name);
  if (current) return `${current[1]}.${current[2]}`;
  const legacy = /^OpenSSL_(\d+)_(\d+)_(\d+)[a-z]*-stable$/.exec(name);
  return legacy ? `${legacy[1]}.${legacy[2]}.${legacy[3]}` : undefined;
}

/** The earliest release of each series containing a change; a pre-release only when no final release has it yet. */
export function earliestReleases(tags: Iterable<string>): string[] {
  const best = new Map<string, Release>();
  for (const release of [...tags].map(parseRelease)) {
    if (!release) continue;
    const seen = best.get(release.series);
    const better =
      !seen ||
      (release.final && !seen.final) ||
      (release.final === seen.final && compareKeys(release.key, seen.key) < 0);
    if (better) best.set(release.series, release);
  }
  return [...best.values()]
    .sort((a, b) => compareKeys(a.key, b.key))
    .map(r => (r.final ? r.tag : `${r.tag} (pre-release)`));
}

// Whether the checkout's copy of a branch holds every commit openssl/openssl put on it for a PR that
// closed at `closed`. Integration commits are pushed about when the PR closes.
function covers(gap: Gap, closed: number): boolean {
  if (!Number.isFinite(closed)) return false;
  if (gap.missing) return gap.series !== undefined && gap.series < closed - DORMANT_MS;
  if (gap.behind !== undefined && !(closed < gap.behind - DAY_MS)) return false;
  return gap.cut === undefined || closed > gap.cut + DAY_MS;
}

function limiter(max: number) {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    while (active >= max) await new Promise<void>(resolve => waiting.push(resolve));
    active++;
    try {
      return await fn();
    } finally {
      active--;
      waiting.shift()?.();
    }
  };
}

/** The commits in `git log --format=%H%x1f%B%x1e` output. */
function logRecords(log: string): { sha: string; body: string }[] {
  return log.split("\x1e").flatMap(record => {
    const [sha, body = ""] = record.replace(/^\n+/, "").split("\x1f");
    return sha && SHA.test(sha) ? [{ sha, body }] : [];
  });
}

/** Adds `sha` to the list `found` keeps under `key`, once. */
function collect<K>(found: Map<K, string[]>, key: K, sha: string) {
  const list = found.get(key) ?? [];
  if (!list.includes(sha)) list.push(sha);
  found.set(key, list);
}

const unknown = (note: string, refs_current_to?: string): PrIntegration =>
  compact({ status: "unknown" as const, note, refs_current_to });

function prNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

// What the facts found for a PR mean, given what this checkout could check.
function describe(facts: LocalFacts, item: PrState, known: PublicRefs): PrIntegration {
  // Without the comparison, only the date of the newest branch commit bounds what the checkout knows.
  const currentTo = known.compared ? undefined : day(known.newest);
  const since = { refs_current_to: currentTo };
  const open = item.state === "open";
  const closed = typeof item.closed_at === "string" ? Date.parse(item.closed_at) : NaN;
  // A final release that contains the change was cut from its series' branch, so that branch has the
  // change even where this checkout's copy of it cannot show it.
  const released = new Set(
    facts.releases.flatMap(tag => {
      const release = parseRelease(tag);
      return release?.final ? [release.series] : [];
    }),
  );
  const gaps = [...known.gaps].filter(([, gap]) => gap.release);
  const branches = sortBranches([
    ...facts.branches,
    ...gaps.filter(([name]) => released.has(branchSeries(name) ?? "")).map(([name]) => name),
  ]);
  const unverified = open
    ? []
    : sortBranches(
        gaps.filter(([name, gap]) => !branches.includes(name) && !covers(gap, closed)).map(([name]) => name),
      );
  const unchecked = { unverified_branches: unverified.length ? unverified : undefined };
  const evidence = {
    commits: facts.commits.slice(0, MAX_COMMIT_URLS).map(sha => COMMIT_URL + sha),
    commit_count: facts.commits.length,
  };
  const reverted = facts.reverts?.length
    ? {
        reverted_on: facts.revertedOn?.length ? facts.revertedOn : undefined,
        reverted_in: facts.revertedIn?.length ? facts.revertedIn : undefined,
        reverts: facts.reverts.slice(0, MAX_COMMIT_URLS).map(sha => COMMIT_URL + sha),
      }
    : {};

  if (branches.length || facts.releases.length) {
    let note: string | undefined;
    if (!branches.length) note = "Found through release tags: no branch copy in this checkout reaches the commits.";
    else if (!facts.releases.length) note = "Not in a release tag yet.";
    return compact({
      status: "integrated",
      branches,
      releases: facts.releases,
      ...evidence,
      ...unchecked,
      ...reverted,
      ...since,
      note,
    });
  }
  if (facts.featureBranches.length) {
    return compact({
      status: "feature branch only",
      feature_branches: facts.featureBranches,
      ...evidence,
      ...unchecked,
      ...reverted,
      ...since,
      note: "Only on feature branches, not on master or a release branch.",
    });
  }
  if (facts.commits.length) {
    const note = "Commits with this PR's trailer are only on tags that are not releases; integration is unverified.";
    return compact({ ...unknown(note), ...evidence, ...since });
  }
  if (open) return compact({ status: "not integrated", note: "The PR is open.", ...since });
  if (closed < TRAILERS_FROM) {
    const note =
      "Closed before OpenSSL marked every integration with a Merged-from trailer (from February 2017), so the missing trailer proves nothing; pr-timeline may show the commits.";
    return unknown(note, currentTo);
  }
  if (unverified.length) {
    const note = `No commit with this PR's Merged-from trailer on the branches checked; this checkout could not check ${unverified.join(", ")}.`;
    return compact({ ...unknown(note), ...unchecked, ...since });
  }
  if (!known.compared && known.newest && Number.isFinite(closed) && closed > known.newest - DAY_MS) {
    return unknown(
      "Closed after this checkout's newest public branch commit; fetch the OpenSSL remote to check.",
      currentTo,
    );
  }
  return compact({
    status: "not integrated",
    ...since,
    note: "No commit on public branches carries this PR's Merged-from trailer; it may have been superseded (see pr-timeline).",
  });
}

/**
 * Integration facts from the checkout's fetched OpenSSL branches and release tags. With `upstream`,
 * the branches are first compared with openssl/openssl's current ones, so a PR's facts say which
 * branches the checkout could not check. Results are cached for the run; apart from that comparison,
 * lookups only read Git objects and refs.
 */
export function integrationLookup(
  checkout: Pick<Checkout, "root">,
  cmd: Command = command,
  { upstream = false } = {},
): IntegrationLookup {
  const gate = limiter(4);
  const run = (args: string[], options: Parameters<Command>[2]) => gate(() => cmd("git", args, options));
  const git = async (args: string[], signal?: AbortSignal, input?: string) => {
    const result = await run(args, { cwd: checkout.root, signal, input });
    if (result.code !== 0) throw new Error(`git ${args[0]} failed`);
    return result.stdout;
  };
  // Which of `shas` name commits this checkout has.
  const presentCommits = async (shas: string[], signal?: AbortSignal) => {
    const objects = await git(
      ["cat-file", "--batch-check=%(objectname) %(objecttype)"],
      signal,
      shas.join("\n") + "\n",
    );
    const lines = objects.split("\n").map(line => line.split(" "));
    return new Set(lines.filter(([, type]) => type === "commit").map(([sha]) => sha));
  };
  let publicRefs: Promise<PublicRefs> | undefined;
  const prFacts = new Map<number, Promise<LocalFacts>>();
  const commitFacts = new Map<string, Promise<CommitFacts>>();

  // openssl/openssl's current branch heads by name, or why they could not be read.
  const upstreamHeads = async (signal?: AbortSignal): Promise<Map<string, string> | string> => {
    let result: Awaited<ReturnType<Command>>;
    try {
      result = await run(["ls-remote", "--heads", UPSTREAM], { signal, env: ISOLATED });
    } catch (error) {
      signal?.throwIfAborted();
      return errorMessage(error);
    }
    const heads = new Map<string, string>();
    for (const line of result.stdout.split("\n")) {
      const match = /^([a-f0-9]{40,64})\trefs\/heads\/(\S+)$/.exec(line.trim());
      if (match) heads.set(match[2], match[1]);
    }
    return result.code === 0 && heads.has("master") ? heads : "git ls-remote could not read its branches";
  };

  // A copy is current when it holds openssl/openssl's head: it is that commit, or has it and more (a
  // fork's own work). Otherwise it is behind, holding only commits up to its own head.
  const compareCopies = async (
    heads: Map<string, string>,
    copies: Map<string, BranchCopy>,
    gaps: Map<string, Gap>,
    signal?: AbortSignal,
  ) => {
    const differing: { name: string; head: string; copy: BranchCopy }[] = [];
    for (const [name, head] of heads) {
      const release = RELEASE_BRANCH.test(name);
      if (!release && !FEATURE_BRANCH.test(name)) continue;
      const copy = copies.get(name);
      if (!copy) gaps.set(name, { release, missing: true });
      else if (copy.sha !== head) differing.push({ name, head, copy });
    }
    if (!differing.length) return;
    const present = await presentCommits(
      differing.map(({ head }) => head),
      signal,
    );
    await Promise.all(
      differing.map(async ({ name, head, copy }) => {
        const ancestor = async () =>
          (await run(["merge-base", "--is-ancestor", head, copy.sha], { cwd: checkout.root, signal })).code === 0;
        if (present.has(head) && (await ancestor())) return;
        gaps.set(name, { release: copy.release, behind: Number.isFinite(copy.time) ? copy.time : -Infinity });
      }),
    );
  };

  // A shallow fetch leaves out the history behind its boundary commits. Finding how far back each
  // branch reaches would take a walk each, so the latest boundary is taken for all of them.
  const findCuts = async (branches: PublicRefs["branches"], gaps: Map<string, Gap>, signal?: AbortSignal) => {
    const path = (await git(["rev-parse", "--git-path", "shallow"], signal)).trim();
    const bounds = (await readFile(resolve(checkout.root, path), "utf8"))
      .split("\n")
      .map(line => line.trim())
      .filter(line => SHA.test(line));
    if (!bounds.length) throw new Error("Cannot read the shallow fetch's boundary");
    if (!branches.size) return;
    const contains = bounds.flatMap(sha => ["--contains", sha]);
    const [cutRefs, dates] = await Promise.all([
      git(["for-each-ref", "--format=%(refname)", ...contains, ...branches.keys()], signal),
      git(["log", "--no-walk=unsorted", "--no-show-signature", "--format=%cI", ...bounds, "--"], signal),
    ]);
    const times = dates
      .split("\n")
      .map(date => Date.parse(date))
      .filter(Number.isFinite);
    const cut = times.length ? Math.max(...times) : Infinity;
    for (const ref of cutRefs.split("\n")) {
      const branch = branches.get(ref);
      if (branch) gaps.set(branch.name, { ...(gaps.get(branch.name) ?? { release: branch.release }), cut });
    }
  };

  // When the newest release of each missing branch's series was tagged, to tell dormant branches apart.
  const dateSeries = async (gaps: Map<string, Gap>, signal?: AbortSignal) => {
    const format = "--format=%(refname:lstrip=2)%09%(creatordate:iso-strict)";
    const tags = await git(["for-each-ref", format, "refs/tags/openssl-*", "refs/tags/OpenSSL_*"], signal);
    const latest = new Map<string, number>();
    for (const line of tags.split("\n")) {
      const [tag, date] = line.split("\t");
      const release = tag ? parseRelease(tag) : undefined;
      const time = Date.parse(date ?? "");
      if (release && Number.isFinite(time)) {
        latest.set(release.series, Math.max(latest.get(release.series) ?? -Infinity, time));
      }
    }
    for (const [name, gap] of gaps) {
      const series = gap.missing ? branchSeries(name) : undefined;
      const time = series === undefined ? undefined : latest.get(series);
      if (time !== undefined) gap.series = time;
    }
  };

  const loadRefs = async (signal?: AbortSignal): Promise<PublicRefs> => {
    const config = await run(["config", "--get-regexp", "^remote\\..*\\.url$"], { cwd: checkout.root, signal });
    const remotes =
      config.code === 0
        ? integrationRemotes(config.stdout)
            .map(remote => remote.name)
            .filter(name => /^[\w.-]+$/.test(name))
        : [];
    if (!remotes.length) return { refs: [], branches: new Map(), compared: false, gaps: new Map() };
    const format = "--format=%(refname)%09%(objectname)%09%(committerdate:iso-strict)";
    const [listed, shallow, headsOrWhy] = await Promise.all([
      git(["for-each-ref", format, ...remotes.map(r => `refs/remotes/${r}/`)], signal),
      git(["rev-parse", "--is-shallow-repository"], signal),
      upstream ? upstreamHeads(signal) : undefined,
    ]);
    const theirs = headsOrWhy instanceof Map ? headsOrWhy : undefined;
    const branches: PublicRefs["branches"] = new Map();
    // The copy of each branch, from the first remote that has it.
    const copies = new Map<string, BranchCopy>();
    let newest = 0;
    for (const line of listed.split("\n")) {
      const [ref, sha, date] = line.split("\t");
      const remote = remotes.find(r => ref?.startsWith(`refs/remotes/${r}/`));
      if (!remote || !sha) continue;
      const name = ref.slice(`refs/remotes/${remote}/`.length);
      const release = RELEASE_BRANCH.test(name);
      if (!release && !FEATURE_BRANCH.test(name)) continue;
      // A branch openssl/openssl does not have, a fork's own or one deleted there, is no evidence.
      if (theirs && !theirs.has(name)) continue;
      branches.set(ref, { name, release });
      const time = Date.parse(date ?? "");
      if (!copies.has(name)) copies.set(name, { sha, time, release });
      if (Number.isFinite(time) && time > newest) newest = time;
    }
    const gaps = new Map<string, Gap>();
    if (theirs) await compareCopies(theirs, copies, gaps, signal);
    if (shallow.trim() === "true") await findCuts(branches, gaps, signal);
    if ([...gaps.values()].some(gap => gap.missing)) await dateSeries(gaps, signal);
    return {
      refs: [...branches.keys()],
      branches,
      newest: newest || undefined,
      compared: !!theirs,
      unchecked: typeof headsOrWhy === "string" ? headsOrWhy : undefined,
      gaps,
    };
  };
  // Loaded once per run; a failed load is tried again by the next lookup.
  const refs = (signal?: AbortSignal) =>
    (publicRefs ??= loadRefs(signal).catch(error => {
      publicRefs = undefined;
      throw error;
    }));

  const contained = async (
    shas: string[],
    { refs: names, branches }: PublicRefs,
    signal?: AbortSignal,
  ): Promise<Containment> => {
    // Several --contains options select refs that contain any of the commits. `git tag` uses Git's
    // faster tag-containment walk; for-each-ref over hundreds of tags is several times slower.
    const contains = shas.flatMap(sha => ["--contains", sha]);
    const [heads, tags] = await Promise.all([
      git(["for-each-ref", "--format=%(refname)", ...contains, ...names], signal),
      git(
        ["tag", "--no-column", "--format=%(refname:lstrip=2)", ...contains, "--list", "openssl-*", "OpenSSL_*"],
        signal,
      ),
    ]);
    const found = heads.split("\n").flatMap(ref => branches.get(ref) ?? []);
    const release = sortBranches(found.filter(b => b.release).map(b => b.name));
    return {
      branches: release,
      // Feature branches created after a change reached master also contain it; they only matter
      // when no master or release branch has the change.
      featureBranches: release.length ? [] : sortBranches(found.filter(b => !b.release).map(b => b.name)),
      releases: earliestReleases(tags.split("\n").filter(Boolean)),
    };
  };

  const publicLog = (greps: string[], known: PublicRefs, signal?: AbortSignal) =>
    git(
      ["log", ...greps, "--no-show-signature", "--no-color", LOG_FORMAT, ...known.refs, ...RELEASE_TAGS, "--"],
      signal,
    );

  // One log walk finds the integration commits for every requested PR.
  const integrationCommits = async (numbers: number[], known: PublicRefs, signal?: AbortSignal) => {
    const wanted = new Set(numbers);
    const found = new Map<number, string[]>();
    const log = await publicLog(["-E", ...numbers.map(n => `--grep=${trailerPattern(n)}`)], known, signal);
    for (const { sha, body } of logRecords(log)) {
      for (const match of body.matchAll(TRAILER)) {
        const n = Number(match[1]);
        if (wanted.has(n)) collect(found, n, sha);
      }
    }
    return found;
  };

  // The public commits that revert each of `shas`, by the commit they revert.
  const revertsOf = async (shas: string[], known: PublicRefs, signal?: AbortSignal) => {
    const found = new Map<string, string[]>();
    if (!shas.length) return found;
    const wanted = new Set(shas);
    const log = await publicLog(["-F", ...shas.map(sha => `--grep=This reverts commit ${sha}`)], known, signal);
    for (const { sha, body } of logRecords(log)) {
      for (const [, target] of body.matchAll(REVERTS)) {
        if (wanted.has(target)) collect(found, target, sha);
      }
    }
    return found;
  };

  // A revert that was itself reverted no longer counts; longer chains are rare enough to ignore.
  const standingReverts = async (shas: string[], known: PublicRefs, signal?: AbortSignal) => {
    const reverts = await revertsOf(shas, known, signal);
    const undone = await revertsOf([...new Set([...reverts.values()].flat())], known, signal);
    for (const [sha, list] of reverts) {
      const standing = list.filter(revert => !undone.has(revert));
      if (standing.length) reverts.set(sha, standing);
      else reverts.delete(sha);
    }
    return reverts;
  };

  const lookupPrs = (numbers: number[], known: PublicRefs, signal?: AbortSignal) => {
    const lookup = (async () => {
      const found = await integrationCommits(numbers, known, signal);
      return { found, reverts: await standingReverts([...new Set([...found.values()].flat())], known, signal) };
    })();
    for (const n of numbers) {
      const facts = lookup.then(async ({ found, reverts }): Promise<LocalFacts> => {
        const commits = found.get(n) ?? [];
        const undone = [...new Set(commits.flatMap(sha => reverts.get(sha) ?? []))];
        const [where, back] = await Promise.all([
          commits.length ? contained(commits, known, signal) : NOWHERE,
          undone.length ? contained(undone, known, signal) : undefined,
        ]);
        if (!back) return { commits, ...where };
        const revertedOn = back.branches.length ? back.branches : back.featureBranches;
        return { commits, ...where, reverts: undone, revertedOn, revertedIn: back.releases };
      });
      prFacts.set(n, facts);
    }
  };

  const lookupCommits = (shas: string[], known: PublicRefs, signal?: AbortSignal) => {
    const lookup = (async () => {
      const present = await presentCommits(shas, signal);
      const integrates = new Map<string, number[]>();
      if (present.size) {
        const log = await git(
          ["log", "--no-walk=unsorted", "--no-show-signature", "--no-color", LOG_FORMAT, ...present, "--"],
          signal,
        );
        for (const { sha, body } of logRecords(log)) {
          integrates.set(sha, [...new Set([...body.matchAll(TRAILER)].map(match => Number(match[1])))]);
        }
      }
      return { present, integrates };
    })();
    for (const sha of shas) {
      const facts = lookup.then(async ({ present, integrates }): Promise<CommitFacts> => {
        if (!present.has(sha)) return { in_checkout: false };
        const { branches, featureBranches } = known.refs.length ? await contained([sha], known, signal) : NOWHERE;
        return compact({
          in_checkout: true,
          integrates_prs: integrates.get(sha) ?? [],
          branches,
          feature_branches: featureBranches.length ? featureBranches : undefined,
        });
      });
      commitFacts.set(sha, facts);
    }
  };

  return {
    async prs(items, signal) {
      const results = new Map<number, PrIntegration>();
      const requested = items.flatMap(item => {
        const number = prNumber(item.number);
        return number === undefined ? [] : [{ ...item, number }];
      });
      if (!requested.length) return results;
      let known: PublicRefs;
      try {
        known = await refs(signal);
      } catch {
        signal?.throwIfAborted();
        for (const { number } of requested) {
          results.set(number, unknown("The local integration lookup failed; treat integration as unverified."));
        }
        return results;
      }
      if (!known.refs.length) {
        const note =
          "This checkout has no fetched OpenSSL master or release branches; fetch them to check integration.";
        for (const { number } of requested) results.set(number, unknown(note));
        return results;
      }
      const missing = [...new Set(requested.map(item => item.number))].filter(n => !prFacts.has(n));
      if (missing.length) lookupPrs(missing, known, signal);
      for (const item of requested) {
        try {
          results.set(item.number, describe(await prFacts.get(item.number)!, item, known));
        } catch {
          prFacts.delete(item.number);
          signal?.throwIfAborted();
          const note = "The local integration lookup failed; treat integration as unverified.";
          results.set(item.number, unknown(note, day(known.newest)));
        }
      }
      return results;
    },

    async commits(shas, signal) {
      const results = new Map<string, CommitFacts>();
      const wanted = [...new Set(shas)].filter(sha => /^[a-f0-9]{40}$/.test(sha));
      if (!wanted.length) return results;
      let known: PublicRefs;
      try {
        known = await refs(signal);
      } catch {
        signal?.throwIfAborted();
        return results;
      }
      const missing = wanted.filter(sha => !commitFacts.has(sha));
      if (missing.length) lookupCommits(missing, known, signal);
      for (const sha of wanted) {
        try {
          results.set(sha, await commitFacts.get(sha)!);
        } catch {
          commitFacts.delete(sha);
          signal?.throwIfAborted();
        }
      }
      return results;
    },

    async baseline(signal) {
      let known: PublicRefs;
      try {
        known = await refs(signal);
      } catch {
        signal?.throwIfAborted();
        return { fetched: true, compared: false, unchecked: "the local integration lookup failed", gaps: [] };
      }
      const now = Date.now();
      const gaps = sortBranches(known.gaps.keys()).flatMap(branch => {
        const gap = known.gaps.get(branch)!;
        // A missing branch of a dormant series costs nothing for current PRs.
        const dormant = gap.missing && gap.series !== undefined && gap.series < now - DORMANT_MS;
        if (!gap.release || dormant) return [];
        const reasons = [
          gap.missing && "not fetched",
          gap.behind !== undefined && "behind openssl/openssl",
          gap.cut !== undefined && `cut short by a shallow fetch (nothing before ${day(gap.cut) ?? "its boundary"})`,
        ];
        return [{ branch, why: reasons.filter(Boolean).join(", ") }];
      });
      return compact({ fetched: known.refs.length > 0, compared: known.compared, unchecked: known.unchecked, gaps });
    },
  };
}
