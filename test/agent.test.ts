// Copyright 2026 Mounir IDRASSI
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { createAssistantMessageEventStream, getCurrentTools } from "@earendil-works/pi-ai";
import { openAgent, requestBudget, toolBudget } from "../src/agent.ts";
import { ModelRequestError } from "../src/diagnostics.ts";
import type { ModelRetry } from "../src/retry.ts";
import { inspectCheckout } from "../src/source.ts";
import { type Batch } from "../src/workflow.ts";
import { selectGithubTransport, type GithubTransport } from "../src/transport.ts";
import { checkout, fakeStream, inventory, model, usage } from "./fixtures.ts";

const github: GithubTransport = { label: "mock", get: async () => assert.fail("Unexpected GitHub request") };

function batch(signal: AbortSignal): Batch {
  return {
    signal,
    pass: { kind: "review", step: 2, repeat: 1, model: "test-provider/test-model", thinkingLevel: "off" as const },
    inventory,
    issues: inventory.issues.slice(0, 2),
    checkout,
    issueEvidence: new Map(),
    prior: new Map([[12, "Prior notes for #12"]]),
    onActivity() {},
    onUsage() {},
  };
}

test("Pi child can call only the read tools, keeps review context, and counts final usage", async () => {
  const b = batch(new AbortController().signal);
  let calls = 0;
  let tokens = 0;
  b.onUsage = value => {
    tokens += value?.totalTokens ?? 0;
  };
  const turn = openAgent(b, model, github, (m, ctx) => {
    calls++;
    if (calls === 1) {
      assert.deepEqual(
        ctx.messages.map(message => message.role),
        ["system", "user"],
      );
      assert.deepEqual(
        getCurrentTools(ctx.messages)
          .map(tool => tool.name)
          .sort(),
        [
          "github_read",
          "github_search",
          "prior_assessment",
          "source_commit",
          "source_list",
          "source_log",
          "source_read",
          "source_search",
        ],
      );
      return fakeStream(
        [{ type: "toolCall", id: "tc1", name: "prior_assessment", arguments: { number: 12 } }],
        "toolUse",
        m,
      );
    }
    assert.match(JSON.stringify(ctx.messages), /Prior notes for #12/);
    if (calls === 2) {
      assert.equal(ctx.messages.at(-1)?.role, "toolResult");
      return fakeStream([{ type: "text", text: "Private review memo" }], "stop", m);
    }
    assert.match(JSON.stringify(ctx.messages), /Private review memo/);
    return fakeStream([{ type: "text", text: "## #10\nFindings\n## #11\nMore findings" }], "stop", m);
  });
  try {
    assert.equal(await turn.prompt("Fact-check the issues"), "Private review memo");
    assert.match(await turn.prompt("Revise the report"), /^## #10/);
    assert.equal(calls, 3);
    assert.equal(tokens, 3 * usage.totalTokens);
  } finally {
    turn.dispose();
  }
});

test("each prompt has its own request budget; the model is warned, then its last request must answer", async () => {
  assert.ok(requestBudget("research", 6) >= requestBudget("research", 1) + 60);
  assert.ok(requestBudget("rewrite", 6) > requestBudget("rewrite", 1));
  assert.equal(requestBudget("repair", 6), 1);
  assert.ok(toolBudget(6) > toolBudget(1));
  const b = { ...batch(new AbortController().signal), issues: inventory.issues.slice(0, 1) };
  const research = requestBudget("research", 1);
  const rewrite = requestBudget("rewrite", 1);
  const choices: (string | undefined)[] = [];
  const notices: string[] = [];
  const turn = openAgent(b, model, github, (m, context, options) => {
    choices.push(options?.toolChoice);
    const last = context.messages.at(-1);
    if (last?.role === "toolResult") {
      const notice = /\[Budget: [^\]]+\]/.exec(
        last.content.map(block => (block.type === "text" ? block.text : "")).join(""),
      )?.[0];
      if (notice) notices.push(notice);
    }
    // A diligent model keeps checking for as long as tools are available.
    if (options?.toolChoice === "none") {
      return fakeStream([{ type: "text", text: `Answer at request ${choices.length}` }], "stop", m);
    }
    return fakeStream(
      [{ type: "toolCall", id: `call${choices.length}`, name: "prior_assessment", arguments: { number: 12 } }],
      "toolUse",
      m,
    );
  });
  try {
    assert.equal(await turn.prompt("Fact-check", "research"), `Answer at request ${research}`);
    assert.deepEqual(
      choices.flatMap((choice, i) => (choice ? [[i + 1, choice]] : [])),
      [[research, "none"]],
    );
    assert.equal(notices.length, Math.max(3, Math.ceil(research / 4)));
    assert.equal(
      notices.at(-2),
      "[Budget: 1 more tool-using turn before tools are disabled and the final answer is due. Prioritize the most material checks.]",
    );
    assert.match(
      notices.at(-1)!,
      /^\[Budget: tools are now disabled for this response\. Write the complete final answer/,
    );
    // The rewrite does not inherit what research left: it gets a budget of its own.
    assert.equal(await turn.prompt("Rewrite", "rewrite"), `Answer at request ${research + rewrite}`);
    assert.equal(choices.at(-1), "none");
    // A repair is a single request that cannot call tools.
    assert.equal(await turn.prompt("Repair", "repair"), `Answer at request ${research + rewrite + 1}`);
    assert.equal(choices.at(-1), "none");
  } finally {
    turn.dispose();
  }
});

test("stops without running tools when a provider ignores the tool-free final request", async () => {
  const b = { ...batch(new AbortController().signal), issues: inventory.issues.slice(0, 1) };
  let executed = 0;
  let requests = 0;
  const transport: GithubTransport = {
    label: "counting",
    get: async () => {
      executed++;
      return {
        status: 200,
        headers: new Headers(),
        data: { number: 10, title: "Mock", body: "mock issue", labels: [] },
      };
    },
  };
  const turn = openAgent(b, model, transport, m =>
    fakeStream(
      [{ type: "toolCall", id: `call${++requests}`, name: "github_read", arguments: { kind: "issue", number: 10 } }],
      "toolUse",
      m,
    ),
  );
  const limit = requestBudget("research", 1);
  try {
    await assert.rejects(turn.prompt("Draft", "research"), error => {
      assert.ok(error instanceof ModelRequestError);
      assert.match(
        error.message,
        new RegExp(`kept requesting tools after this research step's request budget \\(${limit}\\) was used`),
      );
      assert.equal(error.diagnostic.request, limit);
      return true;
    });
    assert.equal(requests, limit);
    assert.equal(executed, limit - 1);
  } finally {
    turn.dispose();
  }
});

test("retries a failed final request as the final request", async () => {
  const choices: (string | undefined)[] = [];
  const turn = openAgent(batch(new AbortController().signal), model, github, async (m, _context, options) => {
    choices.push(options?.toolChoice);
    if (choices.length === 1) {
      await options?.onResponse?.({ status: 503, headers: { "Retry-After": "0" } }, m);
      return fakeStream([], "error", m, "503 upstream busy");
    }
    return fakeStream([{ type: "text", text: "Repaired" }], "stop", m);
  });
  try {
    assert.equal(await turn.prompt("Repair the structure", "repair"), "Repaired");
    assert.deepEqual(choices, ["none", "none"]);
  } finally {
    turn.dispose();
  }
});

test("Pi child uses the selected curl backend without exposing a shell tool", async () => {
  const signal = new AbortController().signal;
  const curl = await selectGithubTransport(
    signal,
    () => {},
    async (bin, args, options) => {
      if (bin === "gh") throw new Error("gh missing");
      assert.equal(bin, "curl");
      if (args.includes("--version")) return { stdout: "", stderr: "", code: 0 };
      assert.equal(args.at(-1), "https://api.github.com/repos/openssl/openssl/issues/10");
      assert.ok(options?.signal);
      const data = {
        number: 10,
        title: "Curl evidence",
        repository_url: "https://api.github.com/repos/openssl/openssl",
        labels: [],
        body: "first\r\n" + "x".repeat(15_000) + "\nlast line after the old limits",
      };
      return { stdout: "HTTP/2 200\r\n\r\n" + JSON.stringify(data), stderr: "", code: 0 };
    },
    {},
  );
  let calls = 0;
  const turn = openAgent(batch(signal), model, curl, (m, context) => {
    if (++calls === 1) {
      assert.ok(!getCurrentTools(context.messages).some(tool => ["bash", "curl", "gh"].includes(tool.name)));
      return fakeStream(
        [{ type: "toolCall", id: "read1", name: "github_read", arguments: { kind: "issue", number: 10 } }],
        "toolUse",
        m,
      );
    }
    assert.equal(context.messages.at(-1)?.role, "toolResult");
    const result = context.messages.at(-1);
    assert.ok(result?.role === "toolResult");
    const chunk = result.content[0];
    assert.ok(chunk?.type === "text");
    assert.equal(JSON.parse(chunk.text).body, "first\r\n" + "x".repeat(15_000) + "\nlast line after the old limits");
    return fakeStream([{ type: "text", text: "Mock assessment using curl evidence" }], "stop", m);
  });
  try {
    assert.equal(await turn.prompt("Review the issue"), "Mock assessment using curl evidence");
    assert.equal(calls, 2);
  } finally {
    turn.dispose();
  }
});

test("reports a provider context overflow without retrying with shortened issue bodies", async () => {
  const turn = openAgent(batch(new AbortController().signal), model, github, m => {
    const stream = createAssistantMessageEventStream();
    stream.push({
      type: "error",
      reason: "error",
      error: {
        role: "assistant",
        api: m.api,
        provider: m.provider,
        model: m.id,
        content: [],
        stopReason: "error",
        errorMessage: "Input exceeds the context window",
        timestamp: Date.now(),
        usage,
      },
    });
    return stream;
  });
  try {
    await assert.rejects(turn.prompt("Review the issue"), /context limit reached for #10, #11.*larger context window/);
  } finally {
    turn.dispose();
  }
});

test("keeps the last response metadata and a separate excerpt when a review request fails", async () => {
  let requests = 0;
  const turn = openAgent(batch(new AbortController().signal), model, github, async (m, _context, options) => {
    if (++requests === 1) {
      await options?.onResponse?.({ status: 200, headers: { "x-request-id": "req_success" } }, m);
      return fakeStream([{ type: "text", text: "Review memo" }], "stop", m);
    }
    await options?.onResponse?.(
      {
        status: 429,
        headers: { "X-Request-ID": "req_retry", authorization: "Bearer test-value", "x-should-retry": "false" },
      },
      m,
    );
    const stream = createAssistantMessageEventStream();
    stream.push({
      type: "error",
      reason: "error",
      error: {
        role: "assistant",
        api: m.api,
        provider: m.provider,
        model: m.id,
        content: [],
        stopReason: "error",
        errorMessage: "Connection error: ECONNRESET with Bearer test-value",
        timestamp: Date.now(),
        usage,
      },
    });
    return stream;
  });
  try {
    assert.equal(await turn.prompt("Review"), "Review memo");
    await assert.rejects(turn.prompt("Revise"), error => {
      assert.ok(error instanceof ModelRequestError);
      assert.match(error.message, /response stream was interrupted/);
      assert.doesNotMatch(error.message, /ECONNRESET|test-value/);
      assert.match(error.providerExcerpt ?? "", /ECONNRESET/);
      assert.doesNotMatch(error.providerExcerpt ?? "", /test-value/);
      assert.equal(error.diagnostic.stopReason, "error");
      assert.equal(error.diagnostic.request, 2);
      assert.equal(error.diagnostic.lastHttpStatus, 429);
      assert.equal(error.diagnostic.lastRequestId, "req_retry");
      assert.deepEqual(error.diagnostic.issues, [10, 11]);
      return true;
    });
    assert.equal(requests, 2);
  } finally {
    turn.dispose();
  }
});

test("does not copy HTTP metadata from an earlier model request", async () => {
  let requests = 0;
  const turn = openAgent(batch(new AbortController().signal), model, github, async (m, _context, options) => {
    if (++requests === 1) {
      await options?.onResponse?.({ status: 200, headers: { "x-request-id": "req_success" } }, m);
      return fakeStream([{ type: "text", text: "Review memo" }], "stop", m);
    }
    return fakeStream([], "error", m);
  });
  try {
    await turn.prompt("Review");
    await assert.rejects(turn.prompt("Revise"), error => {
      assert.ok(error instanceof ModelRequestError);
      assert.match(error.message, /No provider error detail/);
      assert.equal(error.diagnostic.lastHttpStatus, undefined);
      assert.equal(error.diagnostic.lastRequestId, undefined);
      return true;
    });
  } finally {
    turn.dispose();
  }
});

test("retries a failed model turn without repeating its prompt or completed tool calls", async () => {
  const b = batch(new AbortController().signal);
  const events: ModelRetry[] = [];
  b.onRetry = retry => events.push(retry);
  let started = 0;
  b.onRetryStart = () => {
    started++;
  };
  let toolCalls = 0,
    requests = 0,
    tokens = 0;
  b.onUsage = value => {
    tokens += value?.totalTokens ?? 0;
  };
  const transport: GithubTransport = {
    label: "fixture",
    get: async () => {
      toolCalls++;
      return {
        status: 200,
        headers: new Headers(),
        data: { number: 10, title: "Mock", body: "mock issue", labels: [] },
      };
    },
  };
  let retained = "";
  const turn = openAgent(b, model, transport, async (m, context, options) => {
    assert.equal(options?.maxRetries, 0);
    if (++requests === 1) {
      return fakeStream(
        [{ type: "toolCall", id: "issue-1", name: "github_read", arguments: { kind: "issue", number: 10 } }],
        "toolUse",
        m,
      );
    }
    if (requests === 2) {
      assert.equal(context.messages.at(-1)?.role, "toolResult");
      retained = JSON.stringify(context.messages);
      await options?.onResponse?.({ status: 503, headers: { "Retry-After": "0" } }, m);
      return fakeStream(
        [{ type: "toolCall", id: "incomplete", name: "github_read", arguments: { kind: "issue", number: 10 } }],
        "error",
        m,
        "503 upstream busy",
      );
    }
    assert.equal(JSON.stringify(context.messages), retained);
    return fakeStream([{ type: "text", text: "Recovered" }], "stop", m);
  });
  try {
    assert.equal(await turn.prompt("Review"), "Recovered");
    assert.equal(toolCalls, 1);
    assert.equal(requests, 3);
    assert.equal(tokens, 3 * usage.totalTokens);
    assert.deepEqual(events, [{ request: 2, retry: 1, delayMs: 0, status: 503 }]);
    assert.equal(started, 1);
  } finally {
    turn.dispose();
  }
});

test("retries a dropped stream after HTTP 200 and caps attempts for each failed request", async () => {
  const b = batch(new AbortController().signal);
  const attempts: number[] = [];
  b.onRetry = ({ retry }) => attempts.push(retry);
  let requests = 0;
  const turn = openAgent(b, model, github, async (m, context, options) => {
    requests++;
    assert.deepEqual(
      context.messages.map(message => message.role),
      ["system", "user"],
    );
    await options?.onResponse?.({ status: 200, headers: { "Retry-After-Ms": "0" } }, m);
    return fakeStream([], "error", m, "Connection error: ECONNRESET");
  });
  try {
    await assert.rejects(turn.prompt("Review"), /response stream was interrupted.*Retry limit reached \(2\)/);
    assert.equal(requests, 3);
    assert.deepEqual(attempts, [1, 2]);
  } finally {
    turn.dispose();
  }
});

test("fails promptly on permanent errors or a Retry-After above the wait limit", async () => {
  for (const [status, error, retryAfter, expected] of [
    [401, "HTTP 503", "0", /authentication or access was rejected/],
    [429, '429 {"error":{"code":"insufficient_quota"}}', "0", /billing or quota/],
    [503, "503 upstream busy", "61", /Retry-After \(61s\) exceeds the 60s wait limit/],
  ] as const) {
    let requests = 0;
    const b = batch(new AbortController().signal);
    b.onRetry = () => assert.fail("Unexpected retry");
    const turn = openAgent(b, model, github, async (m, _context, options) => {
      requests++;
      await options?.onResponse?.({ status, headers: { "Retry-After": retryAfter } }, m);
      return fakeStream([], "error", m, error);
    });
    try {
      await assert.rejects(turn.prompt("Review"), expected);
      assert.equal(requests, 1);
    } finally {
      turn.dispose();
    }
  }
});

test("cancellation stops the backoff before the retry request starts", async () => {
  const controller = new AbortController();
  const b = batch(controller.signal);
  b.onRetry = retry => {
    assert.equal(retry.delayMs, 30_000);
    setTimeout(() => controller.abort(), 5);
  };
  b.onRetryStart = () => assert.fail("Retry started after cancellation");
  let requests = 0;
  const turn = openAgent(b, model, github, async (m, _context, options) => {
    requests++;
    await options?.onResponse?.({ status: 429, headers: { "Retry-After": "30" } }, m);
    return fakeStream([], "error", m, "429 too many requests");
  });
  try {
    await assert.rejects(turn.prompt("Review"), { name: "AbortError" });
    assert.equal(requests, 1);
  } finally {
    turn.dispose();
  }
});

test("Pi child forwards the resolved thinking level on review and revision", async () => {
  const b = batch(new AbortController().signal);
  const reasoning = { ...model, reasoning: true, thinkingLevelMap: { xhigh: "xhigh" } };
  for (const thinkingLevel of ["high", "xhigh", "off"] as const) {
    const levels: (string | undefined)[] = [];
    const turn = openAgent({ ...b, pass: { ...b.pass, thinkingLevel } }, reasoning, github, (m, _context, options) => {
      levels.push(options?.reasoning);
      return fakeStream([{ type: "text", text: "Mock assessment" }], "stop", m);
    });
    try {
      await turn.prompt("Review");
      await turn.prompt("Revise");
      const expected = thinkingLevel === "off" ? undefined : thinkingLevel;
      assert.deepEqual(levels, [expected, expected]);
    } finally {
      turn.dispose();
    }
  }
});

test("default batch does not create a timeout and still forwards cancellation", async t => {
  const timeout = t.mock.method(AbortSignal, "timeout", () => assert.fail("Unexpected batch timeout"));
  const controller = new AbortController();
  let requests = 0;
  let aborted = false;
  const modelRun = openAgent(batch(controller.signal), model, github, (_m, _ctx, options) => {
    requests++;
    const stream = createAssistantMessageEventStream();
    options?.signal?.addEventListener(
      "abort",
      async () => {
        aborted = true;
        const message = await fakeStream([], "aborted").result();
        stream.push({ type: "error", reason: "aborted", error: message });
      },
      { once: true },
    );
    return stream;
  });
  try {
    const promise = modelRun.prompt("Test cancellation");
    const rejection = assert.rejects(promise, { name: "AbortError" });
    await sleep(10);
    controller.abort();
    await rejection;
    assert.equal(requests, 1);
    assert.equal(aborted, true);
    assert.equal(timeout.mock.callCount(), 0);
  } finally {
    modelRun.dispose();
  }
});

test("an opted-in deadline is shared across the review and rewrite", async t => {
  const deadline = new AbortController();
  const timeout = t.mock.method(AbortSignal, "timeout", (ms: number) => {
    assert.equal(ms, 90_000);
    return deadline.signal;
  });
  const b = { ...batch(new AbortController().signal), batchTimeoutMinutes: 1.5 };
  let requests = 0;
  const turn = openAgent(b, model, github, (m, _context, options) => {
    if (++requests === 1) return fakeStream([{ type: "text", text: "Review memo" }], "stop", m);
    assert.ok(options?.signal);
    deadline.abort();
    assert.equal(options.signal.aborted, true);
    return fakeStream([], "aborted", m);
  });
  try {
    assert.equal(await turn.prompt("Review"), "Review memo");
    await assert.rejects(turn.prompt("Rewrite"), error => {
      assert.ok(error instanceof ModelRequestError);
      assert.equal(error.message, "Batch timed out after 1.5 minutes");
      assert.equal(error.diagnostic.request, 2);
      return true;
    });
    assert.equal(timeout.mock.callCount(), 1);
    assert.equal(b.signal.aborted, false);
  } finally {
    turn.dispose();
  }
});

test("Pi child dispatches baseline source tools, commit/log inspection, and enriched GitHub tools", async t => {
  const root = await mkdtemp(join(tmpdir(), "triage-agent-src-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe", encoding: "utf8" }).trim();
  git("init", "-q");
  git("remote", "add", "origin", "https://github.com/openssl/openssl.git");
  await writeFile(join(root, "lib.c"), "int v = 1;\n");
  git("add", "-A");
  git("-c", "user.name=T", "-c", "user.email=t@e.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "v1");
  const c1 = git("rev-parse", "HEAD");
  git("tag", "openssl-3.0.13", c1);
  await writeFile(join(root, "lib.c"), "int v = 2;\n");
  git("add", "-A");
  git(
    "-c",
    "user.name=T",
    "-c",
    "user.email=t@e.invalid",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-qm",
    "Fix v\n\nMerged-from: https://github.com/openssl/openssl/pull/99",
  );
  const c2 = git("rev-parse", "HEAD");
  const realCheckout = await inspectCheckout(root, new AbortController().signal);
  const repoApi = "https://api.github.com/repos/openssl/openssl";
  const transport: GithubTransport = {
    label: "mock",
    async get(path) {
      if (path.includes("/timeline")) {
        return {
          status: 200,
          headers: new Headers(),
          data: [
            {
              event: "cross-referenced",
              actor: { login: "dev" },
              created_at: "2026-01-01T00:00:00Z",
              source: {
                type: "issue",
                issue: {
                  number: 99,
                  title: "Fix v",
                  state: "closed",
                  html_url: "https://github.com/openssl/openssl/pull/99",
                  repository_url: repoApi,
                  pull_request: {},
                },
              },
            },
          ],
        };
      }
      return {
        status: 200,
        headers: new Headers(),
        data: [
          {
            user: { login: "reviewer" },
            author_association: "MEMBER",
            created_at: "2026-01-01T00:00:00Z",
            html_url: "https://github.com/openssl/openssl/pull/99#discussion_r1",
            pull_request_url: `${repoApi}/pulls/99`,
            path: "lib.c",
            line: 1,
            body: "Looks good",
          },
        ],
      };
    },
  };
  const b: Batch = {
    ...batch(new AbortController().signal),
    checkout: { ...realCheckout, sourceRefs: async () => new Map([["openssl-3.0.13", c1]]) },
  };
  let turnNumber = 0;
  const results: string[] = [];
  const turn = openAgent(b, model, transport, (m, ctx) => {
    turnNumber++;
    for (const msg of ctx.messages) {
      if (msg.role === "toolResult") {
        const text = msg.content.map(block => (block.type === "text" ? block.text : "")).join("");
        if (!results.includes(text)) results.push(text);
      }
    }
    if (turnNumber === 1) {
      return fakeStream(
        [
          { type: "toolCall", id: "1", name: "source_list", arguments: {} },
          { type: "toolCall", id: "2", name: "source_read", arguments: { path: "lib.c", ref: "openssl-3.0.13" } },
          { type: "toolCall", id: "3", name: "source_log", arguments: { since: "openssl-3.0.13", ref: "HEAD" } },
          { type: "toolCall", id: "4", name: "source_commit", arguments: { commit: c2 } },
          { type: "toolCall", id: "5", name: "github_read", arguments: { kind: "timeline", number: 10 } },
          { type: "toolCall", id: "6", name: "github_read", arguments: { kind: "pr-review-comments", number: 99 } },
        ],
        "toolUse",
        m,
      );
    }
    return fakeStream([{ type: "text", text: "Done" }], "stop", m);
  });
  try {
    assert.equal(await turn.prompt("Inspect evidence"), "Done");
    assert.equal(results.length, 6);
    assert.match(results[0], /lib\.c/);
    assert.match(results[1], /int v = 1;/);
    assert.match(results[2], /\[PR #99\]/);
    assert.match(results[3], /-int v = 1;\n\+int v = 2;/);
    assert.match(results[4], /"cross-referenced"/);
    assert.match(results[5], /Looks good/);
  } finally {
    turn.dispose();
  }
});
