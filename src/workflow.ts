// Copyright 2026 Mounir IDRASSI
// SPDX-License-Identifier: Apache-2.0

import { readFile } from "node:fs/promises";
import type { Usage } from "@earendil-works/pi-ai";
import { parseAssessments } from "./assessment.ts";
import { digest, initialProgress, type Progress } from "./checkpoint.ts";
import { BATCH_SIZE, type ResolvedPass } from "./config.ts";
import { diagnosticText } from "./diagnostics.ts";
import {
  githubCache,
  type GithubCache,
  type GithubReads,
  type Inventory,
  type Issue,
  type IssueEvidence,
} from "./github.ts";
import { baselineText, type IntegrationLookup } from "./integration.ts";
import { draftPrompt, repairPrompt, resumeRevisionPrompt, reviewPrompt, revisionPrompt } from "./prompts.ts";
import { formatReport } from "./report.ts";
import type { ModelRetry } from "./retry.ts";
import type { Checkout } from "./source.ts";
import { atomicWrite, fileVersion } from "./storage.ts";
import type { GithubWait } from "./transport.ts";
import { errorMessage, plural } from "./util.ts";

const USAGE_KEYS = ["usd", "messages", "tokens", "priced", "estimated", "unpriced"] as const;
export type UsageTotals = Record<(typeof USAGE_KEYS)[number], number>;
const emptyUsage = (): UsageTotals => ({ usd: 0, messages: 0, tokens: 0, priced: 0, estimated: 0, unpriced: 0 });
// A report already on disk is only read back up to this size to check whether it is this run's.
const MAX_REPORT_BYTES = 4 * 1024 * 1024;

export function addUsage(total: UsageTotals, usage: Usage | undefined) {
  total.messages++;
  if (usage && Number.isFinite(usage.totalTokens)) total.tokens += usage.totalTokens;
  const cost = usage?.cost;
  if (!usage || !cost || !Number.isFinite(cost.total) || cost.total < 0) {
    total.unpriced++;
    return;
  }
  if (!cost.totalFromProvider) {
    // Without billed cost, a zero component may mean a free category or absent pricing.
    const categories = ["input", "output", "cacheRead", "cacheWrite"] as const;
    const missing = !usage.totalTokens || categories.some(key => usage[key] > 0 && !(cost[key] > 0));
    if (missing) total.unpriced++;
    if (missing && cost.total === 0) return;
    total.estimated++;
  }
  total.priced++;
  total.usd += cost.total;
}

/** A response that needed the tool-free structural repair request, and the problems that made it fail. */
export type Repair = { batch: number; issues: number[]; reason: string };
export type PassStats = {
  pass: ResolvedPass;
  index: number;
  started: number;
  duration?: number;
  usage: UsageTotals;
  retries: (ModelRetry & { batch: number })[];
  repairs: Repair[];
};
/**
 * The model's GitHub requests and cache hits, rate-limit waits (`wait` while one lasts), and reads
 * web reader tools answered while a limit was spent, by tool, with notes on tools set aside.
 */
export type GithubStats = GithubReads & {
  waits: number;
  wait?: GithubWait;
  web?: Record<string, number>;
  webNotes?: readonly string[];
};
export type RunStats = {
  started: number;
  duration?: number;
  status: string;
  detail?: string;
  retry?: ModelRetry & { until: number };
  /** Set once publication can no longer be cancelled. */
  committing?: boolean;
  total: UsageTotals;
  passes: PassStats[];
  github: GithubStats;
};
export const newRun = (): RunStats => ({
  started: performance.now(),
  status: "Preparing inventory",
  total: emptyUsage(),
  passes: [],
  github: { requests: 0, reused: 0, waits: 0 },
});

export function formatTime(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(s / 60);
  return m ? `${m}m ${String(s % 60).padStart(2, "0")}s` : `${s}s`;
}

export function formatGithub({ requests, reused, waits, web }: GithubStats): string {
  const parts = [`${plural(requests, "request")} for the model`];
  if (reused) parts.push(`${plural(reused, "repeat")} answered from this run's cache`);
  for (const [tool, reads] of Object.entries(web ?? {}))
    parts.push(`${plural(reads, "read")} through ${tool} while rate-limited`);
  if (waits) parts.push(`${waits} rate-limit ${waits === 1 ? "wait" : "waits"}`);
  return parts.join(" · ");
}

/** Whether the run used GitHub in a way worth reporting. */
export const githubUsed = ({ requests, reused, waits, web }: GithubStats): boolean =>
  !!(requests || reused || waits || web);

function sumUsage(earlier: UsageTotals, now: UsageTotals): UsageTotals {
  const total = emptyUsage();
  for (const key of USAGE_KEYS) total[key] = earlier[key] + now[key];
  return total;
}

function usageText(usage: UsageTotals): string {
  if (!usage.messages) return "no model requests";
  const responses = `${usage.messages.toLocaleString("en-US")} model ${usage.messages === 1 ? "response" : "responses"}`;
  return `${responses} · ${usage.tokens.toLocaleString("en-US")} tokens · ${formatCost(usage)}`;
}

export function formatCost(usage: UsageTotals): string {
  if (usage.messages === 0) return "no usage yet";
  const amount = usage.usd === 0 ? "$0.00" : usage.usd < 0.0001 ? "<$0.0001" : `$${usage.usd.toFixed(4)}`;
  if (!usage.priced) return "cost unavailable";
  return `${amount}${usage.estimated ? " est." : " reported"}${usage.unpriced ? " + unpriced usage" : ""}`;
}

export type Batch = {
  pass: ResolvedPass;
  inventory: Inventory;
  checkout: Checkout;
  issues: Issue[];
  issueEvidence: ReadonlyMap<number, IssueEvidence>;
  prior: ReadonlyMap<number, string>;
  integration?: IntegrationLookup;
  githubCache?: GithubCache;
  batchTimeoutMinutes?: number;
  signal: AbortSignal;
  onActivity: (description: string) => void;
  onUsage: (usage: Usage | undefined) => void;
  onRetry?: (retry: ModelRetry) => void;
  onRetryStart?: () => void;
  /** Called with the problems that make a response need the structural repair request. */
  onRepair?: (reason: string) => void;
};
/** Each prompt phase gets its own request budget. */
export type PromptPhase = "research" | "rewrite" | "repair";
export type Conversation = { prompt: (text: string, phase?: PromptPhase) => Promise<string>; dispose: () => void };
export type OpenConversation = (batch: Batch) => Conversation;

// A conservative estimate that leaves room for tool output, the review memo and the response, not a
// truncation limit: a very long issue gets a batch of its own.
function groupIssues(
  issues: Issue[],
  evidence: ReadonlyMap<number, IssueEvidence>,
  prior: ReadonlyMap<number, string>,
  batchSize: number,
  contextWindow?: number,
): Issue[][] {
  const budget = contextWindow && contextWindow > 0 ? Math.floor(contextWindow / 3) : 32_000;
  const groups: Issue[][] = [];
  let current: Issue[] = [];
  let size = 0;
  for (const issue of issues) {
    const full = evidence.get(issue.number);
    if (!full) throw new Error(`Missing full issue evidence for #${issue.number}`);
    const bytes = Buffer.byteLength(JSON.stringify(full)) + Buffer.byteLength(prior.get(issue.number) ?? "");
    if (current.length && (current.length >= batchSize || size + bytes > budget)) {
      groups.push(current);
      current = [];
      size = 0;
    }
    current.push(issue);
    size += bytes;
  }
  if (current.length) groups.push(current);
  return groups;
}

async function runBatch(
  batch: Batch,
  open: OpenConversation,
  memo: string | undefined,
  saveMemo: (text: string) => Promise<void>,
): Promise<Map<number, string>> {
  const { pass, inventory, checkout, issues, issueEvidence, prior } = batch;
  const fullIssues = issues.map(issue => issueEvidence.get(issue.number)!);
  const conversation = open(batch);
  const prompt = async (text: string, phase: PromptPhase) => {
    batch.signal.throwIfAborted();
    const response = await conversation.prompt(text, phase);
    batch.signal.throwIfAborted();
    return response;
  };
  try {
    let output: string;
    if (pass.kind === "review") {
      const previous = issues.map(i => prior.get(i.number)).join("\n\n");
      if (memo !== undefined) {
        batch.onActivity("Rewriting from saved fact-check memo");
        // A research budget: without the memo's tool results, the model may need to recheck evidence.
        output = await prompt(
          resumeRevisionPrompt(inventory, issues, checkout.head, fullIssues, previous, memo),
          "research",
        );
      } else {
        batch.onActivity("Fact-checking prior assessments");
        const notes = await prompt(reviewPrompt(inventory, issues, checkout.head, fullIssues, previous), "research");
        if (notes.trim()) await saveMemo(notes);
        batch.onActivity("Rewriting standalone sections");
        output = await prompt(revisionPrompt(issues), "rewrite");
      }
    } else {
      batch.onActivity("Researching and drafting assessments");
      output = await prompt(draftPrompt(inventory, issues, checkout.head, fullIssues), "research");
    }
    try {
      return parseAssessments(output, issues);
    } catch (error) {
      batch.onActivity("Repairing Markdown structure");
      const reason = errorMessage(error);
      batch.onRepair?.(reason);
      output = await prompt(repairPrompt(issues, reason), "repair");
      return parseAssessments(output, issues);
    }
  } finally {
    conversation.dispose();
  }
}

export type WorkflowOptions = {
  stats: RunStats;
  passes: ResolvedPass[];
  inventory: Inventory;
  checkout: Checkout;
  issueEvidence: ReadonlyMap<number, IssueEvidence>;
  /** Shared by every pass and batch, so facts are computed once per run. */
  integration: IntegrationLookup;
  contextWindow?: (pass: ResolvedPass) => number | undefined;
  batchSize?: number;
  batchTimeoutMinutes?: number;
  progress?: Progress;
  saveProgress?: (progress: Progress) => Promise<void>;
  path: string;
  /** The report's version id at approval, or undefined if it must not exist. */
  expected?: string;
  signal: AbortSignal;
  open: OpenConversation;
  update: () => void;
  /** Name and version recorded in the report. */
  extension?: string;
};

export async function runWorkflow(options: WorkflowOptions): Promise<void> {
  const {
    stats,
    passes,
    inventory,
    checkout,
    issueEvidence,
    integration,
    contextWindow,
    path,
    expected,
    signal,
    open,
    update,
  } = options;
  const cache = githubCache(stats.github);
  const batchSize = options.batchSize ?? BATCH_SIZE;
  let progress = options.progress ?? initialProgress();
  // Each checkpoint update also saves the model usage of every attempt so far, for the report.
  const earlier = progress.usage ?? emptyUsage();
  const spent = () => sumUsage(earlier, stats.total);
  const persist = async (next: Progress) => {
    const saved = { ...next, usage: spent() };
    await options.saveProgress?.(saved);
    progress = saved;
  };
  const { issues: all } = inventory;
  if (!all.length && progress.passIndex !== passes.length) {
    await persist({ passIndex: passes.length, prior: [], sections: [] });
  }
  try {
    while (progress.passIndex < passes.length) {
      const index = progress.passIndex;
      const pass = passes[index];
      const prior = new Map(progress.prior);
      const next = new Map(progress.sections);
      signal.throwIfAborted();
      const step: PassStats = {
        pass,
        index: index + 1,
        started: performance.now(),
        usage: emptyUsage(),
        retries: [],
        repairs: [],
      };
      stats.passes.push(step);
      stats.status = `Pass ${index + 1}/${passes.length} · step ${pass.step}.${pass.repeat} ${pass.kind} · thinking: ${pass.thinkingLevel} · ${pass.model}`;
      try {
        const pending = all.filter(issue => !next.has(issue.number));
        const memo = progress.memo;
        const withMemo = memo ? pending.slice(0, memo.issues.length) : [];
        if (memo && withMemo.map(issue => issue.number).join() !== memo.issues.join()) {
          throw new Error("Saved fact-check memo does not match the pending issue batch");
        }
        const groups = groupIssues(
          pending.slice(withMemo.length),
          issueEvidence,
          prior,
          batchSize,
          contextWindow?.(pass),
        );
        if (withMemo.length) groups.unshift(withMemo);
        for (const [i, issues] of groups.entries()) {
          signal.throwIfAborted();
          const numbers = issues.map(issue => issue.number);
          const batch: Batch = {
            pass,
            inventory,
            checkout,
            issues,
            issueEvidence,
            prior,
            integration,
            githubCache: cache,
            signal,
            batchTimeoutMinutes: options.batchTimeoutMinutes,
            onActivity: description => {
              stats.detail = `Batch ${i + 1}/${groups.length} (#${numbers[0]}–#${numbers.at(-1)}) · ${description}`;
              update();
            },
            onUsage: usage => {
              addUsage(step.usage, usage);
              addUsage(stats.total, usage);
              update();
            },
            onRetry: retry => {
              step.retries.push({ ...retry, batch: i + 1 });
              stats.retry = { ...retry, until: performance.now() + retry.delayMs };
              update();
            },
            onRetryStart: () => {
              stats.retry = undefined;
              update();
            },
            onRepair: reason => {
              step.repairs.push({ batch: i + 1, issues: numbers, reason: diagnosticText(reason) });
              update();
            },
          };
          const saveMemo = (text: string) => persist({ ...progress, memo: { issues: numbers, text } });
          const completed = await runBatch(batch, open, progress.memo?.text, saveMemo);
          for (const [id, section] of completed) next.set(id, section);
          const sections = [...next];
          const passComplete = next.size === all.length;
          await persist(
            passComplete
              ? { passIndex: index + 1, prior: sections, sections: [] }
              : { ...progress, sections, memo: undefined },
          );
        }
      } finally {
        stats.retry = undefined;
        step.duration = performance.now() - step.started;
      }
    }
  } catch (error) {
    // Keep the failed attempt's usage with the checkpoint, if it can be saved.
    if (stats.total.messages) await persist(progress).catch(() => {});
    throw error;
  }
  stats.status = "Saving complete private report";
  stats.detail = undefined;
  update();
  signal.throwIfAborted();
  // The digest identifies the last report this checkpoint prepared. If that report is on disk,
  // publication finished before the checkpoint could be removed.
  if (progress.reportDigest && (await reportMatches(path, progress.reportDigest))) return;
  // Rendered with the installed code, so finished model work survives a change to the report layout.
  // The baseline is cached by the lookup, so it is what this attempt's passes saw.
  const baseline = all.length ? await integration.baseline(signal) : undefined;
  signal.throwIfAborted();
  const report = formatReport(inventory, checkout, new Map(progress.prior), {
    generatedAt: new Date().toISOString().replace(/\.\d+Z$/, "Z"),
    extension: options.extension,
    passes,
    usage: usageText(spent()),
    integration: baseline && baselineText(baseline),
  });
  // Saved before writing, so a later resume recognizes this report.
  const reportDigest = digest(report);
  if (reportDigest !== progress.reportDigest) await persist({ ...progress, reportDigest });
  const onCommit = () => {
    stats.committing = true;
    update();
  };
  await atomicWrite(path, report, { expected, signal, onCommit });
}

export async function reportMatches(path: string, reportDigest: string): Promise<boolean> {
  const version = await fileVersion(path);
  if (!version || version.size > MAX_REPORT_BYTES) return false;
  const text = await readFile(path, "utf8");
  return (await fileVersion(path))?.id === version.id && digest(text) === reportDigest;
}
