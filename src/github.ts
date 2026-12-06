// Copyright 2026 Mounir IDRASSI
// SPDX-License-Identifier: Apache-2.0

import { DEFAULT_MAX_ISSUES, MAX_ISSUE_NUMBER, MAX_RANGE } from "./config.ts";
import { briefIntegration, type BriefIntegration, type CommitFacts, type IntegrationLookup } from "./integration.ts";
import { GithubHttpError, type GithubTransport } from "./transport.ts";
import { compact, isRecord } from "./util.ts";

const REPO = "openssl/openssl";
const API = `repos/${REPO}`;
const REPO_API = `https://api.github.com/${API}`;
const INVENTORY_PAGE_SIZE = 50;
const GRAPHQL_BATCH = 40;
export const PAGE_SIZE = 10;
export const PR_FILES_PAGE_SIZE = 30;
export const TIMELINE_PAGE_SIZE = 50;
export const MAX_SEARCH_PAGE = 10;
export const MAX_SEARCH_TERMS = 160;
const COMMENT_PREVIEW = 2_000;
// The trimmed reads the tools return, kept for the run; least recently used go first.
const CACHE_CHARS = 32 * 1024 * 1024;

export type Issue = { number: number; title: string; state: "OPEN" | "CLOSED"; createdAt: string };
/** An issue left out as already triaged, with the triage labels it had. */
export type SkippedIssue = Issue & { labels: string[] };
/** `skipped` is set when the run left out already-triaged issues, even if there were none. */
export type Inventory = { start: number; end: number; capturedAt: string; issues: Issue[]; skipped?: SkippedIssue[] };
export type IssueEvidence = Row & { number: number; body: string };
type Row = Record<string, unknown>;

// OpenSSL maintainers mark an issue they have triaged with a "triaged: <kind>" label.
export const isTriageLabel = (name: string): boolean => /^triaged:/i.test(name);

function object(value: unknown): Row {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Unexpected GitHub response shape");
  return value as Row;
}

function array(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error("Unexpected GitHub response shape");
  return value;
}

const pick = (row: Row, keys: readonly string[]): Row => Object.fromEntries(keys.map(key => [key, row[key]]));
const endpoint = (path: string, params: Record<string, string>) => `${path}?${new URLSearchParams(params)}`;
const validNumber = (n: unknown): n is number =>
  typeof n === "number" && Number.isInteger(n) && n >= 1 && n <= MAX_ISSUE_NUMBER;
const moved = (status: number) => status >= 300 && status < 400;

// gh follows a redirect that names its destination, and GitHub answers a moved issue with one when
// this account can read the new repository, which may be private. So every object read must name
// openssl/openssl, or the read fails like curl's unfollowed 301.
const inRepository = (value: unknown, expected: string, prefix = false) =>
  typeof value === "string" && (prefix ? value.startsWith(expected) : value === expected);

function requireRepository(value: unknown, expected: string, item: string, prefix = false): void {
  if (!inRepository(value, expected, prefix)) {
    throw new GithubHttpError(
      301,
      `${item} has moved out of openssl/openssl (GitHub answered from another repository), so it was not read.`,
    );
  }
}

export type GithubReads = { requests: number; reused: number };
export type GithubCache = {
  /** The kept value for a key, else the loaded one, kept if `keep` allows. Values must be plain JSON data. */
  read: <T>(key: string, load: () => Promise<T>, keep?: (value: T) => boolean) => Promise<T>;
};

export function githubCache(reads: GithubReads = { requests: 0, reused: 0 }, maxChars = CACHE_CHARS): GithubCache {
  // JSON text, so every read gets its own copy. Map order is insertion order, so the first entry
  // is the least recently used.
  const entries = new Map<string, string>();
  let size = 0;
  const drop = (key: string) => {
    size -= entries.get(key)?.length ?? 0;
    entries.delete(key);
  };
  return {
    async read(key, load, keep) {
      const kept = entries.get(key);
      if (kept !== undefined) {
        reads.reused++;
        entries.delete(key);
        entries.set(key, kept);
        return JSON.parse(kept);
      }
      reads.requests++;
      const value = await load();
      const text = !keep || keep(value) ? JSON.stringify(value) : undefined;
      if (text === undefined || text.length > maxChars) return value;
      drop(key);
      entries.set(key, text);
      size += text.length;
      for (const old of entries.keys()) {
        if (size <= maxChars) break;
        drop(old);
      }
      return value;
    },
  };
}

function parseIssueRow(row: Row, number: number, state: unknown, createdAt: unknown): Issue {
  const valid =
    row.number === number &&
    typeof row.title === "string" &&
    (state === "OPEN" || state === "CLOSED") &&
    typeof createdAt === "string" &&
    Number.isFinite(Date.parse(createdAt));
  if (!valid) throw new Error(`GitHub inventory incomplete at #${number}`);
  return { number, title: row.title as string, state, createdAt };
}

function restIssue(row: Row, number: number): Issue {
  const state = row.state === "open" ? "OPEN" : row.state === "closed" ? "CLOSED" : row.state;
  return parseIssueRow(row, number, state, row.created_at);
}

function labelNames(labels: unknown[]): string[] {
  return labels.map(label => {
    const { name } = object(label);
    if (typeof name !== "string") throw new Error("Unexpected GitHub response shape");
    return name;
  });
}

function fullBody(row: Row): string {
  if (row.body === null) return "";
  if (typeof row.body !== "string") throw new Error("GitHub did not return the text body");
  return row.body;
}

const ITEM_FIELDS = ["number", "title", "state", "created_at", "updated_at", "closed_at", "html_url"];
const COMMENT_FIELDS = ["author_association", "created_at", "html_url"];

function parseIssueEvidence(row: Row, number: number): IssueEvidence {
  requireRepository(row.repository_url, REPO_API, `#${number}`);
  if (row.number !== number) throw new Error(`GitHub returned a different item for #${number}`);
  const labels = array(row.labels).map(label => object(label).name);
  const author = row.user ? object(row.user).login : undefined;
  const author_association = typeof row.author_association === "string" ? row.author_association : undefined;
  const milestone = row.milestone ? object(row.milestone).title : undefined;
  return compact({
    ...pick(row, [...ITEM_FIELDS, "state_reason", "comments"]),
    number,
    author,
    author_association,
    labels,
    milestone,
    body: fullBody(row),
  }) as IssueEvidence;
}

export async function readIssueEvidence(
  github: GithubTransport,
  number: number,
  signal?: AbortSignal,
): Promise<IssueEvidence> {
  const row = object((await github.get(`${API}/issues/${number}`, signal)).data);
  return parseIssueEvidence(row, number);
}

function listEndpoint(page?: { number: number; cursor?: string }): string {
  const params: Record<string, string> = {
    state: "all",
    sort: "created",
    direction: "desc",
    per_page: String(INVENTORY_PAGE_SIZE),
  };
  if (page) params.page = String(page.number);
  if (page?.cursor) params.after = page.cursor;
  return endpoint(`${API}/issues`, params);
}

function listed(data: unknown): Row[] {
  const rows = array(data).map(object);
  for (const row of rows) requireRepository(row.repository_url, REPO_API, "An entry in the repository listing");
  return rows;
}

export type InventoryOptions = {
  signal: AbortSignal;
  onProgress?: (message: string) => void;
  /** Receives the full bodies the listing returned, so they need no request of their own. */
  bodies?: Map<number, IssueEvidence>;
  /** Record issues that have a triage label as skipped instead of inventorying them. */
  skipTriaged?: boolean;
  /** The most issues left to assess. */
  maxIssues?: number;
};

type AddIssue = (issue: Issue, labels: () => string[]) => boolean;

export async function listIssues(
  github: GithubTransport,
  range: { start: number; end?: number },
  { signal, onProgress = () => {}, bodies, skipTriaged = false, maxIssues = DEFAULT_MAX_ISSUES }: InventoryOptions,
): Promise<Inventory> {
  const { start } = range;
  onProgress(`Reading GitHub's latest issue and PR numbers via ${github.label}`);
  const first = await github.get(listEndpoint(), signal);
  const latest = listed(first.data);
  const numbers = latest.map(row => row.number);
  if (!numbers.length || !numbers.every(validNumber)) {
    throw new Error("GitHub did not return a valid repository inventory");
  }
  const ceiling = Math.max(...numbers);
  const end = range.end ?? ceiling;
  const capturedAt = new Date().toISOString();
  if (start > ceiling || end > ceiling) {
    throw new Error(`Issue range exceeds the latest observed issue or PR number (#${ceiling})`);
  }
  if (end - start + 1 > MAX_RANGE) {
    throw new Error(`Range exceeds ${MAX_RANGE} issue/PR numbers. Use /openssl-triage ${start} <end> to split it.`);
  }

  const skipped: SkippedIssue[] = [];
  const inventory: Inventory = { start, end, capturedAt, issues: [], ...(skipTriaged ? { skipped } : {}) };
  // Labels are only read when skipping. Returns whether the issue is to be assessed.
  const add: AddIssue = (issue, labels) => {
    const triage = skipTriaged ? labels().filter(isTriageLabel) : [];
    if (triage.length) {
      skipped.push({ ...issue, labels: triage });
      return false;
    }
    inventory.issues.push(issue);
    if (inventory.issues.length > maxIssues) {
      throw new Error(
        `Range contains more than ${maxIssues} ${skipTriaged ? "untriaged " : ""}issues. ` +
          `Split it with /openssl-triage ${start} <end>, or raise the issue limit with /openssl-triage config.`,
      );
    }
    return true;
  };
  const restLabels = (row: Row) => () => labelNames(array(row.labels));
  // REST listings carry full bodies; keeping them spares an anonymous run a request per issue.
  const remember = (row: Row, number: number) => {
    if (bodies && (typeof row.body === "string" || row.body === null) && Array.isArray(row.labels)) {
      bodies.set(number, parseIssueEvidence(row, number));
    }
  };

  if (github.query) {
    await listByNumber(github.query, inventory, signal, onProgress, add, skipTriaged);
    const assessed = new Set(inventory.issues.map(issue => issue.number));
    for (const row of latest) if (validNumber(row.number) && assessed.has(row.number)) remember(row, row.number);
  } else if (end < Math.min(...numbers)) {
    // Anonymous GitHub has no GraphQL. Exact reads of an older range avoid paging over thousands of
    // newer entries; the search index is never used.
    for (let number = start; number <= end; number++) {
      signal.throwIfAborted();
      onProgress(`Reading GitHub number #${number} via ${github.label} (through #${end})`);
      let row: Row;
      try {
        row = object((await github.get(`${API}/issues/${number}`, signal)).data);
      } catch (error) {
        // Deleted and moved numbers are no longer openssl/openssl issues.
        const gone =
          error instanceof GithubHttpError && (error.status === 404 || error.status === 410 || moved(error.status));
        if (gone) continue;
        throw error;
      }
      if (!inRepository(row.repository_url, REPO_API)) continue;
      if (row.number !== number) throw new Error(`GitHub inventory incomplete at #${number}`);
      if (!Object.hasOwn(row, "pull_request") && add(restIssue(row, number), restLabels(row))) remember(row, number);
    }
  } else {
    await pageNewestFirst(github, { first, latest, start, end, ceiling }, signal, onProgress, (row, number) => {
      if (add(restIssue(row, number), restLabels(row))) remember(row, number);
    });
  }
  inventory.issues.sort((a, b) => a.number - b.number);
  skipped.sort((a, b) => a.number - b.number);
  return inventory;
}

// Pages the REST listing from the newest entry down to `start`, reusing the first page.
async function pageNewestFirst(
  github: GithubTransport,
  {
    first,
    latest,
    start,
    end,
    ceiling,
  }: { first: { headers: Headers }; latest: Row[]; start: number; end: number; ceiling: number },
  signal: AbortSignal,
  onProgress: (message: string) => void,
  onIssue: (row: Row, number: number) => void,
): Promise<void> {
  const seen = new Set<number>();
  let rows = latest;
  let headers = first.headers;
  let oldest = Infinity;
  for (let page = 1; ; page++) {
    signal.throwIfAborted();
    const previousOldest = oldest;
    for (const row of rows) {
      const number = row.number;
      if (!validNumber(number)) throw new Error("GitHub returned an invalid issue or PR number");
      if (seen.has(number) || number > ceiling) continue;
      if (number > oldest) throw new Error("GitHub inventory was not ordered newest first; retry the run");
      seen.add(number);
      oldest = number;
      if (number >= start && number <= end && !Object.hasOwn(row, "pull_request")) onIssue(row, number);
    }
    const link = headers.get("link")?.match(/<([^>]+)>\s*;\s*rel="next"/i)?.[1];
    if (oldest <= start || !link) return;
    if (oldest === previousOldest) throw new Error("GitHub inventory pagination did not advance; retry the run");
    // Reuse only GitHub's opaque `after` value, never the returned address.
    const cursor = new URL(link).searchParams.get("after") ?? undefined;
    if (cursor !== undefined && !/^[A-Za-z0-9_+=/-]{1,1024}$/.test(cursor)) {
      throw new Error("Invalid GitHub inventory cursor");
    }
    onProgress(`Reading GitHub inventory page ${page + 1} via ${github.label} (through #${end})`);
    const response = await github.get(listEndpoint({ number: page + 1, cursor }), signal);
    rows = listed(response.data);
    headers = response.headers;
  }
}

// Exact number lookups, so gaps and PRs in GitHub's shared number space are never taken for issues.
async function listByNumber(
  query: NonNullable<GithubTransport["query"]>,
  { start, end }: Inventory,
  signal: AbortSignal,
  onProgress: (message: string) => void,
  add: AddIssue,
  withLabels: boolean,
): Promise<void> {
  const labels = withLabels ? " labels(first:100){nodes{name}}" : "";
  for (let first = start; first <= end; first += GRAPHQL_BATCH) {
    signal.throwIfAborted();
    const last = Math.min(first + GRAPHQL_BATCH - 1, end);
    onProgress(`Checking GitHub numbers #${first}–#${last} (through #${end})`);
    const numbers = Array.from({ length: last - first + 1 }, (_, i) => first + i);
    const fields = numbers
      .map(n => `n${n}:issueOrPullRequest(number:${n}){__typename ... on Issue{number title state createdAt${labels}}}`)
      .join(" ");
    const response = object(
      (await query(`query {repository(owner:"openssl",name:"openssl"){${fields}}}`, signal)).data,
    );
    const rows = object(object(response.data).repository);
    const missing = new Set<string>();
    for (const item of response.errors === undefined ? [] : array(response.errors)) {
      const error = object(item);
      const path = array(error.path);
      const alias = path[1];
      const notFound =
        error.type === "NOT_FOUND" &&
        path.length === 2 &&
        path[0] === "repository" &&
        typeof alias === "string" &&
        numbers.some(n => alias === `n${n}`) &&
        rows[alias] === null;
      if (!notFound) throw new Error("GitHub inventory query failed");
      missing.add(alias);
    }
    for (const number of numbers) {
      const alias = `n${number}`;
      if (missing.has(alias)) continue;
      const row = rows[alias] as Row | undefined | null;
      if (row?.__typename === "PullRequest") continue;
      if (row?.__typename !== "Issue") throw new Error(`GitHub inventory incomplete at #${number}`);
      add(parseIssueRow(row, number, row.state, row.createdAt), () => labelNames(array(object(row.labels).nodes)));
    }
  }
}

/** What a model-facing read needs: the transport, and the run's integration facts and read cache. */
export type ReadContext = {
  github: GithubTransport;
  integration?: IntegrationLookup;
  cache?: GithubCache;
  signal?: AbortSignal;
};

const cached = <T>({ cache }: ReadContext, key: string, load: () => Promise<T>, keep?: (value: T) => boolean) =>
  cache ? cache.read(key, load, keep) : load();

const UTC_DATE_OR_TIME = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}Z)?$/;
function validateDateBound(value: string): number {
  const time = UTC_DATE_OR_TIME.test(value) ? Date.parse(value) : NaN;
  if (!Number.isFinite(time) || !new Date(time).toISOString().startsWith(value.slice(0, 10))) {
    throw new Error("Use a UTC timestamp (YYYY-MM-DDTHH:MM:SSZ) or date (YYYY-MM-DD)");
  }
  return time;
}

// The only model-facing search. Each word is quoted, so terms cannot add qualifiers or operators.
export async function githubSearch(
  context: ReadContext,
  kind: "issue" | "pr",
  terms: string,
  {
    page = 1,
    before,
    after,
    state,
  }: { page?: number; before?: string; after?: string; state?: "open" | "closed" } = {},
): Promise<string> {
  if (!/^[\p{L}\p{N}_./+\- ]{2,160}$/u.test(terms) || !/[\p{L}\p{N}]/u.test(terms)) {
    throw new Error("Use plain search words, paths, or symbols without quotes or search qualifiers");
  }
  const beforeTime = before ? validateDateBound(before) : undefined;
  const afterTime = after ? validateDateBound(after) : undefined;
  if (beforeTime !== undefined && afterTime !== undefined && afterTime >= beforeTime) {
    throw new Error("after must be earlier than before");
  }
  let created = before ? `created:<${before}` : after ? `created:>${after}` : undefined;
  if (afterTime !== undefined && beforeTime !== undefined) {
    // GitHub's range syntax is inclusive and timestamps have one-second resolution.
    // An exclusive date-only lower bound excludes that whole UTC day.
    const first = afterTime + (after?.length === 10 ? 86_400_000 : 1_000);
    const last = beforeTime - 1_000;
    if (first > last) return JSON.stringify({ total_count: 0, incomplete_results: false, items: [] });
    const stamp = (time: number) => new Date(time).toISOString().replace(".000Z", "Z");
    created = `created:${stamp(first)}..${stamp(last)}`;
  }
  const { github, integration, signal } = context;
  const words = terms
    .trim()
    .split(/ +/)
    .map(word => `"${word}"`);
  const query = [
    `repo:${REPO}`,
    `is:${kind}`,
    ...(state ? [`is:${state}`] : []),
    ...words,
    ...(created ? [created] : []),
  ].join(" ");
  const path = endpoint("search/issues", { q: query, per_page: String(PAGE_SIZE), page: String(page) });
  const load = async () => {
    const row = object((await github.get(path, signal)).data);
    const items = array(row.items).map((item): Row => {
      const hit = object(item);
      requireRepository(hit.repository_url, REPO_API, "A search hit");
      const labels = Array.isArray(hit.labels) ? array(hit.labels).map(label => object(label).name) : undefined;
      const comments = typeof hit.comments === "number" ? hit.comments : undefined;
      const state_reason = typeof hit.state_reason === "string" ? hit.state_reason : undefined;
      const draft = typeof hit.draft === "boolean" ? hit.draft : undefined;
      return compact({ ...pick(hit, ITEM_FIELDS), labels, comments, state_reason, draft });
    });
    return { total_count: row.total_count, incomplete_results: row.incomplete_results, items };
  };
  // A search GitHub cut short is not kept, so a repeat can still get the full results.
  const found = await cached(context, path, load, result => result.incomplete_results === false);
  // The facts are current to the same date for every hit, so the date is given once.
  let current: string | undefined;
  if (kind === "pr" && integration) {
    const facts = await integration.prs(found.items, signal);
    for (const item of found.items) {
      const pr = typeof item.number === "number" ? facts.get(item.number) : undefined;
      if (!pr) continue;
      item.integration = briefIntegration(pr);
      current ??= pr.refs_current_to;
    }
  }
  const { total_count, incomplete_results, items } = found;
  return JSON.stringify({
    total_count,
    incomplete_results,
    ...(current ? { integration_refs_current_to: current } : {}),
    items,
  });
}

type TimelineSource = {
  kind: "issue" | "pr";
  number: number;
  title?: unknown;
  state?: unknown;
  closed_at?: unknown;
  html_url?: unknown;
  integration?: BriefIntegration;
};
type TimelineEvent = {
  commit_id?: string;
  commit_html_url?: string;
  local_commit?: CommitFacts;
  source?: TimelineSource;
};

// A PR is also an issue for GitHub's timeline endpoint. Head-branch commits, force pushes, and
// approvals are not integration evidence. A referenced commit often integrates a different PR that
// merely mentions this one, so each same-repository commit is annotated with the PR its trailer
// names and its local branches/releases. Same-repository cross-references expose linking PRs and
// issues (e.g. "Fixes #N" or duplicates) without leaking external repositories.
async function readTimeline(context: ReadContext, number: number, page: number): Promise<string> {
  const { github, integration, signal } = context;
  const path = endpoint(`${API}/issues/${number}/timeline`, {
    per_page: String(TIMELINE_PAGE_SIZE),
    page: String(page),
  });
  const relevant = new Set(["referenced", "cross-referenced", "merged", "closed", "reopened"]);
  const { events, next } = await cached(context, path, async () => {
    const { data, headers } = await github.get(path, signal);
    const all = array(data).map(object);
    for (const row of all) {
      if (typeof row.url === "string") requireRepository(row.url, `${REPO_API}/`, `#${number}`, true);
    }
    const events: (TimelineEvent & Row)[] = [];
    for (const row of all) {
      if (typeof row.event !== "string" || !relevant.has(row.event)) continue;
      if (row.event === "cross-referenced") {
        // External or private repositories may link to a public OpenSSL issue; silently drop them.
        const source = isRecord(row.source) && isRecord(row.source.issue) ? row.source.issue : undefined;
        if (!source || !inRepository(source.repository_url, REPO_API) || !validNumber(source.number)) continue;
        events.push({
          event: row.event,
          actor: row.actor ? object(row.actor).login : undefined,
          created_at: row.created_at,
          source: compact({
            kind: Object.hasOwn(source, "pull_request") ? ("pr" as const) : ("issue" as const),
            number: source.number,
            title: source.title,
            state: source.state,
            closed_at: source.closed_at,
            html_url: source.html_url,
          }),
        });
        continue;
      }
      requireRepository(row.url, `${REPO_API}/issues/events/`, `#${number}`, true);
      const sha = typeof row.commit_id === "string" && /^[a-f0-9]{40}$/.test(row.commit_id) ? row.commit_id : undefined;
      const sameRepo = sha && row.commit_url === `${REPO_API}/commits/${sha}`;
      events.push({
        event: row.event,
        actor: row.actor ? object(row.actor).login : undefined,
        created_at: row.created_at,
        commit_id: sha,
        commit_html_url: sameRepo ? `https://github.com/${REPO}/commit/${sha}` : undefined,
      });
    }
    return { events, next: /<[^>]+>\s*;\s*rel="next"/i.test(headers.get("link") ?? "") };
  });
  const ownCommit = (event: TimelineEvent) => (event.commit_html_url ? event.commit_id : undefined);
  const shas = events.flatMap(event => ownCommit(event) ?? []);
  if (integration && shas.length) {
    const facts = await integration.commits(shas, signal);
    for (const event of events) {
      const sha = ownCommit(event);
      const found = sha && facts.get(sha);
      if (found) event.local_commit = found;
    }
  }
  let current: string | undefined;
  const linkedPrs = events.flatMap(event => (event.source?.kind === "pr" ? [event.source] : []));
  if (integration && linkedPrs.length) {
    const facts = await integration.prs(linkedPrs, signal);
    for (const source of linkedPrs) {
      const pr = facts.get(source.number);
      if (!pr) continue;
      source.integration = briefIntegration(pr);
      current ??= pr.refs_current_to;
    }
  }
  return JSON.stringify({
    page,
    next_page: next ? page + 1 : null,
    ...(current ? { integration_refs_current_to: current } : {}),
    events,
  });
}

async function readPr(context: ReadContext, number: number): Promise<string> {
  const { github, integration, signal } = context;
  const path = `${API}/pulls/${number}`;
  const { body, ...pr } = await cached(context, path, async (): Promise<Row & { body: string }> => {
    const row = object((await github.get(path, signal)).data);
    requireRepository(row.url, `${REPO_API}/pulls/${number}`, `#${number}`);
    const fields = pick(row, [...ITEM_FIELDS, "merged", "merged_at", "merge_commit_sha", "changed_files"]);
    const author = row.user ? object(row.user).login : undefined;
    const author_association = typeof row.author_association === "string" ? row.author_association : undefined;
    const draft = typeof row.draft === "boolean" ? row.draft : undefined;
    const labels = Array.isArray(row.labels) ? array(row.labels).map(label => object(label).name) : undefined;
    const milestone = row.milestone ? object(row.milestone).title : undefined;
    const comments = typeof row.comments === "number" ? row.comments : undefined;
    const review_comments = typeof row.review_comments === "number" ? row.review_comments : undefined;
    return compact({
      ...fields,
      author,
      author_association,
      draft,
      labels,
      milestone,
      comments,
      review_comments,
      base: object(row.base).ref,
      body: fullBody(row),
    }) as Row & { body: string };
  });
  const state = { number, state: pr.state, closed_at: pr.closed_at };
  const facts = integration && (await integration.prs([state], signal)).get(number);
  return JSON.stringify({ ...pr, ...(facts ? { integration: facts } : {}), body });
}

function formatCommentPage(rows: (Row & { body: string })[], commentIndex?: number): string {
  if (commentIndex !== undefined) {
    if (commentIndex > rows.length) throw new Error("No comment at that index on this page");
    const { body, ...details } = rows[commentIndex - 1];
    return JSON.stringify({ ...details, comment_index: commentIndex, body });
  }
  const listing = rows.map(({ body, ...details }, i) =>
    body.length <= COMMENT_PREVIEW
      ? { ...details, comment_index: i + 1, body }
      : { ...details, comment_index: i + 1, body_length: body.length, body_preview: body.slice(0, COMMENT_PREVIEW) },
  );
  return JSON.stringify(listing);
}

// One page serves both the listing, with long comments previewed, and a full read of any comment on it.
async function readComments(
  context: ReadContext,
  number: number,
  page: number,
  commentIndex?: number,
): Promise<string> {
  const { github, signal } = context;
  const path = endpoint(`${API}/issues/${number}/comments`, { per_page: String(PAGE_SIZE), page: String(page) });
  const rows = await cached(context, path, async () =>
    array((await github.get(path, signal)).data).map(item => {
      const row = object(item);
      requireRepository(row.issue_url, `${REPO_API}/issues/${number}`, `#${number}`);
      return {
        author: row.user ? object(row.user).login : undefined,
        ...pick(row, COMMENT_FIELDS),
        body: fullBody(row),
      };
    }),
  );
  return formatCommentPage(rows, commentIndex);
}

// Inline code-review comments on a PR (/pulls/{number}/comments).
async function readPrReviewComments(
  context: ReadContext,
  number: number,
  page: number,
  commentIndex?: number,
): Promise<string> {
  const { github, signal } = context;
  const path = endpoint(`${API}/pulls/${number}/comments`, { per_page: String(PAGE_SIZE), page: String(page) });
  const rows = await cached(context, path, async () =>
    array((await github.get(path, signal)).data).map(item => {
      const row = object(item);
      requireRepository(row.pull_request_url, `${REPO_API}/pulls/${number}`, `#${number}`);
      return compact({
        author: row.user ? object(row.user).login : undefined,
        ...pick(row, COMMENT_FIELDS),
        path: typeof row.path === "string" ? row.path : undefined,
        ...pick(row, [
          "line",
          "side",
          "start_line",
          "start_side",
          "original_line",
          "original_start_line",
          "commit_id",
          "original_commit_id",
        ]),
        in_reply_to_id: typeof row.in_reply_to_id === "number" ? row.in_reply_to_id : undefined,
        body: fullBody(row),
      }) as Row & { body: string };
    }),
  );
  return formatCommentPage(rows, commentIndex);
}

async function readPrFiles(context: ReadContext, number: number, page: number): Promise<string> {
  const { github, signal } = context;
  const path = endpoint(`${API}/pulls/${number}/files`, { per_page: String(PR_FILES_PAGE_SIZE), page: String(page) });
  const files = await cached(context, path, async () =>
    array((await github.get(path, signal)).data).map(item => {
      const file = object(item);
      requireRepository(file.contents_url, `${REPO_API}/contents/`, `#${number}`, true);
      return compact({
        ...pick(file, ["filename", "previous_filename", "status"]),
        additions: typeof file.additions === "number" ? file.additions : undefined,
        deletions: typeof file.deletions === "number" ? file.deletions : undefined,
      });
    }),
  );
  return JSON.stringify(files);
}

export type ReadKind = "issue" | "pr" | "comments" | "pr-review-comments" | "pr-files" | "timeline" | "pr-timeline";

export async function githubRead(
  context: ReadContext,
  kind: ReadKind,
  number: number,
  { page = 1, commentIndex }: { page?: number; commentIndex?: number } = {},
): Promise<string> {
  if (commentIndex !== undefined && kind !== "comments" && kind !== "pr-review-comments") {
    throw new Error("comment_index applies only to a comments page (comments or pr-review-comments)");
  }
  switch (kind) {
    case "issue":
      return JSON.stringify(
        await cached(context, `${API}/issues/${number}`, () =>
          readIssueEvidence(context.github, number, context.signal),
        ),
      );
    case "pr":
      return readPr(context, number);
    case "comments":
      return readComments(context, number, page, commentIndex);
    case "pr-review-comments":
      return readPrReviewComments(context, number, page, commentIndex);
    case "pr-files":
      return readPrFiles(context, number, page);
    case "timeline":
    case "pr-timeline":
      return readTimeline(context, number, page);
  }
}
