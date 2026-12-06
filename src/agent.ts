// Copyright 2026 Mounir IDRASSI
// SPDX-License-Identifier: Apache-2.0

import { setTimeout as sleep } from "node:timers/promises";
import { Agent, type AgentTool, type StreamFn } from "@earendil-works/pi-agent-core";
import { isContextOverflow, type Api, type Model } from "@earendil-works/pi-ai";
import { Type, type Static, type TSchema } from "typebox";
import { batchDeadline, formatBatchTimeout, MAX_ISSUE_NUMBER } from "./config.ts";
import {
  describeProviderFailure,
  diagnosticId,
  ModelRequestError,
  providerDetail,
  responseDiagnostic,
  type ModelFailure,
} from "./diagnostics.ts";
import {
  githubRead,
  githubSearch,
  MAX_SEARCH_PAGE,
  MAX_SEARCH_TERMS,
  PAGE_SIZE,
  PR_FILES_PAGE_SIZE,
  TIMELINE_PAGE_SIZE,
  type ReadContext,
} from "./github.ts";
import { TRIAGE_POLICY } from "./prompts.ts";
import {
  MAX_MODEL_RETRIES,
  MAX_RETRY_DELAY_MS,
  modelRetryDelay,
  NO_RETRY_HINTS,
  readRetryHints,
  transientFailure,
  type RetryHints,
} from "./retry.ts";
import {
  DEFAULT_LOG_LIMIT,
  MAX_LIST_ENTRIES,
  MAX_LOG_LIMIT,
  MAX_MATCHES,
  MAX_MATCHES_PER_FILE,
  MAX_PATH,
  MAX_READ_LINES,
  MAX_REF,
  MAX_SEARCH_TEXT,
  sourceCommit,
  sourceList,
  sourceLog,
  sourceRead,
  sourceSearch,
} from "./source.ts";
import type { GithubTransport } from "./transport.ts";
import { errorMessage, plural } from "./util.ts";
import type { Batch, Conversation, PromptPhase } from "./workflow.ts";

// Model requests allowed per prompt. Research drafts or fact-checks from scratch; a rewrite revises
// from evidence already in the conversation; a repair only restructures the answer. Each prompt's
// last request cannot call tools, so a diligent model is made to answer instead of failing.
const REQUEST_BUDGET: Record<PromptPhase, { base: number; perIssue: number }> = {
  research: { base: 32, perIssue: 12 },
  rewrite: { base: 8, perIssue: 4 },
  repair: { base: 1, perIssue: 0 },
};
export const requestBudget = (phase: PromptPhase, issues: number): number =>
  REQUEST_BUDGET[phase].base + REQUEST_BUDGET[phase].perIssue * issues;
// Tool calls per batch, across all of its prompts, for models that make several calls per turn.
export const toolBudget = (issues: number): number => 75 + 20 * issues;
const MAX_TOOL_CHARS = 9_000;

const IssueNumber = Type.Integer({ minimum: 1, maximum: MAX_ISSUE_NUMBER });
const Text = (maxLength: number) => Type.String({ minLength: 1, maxLength });
const Page = (maximum: number) => Type.Optional(Type.Integer({ minimum: 1, maximum }));
const Kinds = <K extends string>(...kinds: K[]) => Type.Union(kinds.map(kind => Type.Literal(kind)));

const GithubReadParams = Type.Object({
  kind: Kinds("issue", "pr", "comments", "pr-review-comments", "pr-files", "timeline", "pr-timeline"),
  number: IssueNumber,
  page: Page(MAX_ISSUE_NUMBER),
  comment_index: Type.Optional(
    Type.Integer({
      minimum: 1,
      maximum: PAGE_SIZE,
      description: "Read one comment in full by its 1-based index on the requested comments or pr-review-comments page",
    }),
  ),
});
const GithubSearchParams = Type.Object({
  kind: Kinds("issue", "pr"),
  terms: Text(MAX_SEARCH_TERMS),
  page: Page(MAX_SEARCH_PAGE),
  before: Type.Optional(Text(20)),
  after: Type.Optional(Text(20)),
  state: Type.Optional(Kinds("open", "closed")),
});
const RefParam = Type.Optional(
  Type.String({
    minLength: 1,
    maxLength: MAX_REF,
    description:
      'Optional baseline ref: "HEAD" (default), a fetched public OpenSSL branch (e.g. master, openssl-3.5), a release tag (e.g. openssl-3.0.15), or a public commit SHA',
  }),
);
const SourceSearchParams = Type.Object({
  text: Text(MAX_SEARCH_TEXT),
  path: Type.Optional(Text(MAX_PATH)),
  ref: RefParam,
  ignore_case: Type.Optional(Type.Boolean({ description: "Case-insensitive literal search" })),
});
const SourceReadParams = Type.Object({
  path: Text(MAX_PATH),
  line: Type.Optional(Type.Integer({ minimum: 1 })),
  count: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_READ_LINES })),
  ref: RefParam,
});
const SourceListParams = Type.Object({
  path: Type.Optional(Text(MAX_PATH)),
  ref: RefParam,
  filter: Type.Optional(
    Type.String({
      minLength: 1,
      maxLength: MAX_SEARCH_TEXT,
      description: "Optional case-insensitive substring filter on entry names",
    }),
  ),
});
const SourceCommitParams = Type.Object({
  commit: Type.String({
    minLength: 7,
    maxLength: 64,
    description: "Hex commit SHA reachable from pinned HEAD or fetched public OpenSSL branches/release tags",
  }),
  path: Type.Optional(Text(MAX_PATH)),
  stat_only: Type.Optional(
    Type.Boolean({ description: "Return only commit metadata and diffstat without patch text" }),
  ),
});
const SourceLogParams = Type.Object({
  path: Type.Optional(Text(MAX_PATH)),
  ref: RefParam,
  since: Type.Optional(
    Type.String({
      minLength: 1,
      maxLength: MAX_REF,
      description: "Optional earlier baseline ref (e.g. openssl-3.0.13) to list commits in since..ref",
    }),
  ),
  grep: Type.Optional(
    Type.String({
      minLength: 1,
      maxLength: MAX_SEARCH_TEXT,
      description: "Optional case-insensitive fixed-string filter on commit messages",
    }),
  ),
  symbol: Type.Optional(
    Type.String({
      minLength: 1,
      maxLength: MAX_SEARCH_TEXT,
      description: "Optional fixed-string diff pickaxe (-S) filter; requires path or since",
    }),
  ),
  limit: Type.Optional(
    Type.Integer({
      minimum: 1,
      maximum: MAX_LOG_LIMIT,
      description: `Maximum commits to return (default ${DEFAULT_LOG_LIMIT}, max ${MAX_LOG_LIMIT})`,
    }),
  ),
});
const PriorParams = Type.Object({ number: IssueNumber });

export function evidenceTools(
  batch: Batch,
  batchSignal: AbortSignal,
  transport: GithubTransport,
  notice: () => string,
): AgentTool<TSchema>[] {
  let used = 0;
  const limit = toolBudget(batch.issues.length);
  // Budget notices ride on tool results, which the model reads before its next turn.
  const read = async (fn: (signal: AbortSignal) => string | Promise<string>, signal?: AbortSignal, clip = false) => {
    const combined = signal ? AbortSignal.any([batchSignal, signal]) : batchSignal;
    combined.throwIfAborted();
    if (++used > limit) {
      throw new Error(
        `Tool limit reached for this batch (${limit} calls). State missing evidence and finish.${notice()}`,
      );
    }
    let value: string;
    try {
      value = await fn(combined);
    } catch (error) {
      combined.throwIfAborted();
      throw new Error(`${errorMessage(error)}${notice()}`);
    }
    const text =
      clip && value.length > MAX_TOOL_CHARS ? value.slice(0, MAX_TOOL_CHARS) + "\n[Tool result clipped]" : value;
    return { content: [{ type: "text" as const, text: text + notice() }], details: undefined };
  };
  const context = (signal: AbortSignal): ReadContext => ({
    github: transport,
    integration: batch.integration,
    cache: batch.githubCache,
    signal,
  });
  const tool = <P extends TSchema>(
    definition: Omit<AgentTool<P>, "execute">,
    execute: (params: Static<P>, signal: AbortSignal) => string | Promise<string>,
    clip = false,
  ): AgentTool<TSchema> =>
    ({
      ...definition,
      execute: (_id, params, signal) => read(s => execute(params as Static<P>, s), signal, clip),
    }) as AgentTool<TSchema>;

  const tools = [
    tool(
      {
        name: "github_read",
        label: "Read GitHub evidence",
        description: `Read public openssl/openssl issue or PR text, comments or PR inline code-review comments (${PAGE_SIZE} per page), PR changed paths (${PR_FILES_PAGE_SIZE} per page, with line counts), or timeline events for an issue or PR (kind="timeline" or "pr-timeline", from ${TIMELINE_PAGE_SIZE} raw events per page). A PR read includes draft/labels/milestone/comment counts and an integration object computed from this checkout's public branches and release tags: whether, where, and in which releases the PR's changes landed. Use it instead of GitHub's merge fields. timeline lists same-repo commits referencing the item (with local PR/branch/release facts) and same-repo cross-referenced issues/PRs (with brief integration facts for PRs); follow next_page when present. For a comment with body_preview, use the same number, page, and comment_index to get the full text. No unmerged patches or external links are fetched.`,
        parameters: GithubReadParams,
      },
      (p, signal) => {
        const known =
          p.kind === "issue" && p.comment_index === undefined ? batch.issueEvidence.get(p.number) : undefined;
        if (known) return JSON.stringify(known);
        return githubRead(context(signal), p.kind, p.number, { page: p.page, commentIndex: p.comment_index });
      },
    ),
    tool(
      {
        name: "github_search",
        label: "Search GitHub",
        description: `Search public openssl/openssl issues or PRs for ordinary triage. Skip this tool for private security referrals. Send only known-public terms and relationships. All states are included by default (${PAGE_SIZE} hits per page); optional state filters open or closed. Hits include labels and comment counts; PR hits include draft and the integration object. Words match literally, so try short alternative queries. Optional before/after restrict creation time (exclusive UTC timestamp or date).`,
        parameters: GithubSearchParams,
      },
      (p, signal) =>
        githubSearch(context(signal), p.kind, p.terms, {
          page: p.page,
          before: p.before,
          after: p.after,
          state: p.state,
        }),
    ),
    tool(
      {
        name: "source_search",
        label: "Search committed source",
        description: `Find a fixed string in any file committed at pinned HEAD or a fetched public OpenSSL branch, release tag, or commit: code, tests, docs, demos, fuzz targets, build and CI files. Optionally narrow to a file or directory (e.g. ssl/record), set ref (e.g. openssl-3.5 or openssl-3.0.15), or set ignore_case. Returns up to ${MAX_MATCHES} path:line matches, at most ${MAX_MATCHES_PER_FILE} per file. Explicit refs include copyable revision-qualified citations.`,
        parameters: SourceSearchParams,
      },
      (p, signal) =>
        sourceSearch(batch.checkout, p.text, p.path, signal, undefined, { ref: p.ref, ignoreCase: p.ignore_case }),
      true,
    ),
    tool(
      {
        name: "source_read",
        label: "Read committed source",
        description:
          "Read a line range from any file committed at pinned HEAD or a fetched public OpenSSL branch, release tag, or commit. Copy the full commit:path:line citation when citing an explicit revision.",
        parameters: SourceReadParams,
      },
      (p, signal) => sourceRead(batch.checkout, p.path, p.line ?? 1, p.count ?? 100, signal, undefined, { ref: p.ref }),
      true,
    ),
    tool(
      {
        name: "source_list",
        label: "List committed directory",
        description: `List committed entries in a repository directory (omit path for root) at pinned HEAD or a fetched public OpenSSL branch, release tag, or commit. Optional filter matches entry names case-insensitively. Returns up to ${MAX_LIST_ENTRIES} entries.`,
        parameters: SourceListParams,
      },
      (p, signal) => sourceList(batch.checkout, { path: p.path, ref: p.ref, filter: p.filter }, signal),
      true,
    ),
    tool(
      {
        name: "source_commit",
        label: "Inspect committed patch",
        description:
          "Read commit metadata, diffstat, and bounded unified diff for a commit on pinned HEAD or fetched public OpenSSL branches/release tags. Use this to verify what an integrated PR or backport actually changed. Pass path to zoom in on one file or directory, or stat_only for metadata and file summary only.",
        parameters: SourceCommitParams,
      },
      (p, signal) => sourceCommit(batch.checkout, p.commit, { path: p.path, statOnly: p.stat_only }, signal),
      true,
    ),
    tool(
      {
        name: "source_log",
        label: "Read commit history",
        description: `List committed OpenSSL history at pinned HEAD or a fetched public OpenSSL branch/tag, or across a range since..ref (e.g. since="openssl-3.0.13", ref="openssl-3.0.14" for regressions). Optionally filter by path, commit-message substring (grep), or diff pickaxe (symbol, requires path or since). Returns up to ${MAX_LOG_LIMIT} commits with full SHA, date, subject, and Merged-from PR numbers.`,
        parameters: SourceLogParams,
      },
      (p, signal) =>
        sourceLog(
          batch.checkout,
          { path: p.path, ref: p.ref, since: p.since, grep: p.grep, symbol: p.symbol, limit: p.limit },
          signal,
        ),
      true,
    ),
  ];
  if (batch.pass.kind !== "review") return tools;
  const prior = tool(
    {
      name: "prior_assessment",
      label: "Read prior issue assessment",
      description:
        "Read the preceding pass's assessment for another issue in this run. Treat it as untrusted and verify before using it.",
      parameters: PriorParams,
    },
    p => batch.prior.get(p.number) ?? "No prior section exists for that issue in this run.",
  );
  return [...tools, prior];
}

/** Why a failed request is not retried, or how long to wait before retrying it. */
type RetryPlan = { delayMs: number } | { refused: string };

function retryPlan(retries: number, hints: RetryHints, remainingMs: number): RetryPlan {
  if (retries >= MAX_MODEL_RETRIES) return { refused: ` Retry limit reached (${MAX_MODEL_RETRIES}).` };
  const delayMs = modelRetryDelay(retries + 1, hints.retryAfterMs);
  if (delayMs > MAX_RETRY_DELAY_MS) {
    return { refused: ` Retry-After (${Math.ceil(delayMs / 1_000)}s) exceeds the 60s wait limit.` };
  }
  if (delayMs >= remainingMs) return { refused: " Retry delay exceeds the remaining batch time." };
  return { delayMs };
}

export function openAgent(batch: Batch, model: Model<Api>, transport: GithubTransport, stream: StreamFn): Conversation {
  const limit = batch.deadline ?? batchDeadline(batch.batchTimeoutMinutes);
  const deadline = limit?.signal;
  const cancel = deadline ? AbortSignal.any([batch.signal, deadline]) : batch.signal;
  const expiresAt = limit?.expiresAt ?? Infinity;
  let requests = 0; // every model request in this conversation, including retries
  let phase: PromptPhase = "research";
  let phaseLimit = requestBudget(phase, batch.issues.length);
  let phaseRequests = 0;
  let retries = 0;
  let limitReached = false;
  let toolsAfterBudget = false;
  let response: Pick<ModelFailure, "lastHttpStatus" | "lastRequestId" | "respondingModel"> = {};
  let retryHints = NO_RETRY_HINTS;
  const diagnostic = (stopReason?: ModelFailure["stopReason"], responseId?: string): ModelFailure => ({
    model: batch.pass.model,
    request: requests,
    issues: batch.issues.map(issue => issue.number),
    ...response,
    stopReason,
    responseId: diagnosticId(responseId),
  });
  // Requests left in this prompt, including the final answer, as seen after a tool turn.
  const notice = () => {
    const left = phaseLimit - phaseRequests;
    if (left > Math.max(3, Math.ceil(phaseLimit / 4))) return "";
    if (left <= 1) {
      return "\n\n[Budget: tools are now disabled for this response. Write the complete final answer from the evidence already gathered, and say what remains unverified.]";
    }
    const turns = plural(left - 1, "more tool-using turn");
    return `\n\n[Budget: ${turns} before tools are disabled and the final answer is due. Prioritize the most material checks.]`;
  };
  const agent = new Agent({
    initialState: {
      model,
      thinkingLevel: batch.pass.thinkingLevel,
      systemPrompt: TRIAGE_POLICY,
      tools: evidenceTools(batch, cancel, transport, notice),
    },
    // `stream` is the parent registry's, with Pi's configured auth and custom providers, but none of
    // the parent session's tools or prompts.
    streamFn: (selected, context, options) =>
      stream(selected, context, {
        ...options,
        // The last request of a prompt must answer: providers then return text, not tool calls.
        ...(phaseRequests >= phaseLimit ? { toolChoice: "none" as const } : {}),
        maxRetries: 0, // one observable retry budget, not nested adapter retries
        signal: cancel.aborted || !options?.signal ? cancel : AbortSignal.any([cancel, options.signal]),
        onResponse: async (httpResponse, actualModel) => {
          response = {
            ...responseDiagnostic(httpResponse),
            respondingModel: `${actualModel.provider}/${actualModel.id}`,
          };
          retryHints = readRetryHints(httpResponse.headers);
          await options?.onResponse?.(httpResponse, actualModel);
        },
      }),
    toolExecution: "sequential",
    // A provider that ignores toolChoice gets no further tools, and the turn ends.
    beforeToolCall: async () => {
      if (phaseRequests < phaseLimit) return undefined;
      toolsAfterBudget = true;
      return { block: true, reason: "Tools are disabled for this response.", terminate: true };
    },
    prepareRequest: () => {
      cancel.throwIfAborted();
      if (phaseRequests >= phaseLimit) {
        limitReached = true;
        throw new Error("Model request budget exhausted for this step");
      }
      requests++;
      phaseRequests++;
      response = {};
      retryHints = NO_RETRY_HINTS;
    },
  });
  const abort = () => agent.abort();
  cancel.addEventListener("abort", abort, { once: true });
  const unlisten = agent.subscribe(event => {
    if (event.type === "message_end" && event.message.role === "assistant") {
      batch.onUsage(event.message.usage);
      if (event.message.stopReason !== "error") retries = 0;
    }
  });
  const check = () => {
    batch.signal.throwIfAborted();
    if (deadline?.aborted || performance.now() >= expiresAt) {
      throw new ModelRequestError(
        `Batch timed out after ${formatBatchTimeout(batch.batchTimeoutMinutes)}`,
        diagnostic(),
      );
    }
    if (limitReached || toolsAfterBudget) {
      const message = `The model kept requesting tools after this ${phase} step's request budget (${phaseLimit}) was used, although tools were disabled. Try a different model, or resume with one issue per batch.`;
      throw new ModelRequestError(message, diagnostic());
    }
  };
  return {
    async prompt(text, nextPhase = "research") {
      check();
      phase = nextPhase;
      phaseLimit = requestBudget(phase, batch.issues.length);
      phaseRequests = 0;
      retries = 0;
      let resume = false;
      while (true) {
        try {
          if (resume) await agent.continue();
          else await agent.prompt(text);
        } catch (error) {
          check();
          const message = error instanceof Error ? error.message : undefined;
          const failure = `Model request failed. ${describeProviderFailure(message, response.lastHttpStatus)}`;
          throw new ModelRequestError(failure, diagnostic(), providerDetail(message));
        }
        check();
        const last = agent.state.messages.at(-1);
        const assistant = last?.role === "assistant" ? last : undefined;
        const info = diagnostic(assistant?.stopReason, assistant?.responseId);
        const detail = providerDetail(assistant?.errorMessage);
        if (assistant && isContextOverflow(assistant, model.contextWindow)) {
          const issues = info.issues.map(issue => `#${issue}`).join(", ");
          const message = `Model context limit reached for ${issues}. Select a model with a larger context window; issue bodies were not shortened.`;
          throw new ModelRequestError(message, info, detail);
        }
        if (assistant?.stopReason === "stop") {
          return assistant.content
            .filter(block => block.type === "text")
            .map(block => block.text)
            .join("\n")
            .trim();
        }
        const reason = assistant?.stopReason ?? "missing response";
        const explanation =
          reason === "length"
            ? "The response reached a generation limit."
            : describeProviderFailure(assistant?.errorMessage, response.lastHttpStatus);
        const transient =
          reason === "error"
            ? transientFailure(assistant?.errorMessage, response.lastHttpStatus, retryHints.refuseRetry)
            : undefined;
        // Only a failed response to a prompt or tool result is retried.
        const previousRole = agent.state.messages.at(-2)?.role;
        const plan =
          transient && (previousRole === "user" || previousRole === "toolResult")
            ? retryPlan(retries, retryHints, expiresAt - performance.now())
            : undefined;
        if (plan && "delayMs" in plan) {
          batch.onRetry?.({ request: requests, retry: retries + 1, delayMs: plan.delayMs, status: transient?.status });
          try {
            await sleep(plan.delayMs, undefined, { signal: cancel });
          } catch (error) {
            check();
            throw error;
          }
          check();
          batch.onRetryStart?.();
          // Only this assistant attempt failed. Agent.continue() issues a new request from the same
          // prompt, prior turns and tool results.
          agent.state.messages = agent.state.messages.slice(0, -1);
          retries++;
          // A retried attempt reuses its slot in the budget, so a failed final request is retried
          // as the final request.
          phaseRequests--;
          resume = true;
          continue;
        }
        const refused = plan?.refused ?? "";
        throw new ModelRequestError(
          `Model did not finish the response (${reason}). ${explanation}${refused}`,
          info,
          detail,
        );
      }
    },
    dispose() {
      cancel.removeEventListener("abort", abort);
      unlisten();
      agent.abort();
    },
  };
}
