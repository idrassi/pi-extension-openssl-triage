// Copyright 2026 Mounir IDRASSI
// SPDX-License-Identifier: Apache-2.0

import { readFileSync } from "node:fs";
import { unlink } from "node:fs/promises";
import { join } from "node:path";
import { getSupportedThinkingLevels, type ModelThinkingLevel } from "@earendil-works/pi-ai";
import { getAgentDir, type ExtensionAPI, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { Key, matchesKey, stripTerminalSequences, truncateToWidth } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { openAgent } from "../../src/agent.ts";
import {
  checkpointPath,
  initialProgress,
  loadCheckpoint,
  lockCheckpoint,
  saveCheckpoint,
  type Checkpoint,
} from "../../src/checkpoint.ts";
import {
  BATCH_SIZE,
  DEFAULT_BATCH_SIZE,
  DEFAULT_DRAFT_MODEL,
  DEFAULT_MAX_ISSUES,
  DEFAULT_REVIEW_MODEL,
  MAX_PASSES_PER_STEP,
  MAX_RANGE,
  MAX_REVIEW_STEPS,
  defaultThinkingLevel,
  expandPipeline,
  formatBatchTimeout,
  loadPipeline,
  modelKey,
  parseBatchSize,
  parseBatchTimeout,
  parseIssue,
  parseMaxIssues,
  parseRange,
  parseWebReader,
  resolvePass,
  savePipeline,
  switchPassModel,
  type Pipeline,
  type ResolvedPass,
} from "../../src/config.ts";
import { diagnosticText, ModelRequestError, saveRunDiagnostics, type RunOutcome } from "../../src/diagnostics.ts";
import { listIssues, readIssueEvidence, type Inventory, type IssueEvidence } from "../../src/github.ts";
import {
  baselineText,
  integrationLookup,
  type IntegrationBaseline,
  type IntegrationLookup,
} from "../../src/integration.ts";
import { MAX_MODEL_RETRIES, type ModelRetry } from "../../src/retry.ts";
import { inspectCheckout, requirePinnedCommit } from "../../src/source.ts";
import { fileVersion, reportPath } from "../../src/storage.ts";
import {
  command,
  limitName,
  selectGithubTransport,
  type GithubTransport,
  type GithubWait,
} from "../../src/transport.ts";
import { errorMessage, plural } from "../../src/util.ts";
import { webFallback, webReaders, type WebFallback, type WebTool } from "../../src/web.ts";
import {
  formatCost,
  formatGithub,
  formatTime,
  githubUsed,
  newRun,
  reportMatches,
  runWorkflow,
  type PassStats,
  type RunStats,
} from "../../src/workflow.ts";

const KEY = "openssl-triage";
// Pi lets a tool run other tools, but not a command. This hidden tool is handed the session's
// callable tools, so a run can read GitHub through a web reader tool.
const TOOLS_BRIDGE = "openssl_triage_tool_access";
const SETUP_FIRST = "Set up a pipeline first with /openssl-triage config.";
const NO_CHECKPOINT = "No saved triage checkpoint for this checkout.";

function extensionVersion(): string {
  try {
    const { name, version } = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
    if (typeof name === "string" && typeof version === "string") return `${name} ${version}`;
  } catch {}
  return "pi-openssl-triage (version unknown)";
}
const EXTENSION = extensionVersion();

const showError = (error: unknown) => stripTerminalSequences(errorMessage(error));

function modelsFor(ctx: ExtensionCommandContext) {
  const all = ctx.scopedModels.length
    ? ctx.scopedModels
    : ctx.modelRegistry.getAvailable().map(model => ({ model, thinkingLevel: undefined }));
  return new Map(all.map(entry => [modelKey(entry.model), entry]));
}
type Models = ReturnType<typeof modelsFor>;

function modelKeys(models: Models): string[] {
  const keys = [...models.keys()].sort((a, b) => a.localeCompare(b));
  if (!keys.length) throw new Error("No available Pi models. Use /login or check your model configuration.");
  return keys;
}

// Also recognizes gateway model IDs of the form gateway/<upstreamProvider>/<id>.
function suggested(keys: string[], exact: string): string | undefined {
  return keys.find(k => k === exact) ?? keys.find(k => k.endsWith("/" + exact));
}

const defaultFirst = <T>(preferred: T, values: readonly T[]) => [
  preferred,
  ...values.filter(value => value !== preferred),
];
const defaultMark = (value: unknown, preferred: unknown) => (value === preferred ? " (default)" : "");

async function pickModel(
  ctx: ExtensionCommandContext,
  title: string,
  keys: string[],
  preferred: string | undefined,
  signal: AbortSignal,
) {
  const FILTER = "Filter model list…";
  let filter = "";
  while (true) {
    const matches = keys.filter(k => k.toLowerCase().includes(filter) && k !== preferred);
    const keep = preferred && keys.includes(preferred) ? `${preferred} (default)` : undefined;
    const heading = title + (filter ? ` · filter: ${filter}` : "");
    const choice = await ctx.ui.select(heading, [...(keep ? [keep] : []), FILTER, ...matches], { signal });
    if (choice === undefined) return undefined;
    if (choice === keep) return preferred;
    if (choice !== FILTER) return choice;
    const input = await ctx.ui.input("Filter by provider or model ID (blank clears)", undefined, { signal });
    if (input !== undefined) filter = stripTerminalSequences(input.trim().toLowerCase()).slice(0, 100);
  }
}

async function pickIssueLimit(
  ctx: ExtensionCommandContext,
  current: number,
  signal: AbortSignal,
): Promise<number | undefined> {
  const OTHER = "Other…";
  const limits = defaultFirst(current, [40, 80, 120, 160, 250, MAX_RANGE]);
  while (true) {
    const choice = await ctx.ui.select(
      "OpenSSL triage setup · most issues to assess in one run",
      [...limits.map(n => `${n}${defaultMark(n, current)}`), OTHER],
      { signal },
    );
    if (choice === undefined) return undefined;
    if (choice !== OTHER) return Number.parseInt(choice, 10);
    const input = await ctx.ui.input(`Most issues to assess in one run (1–${MAX_RANGE})`, undefined, { signal });
    if (input === undefined) continue;
    try {
      return parseMaxIssues(input);
    } catch (error) {
      ctx.ui.notify(showError(error), "warning");
    }
  }
}

async function configure(
  ctx: ExtensionCommandContext,
  models: Models,
  config: Pipeline | undefined,
  signal: AbortSignal,
) {
  const keys = modelKeys(models);
  const defaultCount = config?.reviews.length ?? 2;
  const counts = defaultFirst(
    defaultCount,
    Array.from({ length: MAX_REVIEW_STEPS + 1 }, (_, n) => n),
  );
  const count = await ctx.ui.select(
    "OpenSSL triage setup · review steps after the draft",
    counts.map(n => `${n}${defaultMark(n, defaultCount)}${n === 0 ? " — draft only" : ""}`),
    { signal },
  );
  if (count === undefined) return undefined;
  const defaultDraft = config?.draft ?? suggested(keys, DEFAULT_DRAFT_MODEL) ?? (ctx.model && modelKey(ctx.model));
  const draft = await pickModel(ctx, "Step 1 · initial triage model", keys, defaultDraft, signal);
  if (!draft) return undefined;
  const reviews: Pipeline["reviews"] = [];
  for (let i = 0; i < Number.parseInt(count, 10); i++) {
    const previous = config?.reviews[i];
    const defaultModel = previous?.model ?? (i === 0 ? draft : (suggested(keys, DEFAULT_REVIEW_MODEL) ?? draft));
    const model = await pickModel(ctx, `Step ${i + 2} · review/revise model`, keys, defaultModel, signal);
    if (!model) return undefined;
    const preferred = previous?.passes ?? 1;
    const passCounts = defaultFirst(
      preferred,
      Array.from({ length: MAX_PASSES_PER_STEP }, (_, p) => p + 1),
    );
    const passes = await ctx.ui.select(
      `Step ${i + 2} · fresh review passes`,
      passCounts.map(p => `${p}${defaultMark(p, preferred)}`),
      { signal },
    );
    if (passes === undefined) return undefined;
    // A new model starts on Auto.
    const thinkingLevel = previous?.model === model ? previous.thinkingLevel : undefined;
    reviews.push({ model, passes: Number.parseInt(passes, 10), thinkingLevel });
  }
  const maxIssues = await pickIssueLimit(ctx, config?.maxIssues ?? DEFAULT_MAX_ISSUES, signal);
  if (maxIssues === undefined) return undefined;
  const pipeline: Pipeline = {
    version: 1,
    draft,
    draftThinkingLevel: config?.draft === draft ? config.draftThinkingLevel : undefined,
    batchTimeoutMinutes: config?.batchTimeoutMinutes,
    skipTriaged: config?.skipTriaged,
    maxIssues,
    batchSize: config?.batchSize,
    webReader: config?.webReader,
    reviews,
  };
  return pipeline;
}

async function configureThinking(
  ctx: ExtensionCommandContext,
  models: Models,
  config: Pipeline,
  signal: AbortSignal,
): Promise<Pipeline | undefined> {
  const next: Pipeline = { ...config, reviews: config.reviews.map(step => ({ ...step })) };
  const save = "Save thinking levels";
  while (!signal.aborted) {
    const steps = expandPipeline(next).filter(pass => pass.repeat === 1);
    const labels = steps.map(
      pass => `Step ${pass.step} · ${pass.kind} · ${pass.thinkingLevel ?? "Auto"} · ${pass.model}`,
    );
    const choice = await ctx.ui.select("Per-step thinking · select a step to edit, or save", [...labels, save], {
      signal,
    });
    if (choice === undefined) return undefined;
    if (choice === save) return next;
    const pass = steps[labels.indexOf(choice)];
    const entry = models.get(pass.model);
    const auto = entry
      ? `Auto (${defaultThinkingLevel(entry.model, entry.thinkingLevel)})`
      : "Auto (model not currently available)";
    const choices: { label: string; level?: ModelThinkingLevel }[] = [
      { label: auto },
      ...(entry ? getSupportedThinkingLevels(entry.model).map(level => ({ label: level, level })) : []),
    ];
    const current = choices.find(item => item.level === pass.thinkingLevel);
    const options = current
      ? [{ ...current, label: `${current.label} — current` }, ...choices.filter(item => item !== current)]
      : choices;
    const unavailable = current ? "" : `\n${pass.thinkingLevel} is unavailable; select a supported level or Auto.`;
    const selected = await ctx.ui.select(
      `Step ${pass.step} · thinking level for ${pass.model}${unavailable}`,
      options.map(item => item.label),
      { signal },
    );
    const option = options.find(item => item.label === selected);
    if (!option) continue;
    if (pass.kind === "draft") next.draftThinkingLevel = option.level;
    else next.reviews[pass.step - 2].thinkingLevel = option.level;
  }
  return undefined;
}

// Lets the user keep or replace the model of each unfinished pass, and shrink batches.
async function selectResumeOptions(
  ctx: ExtensionCommandContext,
  checkpoint: Checkpoint,
  models: Models,
  signal: AbortSignal,
): Promise<Checkpoint | undefined> {
  const { progress, inventory } = checkpoint;
  if (!needsModelWork(checkpoint)) return checkpoint;
  const keys = modelKeys(models);
  const passes = [...checkpoint.passes];
  for (let i = progress.passIndex; i < passes.length; i++) {
    const pass = passes[i];
    const entry = models.get(pass.model);
    const available = entry && getSupportedThinkingLevels(entry.model).includes(pass.thinkingLevel);
    if (available && i !== progress.passIndex) continue;
    const keep = `Keep ${pass.model} · thinking: ${pass.thinkingLevel}`;
    const change = "Choose model and thinking level";
    const choice = await ctx.ui.select(
      `Resume pass ${i + 1}/${passes.length} · ${pass.kind}${available ? "" : " · saved model or thinking level unavailable"}`,
      [...(available ? [keep] : []), change],
      { signal },
    );
    if (choice === undefined) return undefined;
    if (choice === keep) continue;
    const model = await pickModel(ctx, `Resume pass ${i + 1} · model`, keys, pass.model, signal);
    if (!model) return undefined;
    const replacement = models.get(model)!;
    const supported = getSupportedThinkingLevels(replacement.model);
    const defaultLevel =
      model === pass.model && supported.includes(pass.thinkingLevel)
        ? pass.thinkingLevel
        : defaultThinkingLevel(replacement.model, replacement.thinkingLevel);
    const level =
      supported.length < 2
        ? defaultLevel
        : await ctx.ui.select(`Resume pass ${i + 1} · thinking level`, defaultFirst(defaultLevel, supported), {
            signal,
          });
    if (level === undefined) return undefined;
    const hasSavedWork = i === progress.passIndex && (progress.sections.length > 0 || progress.memo !== undefined);
    passes[i] = switchPassModel(pass, model, level as ModelThinkingLevel, hasSavedWork);
  }
  let batchSize = checkpoint.batchSize;
  if (inventory.issues.length > 1 && batchSize !== 1) {
    const single = "One issue per batch for remaining work";
    const title = progress.memo ? "Batch size · saved memo batch stays together" : "Batch size for remaining work";
    const choice = await ctx.ui.select(title, ["Keep current batching", single], { signal });
    if (choice === undefined) return undefined;
    if (choice === single) batchSize = 1;
  }
  return { ...checkpoint, passes, batchSize };
}

function resolvePasses(config: Pipeline, models: Models): ResolvedPass[] {
  const passes = expandPipeline(config);
  const missing = [...new Set(passes.map(pass => pass.model).filter(key => !models.has(key)))];
  if (missing.length) {
    throw new Error(
      `Unavailable or out-of-scope model(s): ${missing.join(", ")}. Check /login, model scope, or /openssl-triage config.`,
    );
  }
  return passes.map(pass => {
    const { model, thinkingLevel } = models.get(pass.model)!;
    return resolvePass(pass, model, thinkingLevel);
  });
}

async function askStart(ctx: ExtensionCommandContext, signal: AbortSignal): Promise<number | undefined> {
  while (true) {
    const input = await ctx.ui.input("Start at which openssl/openssl issue? (inclusive)", undefined, { signal });
    if (input === undefined) return undefined;
    try {
      return parseIssue(input);
    } catch (error) {
      ctx.ui.notify(showError(error), "warning");
    }
  }
}

const needsModelWork = ({ inventory, progress, passes }: Checkpoint) =>
  inventory.issues.length > 0 && progress.passIndex < passes.length;

// Live progress shows the reads web reader tools answer while a limit is spent, and each wait.
function openGithub(
  signal: AbortSignal,
  stats: RunStats,
  update: () => void,
  web?: WebFallback,
): Promise<GithubTransport> {
  if (web) stats.github.webNotes = web.notes;
  const onProgress = (message: string) => {
    stats.detail = message;
    update();
  };
  return selectGithubTransport(signal, onProgress, command, process.env, {
    onWait(wait) {
      if (wait) stats.github.waits++;
      stats.github.wait = wait;
      update();
    },
    web,
    onWeb(tool) {
      const reads = (stats.github.web ??= {});
      reads[tool] = (reads[tool] ?? 0) + 1;
      update();
    },
  });
}

function rateLimitLine(choice: Pipeline["webReader"], web: WebFallback | undefined, toolAccess: boolean): string {
  if (choice === false) {
    return "Rate limits: the run uses only gh or curl, and waits while one is spent (/openssl-triage web to choose a web reader).";
  }
  if (web) {
    const standby = web.standby.length ? ` (${web.standby.join(", then ")} if it turns out unusable)` : "";
    return `Rate limits: while one is spent, GitHub is read through ${web.tools.join(", then ")}${standby}, and the tool's provider may bill each read; otherwise the run waits.`;
  }
  let why = "no web reader tool in this Pi session";
  if (!toolAccess) {
    why = `Pi gave /openssl-triage no access to its tools; the session's tool settings may leave ${TOOLS_BRIDGE} inactive`;
  } else if (choice) {
    why = `the chosen web reader, ${choice}, is not in this Pi session`;
  }
  return `Rate limits: the run waits while one is spent (${why}).`;
}

function skipNote({ skipped }: Inventory): string {
  if (!skipped) return "";
  if (!skipped.length) return "; none already triaged";
  return `; ${plural(skipped.length, "already-triaged issue")} skipped`;
}

function waitLine({ resource, until, secondary, reader }: GithubWait): string {
  const reason = secondary
    ? "GitHub asked for a pause (secondary rate limit)"
    : `GitHub ${limitName(resource)} reached`;
  return `${reason} · ${reader ? "trying the web reader again" : "resuming"} in ${formatTime(until - performance.now())}`;
}

function retryLine({ retry, status, until }: ModelRetry & { until: number }): string {
  const cause = status ? `HTTP ${status}` : "a transient model error";
  const seconds = Math.max(0, Math.ceil((until - performance.now()) / 1_000));
  return `Retry ${retry}/${MAX_MODEL_RETRIES} after ${cause} · waiting ${seconds}s`;
}

const totalLine = (stats: RunStats, elapsed: number) =>
  `Total: ${formatTime(elapsed)} · ${formatCost(stats.total)} · ${stats.total.tokens.toLocaleString()} tokens`;

function passLine({ index, pass, duration, started, usage, retries, repairs, verifications }: PassStats): string {
  const parts = [
    `${index}. ${pass.kind}`,
    `thinking: ${pass.thinkingLevel}`,
    pass.model,
    formatTime(duration ?? performance.now() - started),
    formatCost(usage),
  ];
  if (retries.length) parts.push(plural(retries.length, "scheduled retry", "scheduled retries"));
  if (repairs.length) parts.push(plural(repairs.length, "structural repair"));
  if (verifications?.length) parts.push(plural(verifications.length, "verification correction"));
  return parts.join(" · ");
}

function failureOutcome(error: unknown, signal: AbortSignal, stats: RunStats): RunOutcome {
  const cancelled = signal.aborted && !stats.committing;
  if (cancelled) return { message: "Cancelled; no report published", ok: false, cancelled };
  const modelError = error instanceof ModelRequestError ? error : undefined;
  return {
    message: `Failed; no report published: ${diagnosticText(showError(error))}`,
    ok: false,
    cancelled,
    modelFailure: modelError?.diagnostic,
    providerExcerpt: modelError?.providerExcerpt,
  };
}

type Progress<T> = { value: T } | { failure: RunOutcome };

// Runs `run` under the live progress view, which cancels it on Esc or Ctrl+C until publication starts.
function withProgress<T>(
  ctx: ExtensionCommandContext,
  stats: RunStats,
  controller: AbortController,
  run: (update: () => void) => Promise<T>,
): Promise<Progress<T>> {
  return ctx.ui.custom<Progress<T>>((tui, theme, kb, done) => {
    let settled = false;
    const tick = setInterval(() => tui.requestRender(), 1_000);
    const finish = (result: Progress<T>) => {
      settled = true;
      clearInterval(tick);
      stats.duration = performance.now() - stats.started;
      done(result);
    };
    run(() => tui.requestRender()).then(
      value => finish({ value }),
      error => finish({ failure: failureOutcome(error, controller.signal, stats) }),
    );
    const footer = () => {
      if (stats.committing) return "Publishing report…";
      return controller.signal.aborted ? "Cancelling…" : "Esc or Ctrl+C to cancel";
    };
    return {
      render(width) {
        const now = performance.now();
        const running = stats.passes.at(-1);
        const lines = [theme.fg("accent", "OpenSSL private triage"), stats.status];
        if (stats.detail) lines.push(stats.detail);
        if (stats.retry) lines.push(retryLine(stats.retry));
        if (stats.github.wait) lines.push(waitLine(stats.github.wait));
        lines.push(totalLine(stats, now - stats.started));
        if (running) {
          lines.push(
            `This pass: ${formatTime(running.duration ?? now - running.started)} · ${formatCost(running.usage)}`,
          );
        }
        if (githubUsed(stats.github)) lines.push(`GitHub: ${formatGithub(stats.github)}`);
        lines.push(theme.fg("dim", footer()));
        return lines.map(line => truncateToWidth(line, width));
      },
      invalidate() {},
      handleInput(data) {
        if (stats.committing) return;
        if (kb.matches(data, "tui.select.cancel") || matchesKey(data, Key.ctrl("c"))) {
          controller.abort();
          tui.requestRender();
        }
      },
      dispose() {
        clearInterval(tick);
        if (!settled) controller.abort();
      },
    };
  });
}

/** One /openssl-triage invocation. `lock` holds the checkout's checkpoint lock until it returns. */
type Invocation = {
  ctx: ExtensionCommandContext;
  controller: AbortController;
  signal: AbortSignal;
  args: string[];
  lock: (file: string) => Promise<void>;
  release?: () => Promise<void>;
};

type RunPlan = {
  checkpoint: Checkpoint;
  file: string;
  report: string;
  models: Models;
  web?: WebFallback;
  integration: IntegrationLookup;
  github?: GithubTransport;
};

type Approval = {
  checkpoint: Checkpoint;
  report: string;
  resuming: boolean;
  rateLimits: string;
  baseline?: IntegrationBaseline;
  github?: GithubTransport;
};

export default function opensslTriage(pi: ExtensionAPI) {
  const dataDir = join(getAgentDir(), "openssl-triage");
  const configPath = join(dataDir, "pipeline.json");
  const diagnosticsPath = join(dataDir, "last-run.json");
  let active: AbortController | undefined;
  let last: { stats: RunStats; result: RunOutcome; saved: boolean } | undefined;
  let tools: readonly WebTool[] = [];
  let toolAccess = false;

  pi.registerTool({
    name: TOOLS_BRIDGE,
    label: "OpenSSL triage tool access",
    description: "Internal to /openssl-triage. Not for use.",
    parameters: Type.Object({}),
    exposure: "model-only",
    async execute() {
      return {
        content: [{ type: "text", text: "This tool is internal to /openssl-triage." }],
        details: undefined,
        isError: true,
      };
    },
    prepareLoadout(loadout) {
      tools = loadout.callable;
      toolAccess = true;
      return { hiddenDeclarations: [TOOLS_BRIDGE] };
    },
  });
  pi.on("session_shutdown", () => active?.abort());

  const fallback = (config: Pipeline | undefined) =>
    config?.webReader === false ? undefined : webFallback(tools, { reader: config?.webReader });

  async function savedPipeline(): Promise<Pipeline | undefined> {
    try {
      return await loadPipeline(configPath);
    } catch (error) {
      throw new Error(`${showError(error)}. Use /openssl-triage config to replace it.`);
    }
  }

  async function showResult(
    ctx: ExtensionCommandContext,
    stats: RunStats,
    result: RunOutcome,
    scope: { start: number; end?: number },
    { canResume = false, report }: { canResume?: boolean; report?: string } = {},
  ) {
    let saved = false;
    try {
      await saveRunDiagnostics(diagnosticsPath, { checkout: ctx.cwd, ...scope }, stats, result);
      saved = true;
    } catch (error) {
      ctx.ui.notify(`Could not save triage diagnostics: ${showError(error)}`, "warning");
    }
    last = { stats, result, saved };
    const total = `${formatTime(stats.duration ?? 0)} · ${formatCost(stats.total)}`;
    const widget = [`OpenSSL triage: ${result.ok ? "complete" : "incomplete"} · ${total}`];
    if (result.ok && report) widget.push(`Report: ${report}`);
    widget.push("Use /openssl-triage stats for diagnostics and per-pass costs.");
    if (canResume) widget.push("Checkpoint saved. Use /openssl-triage resume to continue.");
    ctx.ui.setWidget(KEY, widget);
    ctx.ui.notify(`${result.message} · ${total}`, result.ok ? "info" : "warning");
  }

  async function execute(ctx: ExtensionCommandContext, controller: AbortController, stats: RunStats, plan: RunPlan) {
    const { signal } = controller;
    const { checkpoint, file, report, models, web, integration } = plan;
    const { checkout, inventory, passes, expected, batchSize, batchTimeoutMinutes } = checkpoint;
    const issueEvidence = new Map(checkpoint.evidence.map(item => [item.number, item]));
    let github = plan.github;
    const progress = await withProgress(ctx, stats, controller, async update => {
      signal.throwIfAborted();
      await saveCheckpoint(file, checkpoint);
      if (needsModelWork(checkpoint)) {
        stats.status = "Preparing full issue evidence";
        await requirePinnedCommit(checkout, signal);
        github ??= await openGithub(signal, stats, update, web);
        const missing = inventory.issues.filter(issue => !issueEvidence.has(issue.number));
        for (const [index, issue] of missing.entries()) {
          signal.throwIfAborted();
          stats.detail = `Fetching body ${index + 1}/${missing.length} · #${issue.number}`;
          update();
          try {
            issueEvidence.set(issue.number, await readIssueEvidence(github, issue.number, signal));
          } catch (error) {
            signal.throwIfAborted();
            throw new Error(`Cannot load full body for #${issue.number}: ${showError(error)}`);
          }
          checkpoint.evidence = [...issueEvidence.values()];
          await saveCheckpoint(file, checkpoint);
        }
      }
      await runWorkflow({
        stats,
        passes,
        checkout,
        inventory,
        issueEvidence,
        integration,
        batchSize,
        batchTimeoutMinutes,
        path: report,
        expected,
        signal,
        update,
        extension: EXTENSION,
        progress: checkpoint.progress,
        async saveProgress(progress) {
          await saveCheckpoint(file, { ...checkpoint, progress });
          checkpoint.progress = progress;
        },
        contextWindow: pass => models.get(pass.model)?.model.contextWindow,
        open(batch) {
          const { model } = models.get(batch.pass.model)!;
          // Only model work opens a conversation, and model work opened GitHub above.
          return openAgent(batch, model, github!, (selected, context, options) =>
            ctx.modelRegistry.streamSimple(selected, context, options),
          );
        },
      });
    });
    const result: RunOutcome = "failure" in progress ? progress.failure : { message: `Saved ${report}`, ok: true };
    if (result.ok) {
      try {
        await unlink(file);
      } catch (error) {
        ctx.ui.notify(`Report is saved, but checkpoint cleanup failed: ${showError(error)}`, "warning");
      }
    }
    const canResume = !result.ok && (await fileVersion(file)) !== undefined;
    await showResult(ctx, stats, result, { start: inventory.start, end: inventory.end }, { canResume, report });
  }

  async function approve(ctx: ExtensionCommandContext, signal: AbortSignal, approval: Approval) {
    const { checkpoint, report, resuming, rateLimits, baseline, github } = approval;
    const { checkout, inventory, passes, progress } = checkpoint;
    const expected = (await fileVersion(report))?.id;
    const published = progress.reportDigest !== undefined && (await reportMatches(report, progress.reportDigest));
    const modelWork = needsModelWork(checkpoint);
    const summary = [
      `${plural(inventory.issues.length, "issue")} in #${inventory.start}–#${inventory.end}${skipNote(inventory)}`,
      `Source: ${checkout.head}`,
    ];
    const source = checkout.integrationFrom ? `fork ${checkout.integrationFrom}` : "openssl/openssl";
    if (modelWork && baseline) summary.push(`Integration evidence: ${source} · ${baselineText(baseline)}`);
    else if (checkout.integrationFrom) summary.push(`Integration evidence: ${source}`);
    if (resuming) {
      summary.push(`Completed passes: ${progress.passIndex}/${passes.length}`);
      if (progress.sections.length) summary.push(`Saved sections in current pass: ${progress.sections.length}`);
      if (progress.memo) summary.push(`Saved fact-check memo for #${progress.memo.issues.join(", #")} will be reused.`);
    }
    if (github) {
      const quota = github.label === "anonymous curl" ? " (60 reads an hour and 10 searches a minute)" : "";
      summary.push(`GitHub access: ${github.label}${quota}`);
    }
    if (modelWork) {
      summary.push(
        rateLimits,
        `Batch size: up to ${checkpoint.batchSize ?? DEFAULT_BATCH_SIZE} issues · Batch timeout: ${formatBatchTimeout(checkpoint.batchTimeoutMinutes)}`,
        ...passes
          .slice(progress.passIndex)
          .map(p => `${p.step}.${p.repeat} ${p.kind}: ${p.model} · thinking: ${p.thinkingLevel}`),
        "Evidence and review text are sent to the selected providers. Uses your model quota; no GitHub changes.",
        "Issue bodies and intermediate assessments are saved to a private local checkpoint until publication or discard.",
      );
    } else {
      summary.push("No model requests are needed.");
    }
    if (resuming && expected !== checkpoint.expected && !published) {
      summary.push("The report changed since the checkpoint was created. Approval will use the version now on disk.");
    }
    if (published) summary.push(`Already published: ${report}`);
    else summary.push(`${expected ? "Will replace" : "Will create"} ${report}`);
    const title = resuming ? "Resume OpenSSL private triage?" : "Run OpenSSL private triage?";
    if (!(await ctx.ui.confirm(title, summary.join("\n"), { signal }))) return undefined;
    return { ...checkpoint, expected };
  }

  async function showStats({ ctx, signal, args }: Invocation) {
    if (args.length) throw new Error("Usage: /openssl-triage stats");
    if (!last) {
      const saved = await fileVersion(diagnosticsPath);
      ctx.ui.notify(
        `No triage run in this Pi session.${saved ? ` Last run diagnostics: ${diagnosticsPath}` : ""}`,
        "info",
      );
      return;
    }
    const { stats, result, saved } = last;
    const lines = [result.message];
    if (!result.ok && stats.detail) lines.push(`Activity: ${stats.detail}`);
    const failure = result.modelFailure;
    if (failure) {
      const parts = [
        `Model request ${failure.request} in batch`,
        failure.lastHttpStatus && `Last HTTP ${failure.lastHttpStatus}`,
        failure.lastRequestId && `Last request ID ${failure.lastRequestId}`,
        failure.responseId && `Response ID ${failure.responseId}`,
      ];
      lines.push(parts.filter(Boolean).join(" · "));
    }
    lines.push(totalLine(stats, stats.duration ?? 0));
    if (githubUsed(stats.github)) lines.push(`GitHub: ${formatGithub(stats.github)}`);
    lines.push(...(stats.github.webNotes ?? []));
    const retries = stats.passes.flatMap(step => step.retries.map(retry => ({ ...retry, pass: step.index })));
    const retry = retries.at(-1);
    if (retry) {
      const cause = retry.status ? `HTTP ${retry.status}` : "transient model error";
      lines.push(
        `Model retries scheduled: ${retries.length}`,
        `Latest: pass ${retry.pass}, batch ${retry.batch}, request ${retry.request} · ${cause} · ${retry.delayMs / 1_000}s wait`,
      );
    }
    // Why responses needed the tool-free structural repair request.
    const repairs = stats.passes.flatMap(step => step.repairs.map(repair => ({ ...repair, pass: step.index })));
    const repair = repairs.at(-1);
    if (repair) {
      const where = `pass ${repair.pass}, batch ${repair.batch} (#${repair.issues.join(", #")})`;
      lines.push(`Structural repairs: ${repairs.length} · latest: ${where}: ${repair.reason}`);
    }
    const verifications = stats.passes.flatMap(step =>
      (step.verifications ?? []).map(item => ({ ...item, pass: step.index })),
    );
    const verification = verifications.at(-1);
    if (verification) {
      const where = `pass ${verification.pass}, batch ${verification.batch} (#${verification.issues.join(", #")})`;
      const unresolved = verification.remaining?.length ? ` (${verification.remaining.length} unresolved)` : "";
      lines.push(
        `Verification corrections: ${verifications.length}${unresolved} · latest: ${where}: ${verification.findings[0]}`,
      );
    }
    if (saved) lines.push(`Diagnostics: ${diagnosticsPath}`);
    const inspect = "Show provider error excerpt (may contain echoed details)";
    const actions = [...(result.providerExcerpt ? [inspect] : []), ...stats.passes.map(passLine), "Dismiss"];
    if ((await ctx.ui.select(lines.join("\n"), actions, { signal })) === inspect && result.providerExcerpt) {
      await ctx.ui.select(
        `Provider error excerpt (not saved by this extension):\n${result.providerExcerpt}`,
        ["Dismiss"],
        {
          signal,
        },
      );
    }
  }

  async function discardCheckpoint({ ctx, signal, args, lock }: Invocation) {
    if (args.length) throw new Error("Usage: /openssl-triage discard");
    const checkout = await inspectCheckout(ctx.cwd, signal);
    const file = checkpointPath(dataDir, checkout.root);
    await lock(file);
    if ((await fileVersion(file)) === undefined) {
      ctx.ui.notify(NO_CHECKPOINT, "info");
      return;
    }
    const detail = "This deletes saved assessments and evidence, but does not change published reports.";
    if (!(await ctx.ui.confirm("Discard saved triage?", detail, { signal }))) return;
    signal.throwIfAborted();
    await unlink(file);
    ctx.ui.notify("Triage checkpoint discarded.", "info");
  }

  async function resumeRun({ ctx, controller, signal, args, lock }: Invocation) {
    if (args.length > 1) throw new Error("Usage: /openssl-triage resume [minutes|off]");
    const timeout = args.length ? { batchTimeoutMinutes: parseBatchTimeout(args[0]) } : {};
    const checkout = await inspectCheckout(ctx.cwd, signal);
    const file = checkpointPath(dataDir, checkout.root);
    await lock(file);
    const checkpoint = await loadCheckpoint(file, checkout.root);
    if (!checkpoint) {
      ctx.ui.notify(NO_CHECKPOINT, "info");
      return;
    }
    const models = modelsFor(ctx);
    const selected = await selectResumeOptions(ctx, { ...checkpoint, ...timeout }, models, signal);
    if (!selected) return;
    const report = await reportPath(checkpoint.checkout.root, checkpoint.inventory, signal);
    // A saved run keeps its inventory and passes, but reads GitHub as the pipeline now says.
    const config = await loadPipeline(configPath).catch(() => undefined);
    const web = fallback(config);
    // Integration facts come from the checkout's branches as they are now.
    const integration = integrationLookup(selected.checkout, command, { upstream: true });
    let baseline: IntegrationBaseline | undefined;
    if (needsModelWork(selected)) {
      ctx.ui.notify("Comparing this checkout's OpenSSL branches with openssl/openssl…", "info");
      baseline = await integration.baseline(signal);
    }
    const rateLimits = rateLimitLine(config?.webReader, web, toolAccess);
    const approved = await approve(ctx, signal, { checkpoint: selected, report, resuming: true, rateLimits, baseline });
    if (approved) {
      await execute(ctx, controller, newRun(), { checkpoint: approved, file, report, models, web, integration });
    }
  }

  async function editConfig({ ctx, signal, args }: Invocation) {
    if (args.length) throw new Error("Usage: /openssl-triage config");
    let config: Pipeline | undefined;
    try {
      config = await loadPipeline(configPath);
    } catch (error) {
      if (!(await ctx.ui.confirm("Replace saved pipeline?", showError(error), { signal }))) return;
    }
    const updated = await configure(ctx, modelsFor(ctx), config, signal);
    if (!updated) return;
    signal.throwIfAborted();
    await savePipeline(configPath, updated);
    ctx.ui.notify(`Saved triage pipeline: ${configPath}`, "info");
  }

  async function editThinking({ ctx, signal, args }: Invocation) {
    if (args.length) throw new Error("Usage: /openssl-triage thinking");
    const config = await savedPipeline();
    if (!config) {
      ctx.ui.notify(SETUP_FIRST, "info");
      return;
    }
    const updated = await configureThinking(ctx, modelsFor(ctx), config, signal);
    if (!updated) return;
    signal.throwIfAborted();
    await savePipeline(configPath, updated);
    ctx.ui.notify("Saved per-step thinking levels.", "info");
  }

  async function editBatchSize({ ctx, signal, args }: Invocation) {
    if (args.length > 1) throw new Error(`Usage: /openssl-triage batch [1-${BATCH_SIZE}]`);
    const config = await savedPipeline();
    if (!config) {
      ctx.ui.notify(`${SETUP_FIRST} The default batch size is ${DEFAULT_BATCH_SIZE} issues.`, "info");
      return;
    }
    const current = config.batchSize ?? DEFAULT_BATCH_SIZE;
    const input =
      args[0] ??
      (await ctx.ui.input(
        `Issues per batch (1–${BATCH_SIZE}; current: ${current}; default: ${DEFAULT_BATCH_SIZE})`,
        undefined,
        { signal },
      ));
    if (!input?.trim()) return;
    const batchSize = parseBatchSize(input);
    signal.throwIfAborted();
    await savePipeline(configPath, { ...config, batchSize });
    ctx.ui.notify(
      `Batch size for new runs: ${plural(batchSize, "issue")}. Smaller batches reduce context bloat and improve per-issue depth.`,
      "info",
    );
  }

  async function editTimeout({ ctx, signal, args }: Invocation) {
    if (args.length > 1) throw new Error("Usage: /openssl-triage timeout [minutes|off]");
    const config = await savedPipeline();
    if (!config) {
      ctx.ui.notify(`${SETUP_FIRST} The default batch timeout is no limit.`, "info");
      return;
    }
    const current = formatBatchTimeout(config.batchTimeoutMinutes);
    const input =
      args[0] ??
      (await ctx.ui.input(`Batch timeout in minutes (current: ${current}; 0 or off for no limit)`, undefined, {
        signal,
      }));
    if (!input?.trim()) return;
    const batchTimeoutMinutes = parseBatchTimeout(input);
    signal.throwIfAborted();
    await savePipeline(configPath, { ...config, batchTimeoutMinutes });
    ctx.ui.notify(
      `Batch timeout for new runs: ${formatBatchTimeout(batchTimeoutMinutes)}. Use /openssl-triage resume [minutes|off] to override a saved run.`,
      "info",
    );
  }

  async function editTriaged({ ctx, signal, args }: Invocation) {
    const usage = "Usage: /openssl-triage triaged [skip|include]";
    if (args.length > 1) throw new Error(usage);
    const config = await savedPipeline();
    if (!config) {
      ctx.ui.notify(`${SETUP_FIRST} By default, runs include issues that already have a triaged: label.`, "info");
      return;
    }
    let choice = args[0]?.toLowerCase();
    if (choice === undefined) {
      const include = "Include them (default)";
      const skip = "Skip them";
      const options = config.skipTriaged ? [`${skip} — current`, include] : [`${include} — current`, skip];
      const selected = await ctx.ui.select("Issues that already have a triaged: label, in new runs", options, {
        signal,
      });
      if (selected === undefined) return;
      choice = selected.startsWith(skip) ? "skip" : "include";
    }
    if (choice !== "skip" && choice !== "include") throw new Error(usage);
    signal.throwIfAborted();
    await savePipeline(configPath, { ...config, skipTriaged: choice === "skip" });
    ctx.ui.notify(
      `New runs ${choice} issues that already have a triaged: label. A saved run keeps its inventory.`,
      "info",
    );
  }

  async function editWebReader({ ctx, signal, args }: Invocation) {
    const usage = "Usage: /openssl-triage web [auto|off|<tool>]";
    if (args.length > 1) throw new Error(usage);
    const config = await savedPipeline();
    if (!config) {
      const note =
        "By default, a run reads GitHub through NanoGPT's scraper, else an MCP reader, while a rate limit is spent.";
      ctx.ui.notify(`${SETUP_FIRST} ${note}`, "info");
      return;
    }
    const readers = webReaders(tools);
    let choice: Pipeline["webReader"];
    if (args.length) {
      choice = parseWebReader(/^(?:auto|off)$/i.test(args[0]) ? args[0].toLowerCase() : args[0]);
      if (typeof choice === "string" && !readers.includes(choice)) {
        const here = readers.join(", ") || "none";
        throw new Error(`${choice} is not a web reader tool in this Pi session. ${usage}; tools here: ${here}.`);
      }
    } else {
      const current = config.webReader;
      const options: { label: string; choice: Pipeline["webReader"] }[] = [
        { label: "Automatic: NanoGPT's scraper if Pi has it, else MCP readers (default)", choice: undefined },
        ...readers.map(name => ({ label: `Only ${name}`, choice: name })),
      ];
      if (typeof current === "string" && !readers.includes(current)) {
        options.push({ label: `Only ${current} (not in this Pi session)`, choice: current });
      }
      options.push({ label: "None: only gh or curl, waiting for the limit", choice: false });
      const labels = options.map(option => (option.choice === current ? `${option.label} — current` : option.label));
      const inactive = toolAccess ? "" : ` · ${TOOLS_BRIDGE} is inactive, so this session's tools are unknown`;
      const selected = await ctx.ui.select(`Web reader while a GitHub rate limit is spent${inactive}`, labels, {
        signal,
      });
      if (selected === undefined) return;
      choice = options[labels.indexOf(selected)].choice;
    }
    signal.throwIfAborted();
    await savePipeline(configPath, { ...config, webReader: choice });
    if (choice === false) {
      ctx.ui.notify("Runs use only gh or curl, and wait for spent GitHub rate limits.", "info");
      return;
    }
    const web = webFallback(tools, { reader: choice });
    const how = choice ? `Runs read GitHub only through ${choice}` : "Runs choose a web reader automatically";
    const standby = web?.standby.length ? `, with ${web.standby.join(", then ")} on standby` : "";
    const here = web ? `${web.tools.join(", then ")}${standby}` : "none, so runs wait";
    ctx.ui.notify(`${how} while a rate limit is spent. In this Pi session: ${here}.`, "info");
  }

  async function startRun(run: Invocation, input: string) {
    const { ctx, controller, signal } = run;
    const range = parseRange(input);
    let config = await savedPipeline();
    const models = modelsFor(ctx);
    if (!config) {
      config = await configure(ctx, models, undefined, signal);
      if (!config) return;
      signal.throwIfAborted();
      await savePipeline(configPath, config);
      ctx.ui.notify(`Saved triage pipeline: ${configPath}`, "info");
    }
    const passes = resolvePasses(config, models);
    const start = range.start ?? (await askStart(ctx, signal));
    if (start === undefined) return;
    const { skipTriaged, maxIssues, batchSize, batchTimeoutMinutes, webReader } = config;
    const web = fallback(config);
    const stats = newRun();
    const bodies = new Map<number, IssueEvidence>();
    // One live progress view covers the inventory, and another the model work after the confirmation.
    const prepared = await withProgress(ctx, stats, controller, async update => {
      const checkout = await inspectCheckout(ctx.cwd, signal);
      const file = checkpointPath(dataDir, checkout.root);
      await run.lock(file);
      if ((await fileVersion(file)) !== undefined) return undefined;
      // Says before any model request which of the checkout's OpenSSL branches lag openssl/openssl.
      stats.detail = "Comparing the checkout's OpenSSL branches with openssl/openssl";
      update();
      const integration = integrationLookup(checkout, command, { upstream: true });
      const baseline = await integration.baseline(signal);
      const github = await openGithub(signal, stats, update, web);
      const onProgress = (message: string) => {
        stats.detail = message;
        update();
      };
      const inventory = await listIssues(
        github,
        { start, end: range.end },
        { signal, onProgress, bodies, skipTriaged, maxIssues },
      );
      return { checkout, file, integration, baseline, github, inventory };
    });
    if ("failure" in prepared) {
      await showResult(ctx, stats, prepared.failure, { start, end: range.end });
      return;
    }
    if (!prepared.value) {
      ctx.ui.notify(
        "A triage checkpoint already exists. Run /openssl-triage resume to continue, or /openssl-triage discard before starting over.",
        "info",
      );
      return;
    }
    const { checkout, file, integration, baseline, github, inventory } = prepared.value;
    const checkpoint: Checkpoint = {
      version: 1,
      checkout,
      inventory,
      passes,
      evidence: [...bodies.values()],
      batchSize,
      batchTimeoutMinutes,
      progress: initialProgress(),
    };
    const report = await reportPath(checkout.root, inventory, signal);
    const rateLimits = rateLimitLine(webReader, web, toolAccess);
    const approved = await approve(ctx, signal, { checkpoint, report, resuming: false, rateLimits, baseline, github });
    if (!approved) return;
    // The run's time includes the inventory but not the confirmation.
    stats.started = performance.now() - (stats.duration ?? 0);
    stats.duration = undefined;
    stats.detail = undefined;
    await execute(ctx, controller, stats, { checkpoint: approved, file, report, models, web, integration, github });
  }

  const subcommands = new Map<string, (run: Invocation) => Promise<void>>([
    ["resume", resumeRun],
    ["discard", discardCheckpoint],
    ["config", editConfig],
    ["batch", editBatchSize],
    ["timeout", editTimeout],
    ["thinking", editThinking],
    ["triaged", editTriaged],
    ["web", editWebReader],
    ["stats", showStats],
  ]);

  pi.registerCommand("openssl-triage", {
    description:
      "Privately triage OpenSSL issues: [start [end]], resume, discard, config, batch, timeout, thinking, triaged, web, or stats",
    getArgumentCompletions(prefix) {
      const web = prefix.startsWith("web ") ? ["auto", "off", ...webReaders(tools)].map(choice => `web ${choice}`) : [];
      return [...subcommands.keys(), ...web]
        .filter(value => value.startsWith(prefix))
        .map(value => ({ value, label: value }));
    },
    async handler(input, ctx) {
      if (ctx.mode !== "tui") {
        ctx.ui.notify("/openssl-triage requires interactive Pi.", "error");
        return;
      }
      if (active || !ctx.isIdle()) {
        ctx.ui.notify("Wait until the current run is idle.", "warning");
        return;
      }
      const [name = "", ...args] = input.trim().split(/\s+/).filter(Boolean);
      const subcommand = subcommands.get(name);
      const controller = new AbortController();
      active = controller;
      const run: Invocation = {
        ctx,
        controller,
        signal: controller.signal,
        args,
        async lock(file) {
          run.release = await lockCheckpoint(file);
        },
      };
      try {
        await (subcommand ? subcommand(run) : startRun(run, input));
      } catch (error) {
        if (!controller.signal.aborted) ctx.ui.notify(showError(error), "error");
      } finally {
        try {
          await run.release?.();
        } catch (error) {
          if (!controller.signal.aborted) {
            ctx.ui.notify(`Could not release triage lock: ${showError(error)}`, "warning");
          }
        } finally {
          active = undefined;
        }
      }
    },
  });
}
