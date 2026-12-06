// Copyright 2026 Mounir IDRASSI
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  command,
  OutputLimitError,
  selectGithubTransport,
  type Command,
  type GithubOptions,
  type GithubWait,
} from "../src/transport.ts";

const abort = new AbortController().signal;
const okay = { stdout: "", stderr: "", code: 0 };
const noop = () => {};

function response(status: number, body: unknown, headers = "") {
  return { ...okay, stdout: `HTTP/2 ${status}\r\n${headers}\r\n${JSON.stringify(body)}` };
}

test("curl takes its token on stdin, not argv, and can query GraphQL with it", async () => {
  let calls = 0;
  const cmd: Command = async (bin, args, options) => {
    if (bin === "gh") return { ...okay, code: 1 };
    assert.equal(bin, "curl");
    if (args.includes("--version")) return okay;
    calls++;
    assert.equal(options?.signal, abort);
    assert.equal(options?.input, "Authorization: Bearer test-token\n");
    assert.ok(!args.join(" ").includes("test-token"));
    assert.ok(args.includes("@-"));
    assert.equal(args.at(-1), "https://api.github.com/graphql");
    assert.equal(args[args.indexOf("--request") + 1], "POST");
    assert.deepEqual(JSON.parse(args[args.indexOf("--data-raw") + 1]), { query: "query { repository { id } }" });
    return { ...okay, stdout: "HTTP/1.1 100 Continue\r\n\r\n" + response(200, { data: {} }).stdout };
  };
  const github = await selectGithubTransport(abort, noop, cmd, { GH_TOKEN: "test-token" });
  assert.equal(github.label, "authenticated curl");
  assert.deepEqual((await github.query!("query { repository { id } }", abort)).data, { data: {} });
  assert.equal(calls, 1);
});

test("a rejected curl token falls back to anonymous REST for the rest of the run", async () => {
  const inputs: (string | undefined)[] = [];
  const messages: string[] = [];
  const github = await selectGithubTransport(
    abort,
    m => messages.push(m),
    async (bin, args, opts) => {
      if (bin === "gh") return { ...okay, code: 1, stderr: "private auth diagnostic" };
      if (args.includes("--version")) return okay;
      inputs.push(opts?.input);
      assert.equal(args[args.indexOf("--request") + 1], "GET");
      return opts?.input ? response(401, { message: "credential diagnostic" }) : response(200, []);
    },
    { GITHUB_TOKEN: "test-token" },
  );
  await github.get("repos/openssl/openssl/issues", abort);
  await github.get("repos/openssl/openssl/issues", abort);
  assert.deepEqual(inputs, ["Authorization: Bearer test-token\n", undefined, undefined]);
  assert.equal(github.query, undefined);
  assert.equal(github.label, "anonymous curl");
  assert.doesNotMatch(messages.join(" "), /diagnostic|test-token/);
});

test("returns an actionable error for missing clients and propagates cancellation", async () => {
  await assert.rejects(
    selectGithubTransport(
      abort,
      noop,
      async bin => {
        throw new Error(`${bin} not found`);
      },
      {},
    ),
    /Install curl/,
  );
  const controller = new AbortController();
  const calls: string[] = [];
  await assert.rejects(
    selectGithubTransport(
      controller.signal,
      noop,
      async bin => {
        calls.push(bin);
        controller.abort();
        return { ...okay, code: 1 };
      },
      {},
    ),
    { name: "AbortError" },
  );
  assert.deepEqual(calls, ["gh"]);
});

// A fake clock: sleeping moves it forward, and each wait is recorded.
function clock() {
  let time = 0;
  const slept: number[] = [];
  const events: (GithubWait | undefined)[] = [];
  const options: GithubOptions = {
    now: () => time,
    async sleep(ms, signal) {
      signal.throwIfAborted();
      slept.push(ms);
      time += ms;
    },
    onWait: wait => events.push(wait),
  };
  return { slept, events, options };
}

const DATE = "Mon, 30 Nov 2026 07:44:38 GMT";
// Rate-limit headers as GitHub sends them, for a window resetting `resetIn` seconds after DATE.
const limit = (remaining: number, resetIn: number, extra = "") =>
  `date: ${DATE}\r\nx-ratelimit-remaining: ${remaining}\r\nx-ratelimit-reset: ${Date.parse(DATE) / 1_000 + resetIn}\r\n${extra}`;

// An anonymous curl transport that answers each request with the next reply, recording endpoints.
async function scripted(
  replies: { stdout: string; stderr: string; code: number }[],
  options: GithubOptions,
  sent: string[] = [],
) {
  return selectGithubTransport(
    abort,
    noop,
    async (bin, args) => {
      if (bin === "gh") return { ...okay, code: 1 };
      if (args.includes("--version")) return okay;
      sent.push(new URL(args.at(-1)!).pathname);
      const reply = replies.shift();
      assert.ok(reply, "Unexpected GitHub request");
      return reply;
    },
    {},
    options,
  );
}

test("holds a search until GitHub's spent search window resets, without delaying other reads", async () => {
  const { slept, events, options } = clock();
  const sent: string[] = [];
  const github = await scripted(
    [
      response(200, { items: [] }, limit(1, 60)),
      response(200, { items: [] }, limit(0, 42)),
      response(200, []),
      response(200, { items: [] }, limit(29, 60)),
    ],
    options,
    sent,
  );
  await github.get("search/issues?q=a", abort);
  await github.get("search/issues?q=b", abort);
  assert.deepEqual(slept, []);
  // Other REST reads have a window of their own.
  await github.get("repos/openssl/openssl/issues/10/comments", abort);
  assert.deepEqual(slept, []);
  // The spent window is waited out, by GitHub's clock, before the next search is sent.
  await github.get("search/issues?q=c", abort);
  assert.deepEqual(slept, [43_000]);
  assert.deepEqual(events, [{ resource: "search", until: 43_000, secondary: false }, undefined]);
  assert.deepEqual(sent, [
    "/search/issues",
    "/search/issues",
    "/repos/openssl/openssl/issues/10/comments",
    "/search/issues",
  ]);
});

test("waits as long as a rate-limit refusal asks, then retries the same request", async () => {
  const { slept, events, options } = clock();
  const secondary = { message: "You have exceeded a secondary rate limit" };
  const github = await scripted(
    [
      response(403, secondary, limit(17, 60, "retry-after: 30\r\n")),
      response(200, { items: [] }, limit(16, 60)),
      response(429, { message: "API rate limit exceeded" }, limit(0, 10)),
      response(200, [], limit(4_999, 3_600)),
    ],
    options,
  );
  assert.deepEqual((await github.get("search/issues?q=a", abort)).data, { items: [] });
  assert.deepEqual((await github.get("repos/openssl/openssl/issues/10", abort)).data, []);
  assert.deepEqual(slept, [30_000, 11_000]);
  assert.deepEqual(events, [
    { resource: "search", until: 30_000, secondary: true },
    undefined,
    { resource: "core", until: 41_000, secondary: false },
    undefined,
  ]);
});

test("gives up on a limit that outlasts its retries or the longest wait, without exposing the response body", async () => {
  for (const status of [403, 429]) {
    // No wait given: a minute, doubling, then the refusal stands.
    const { slept, options } = clock();
    const github = await scripted(
      Array.from({ length: 4 }, () =>
        response(status, { message: "rate limit internal diagnostic" }, "x-ratelimit-remaining: 0\r\n"),
      ),
      options,
    );
    await assert.rejects(github.get("repos/openssl/openssl/issues", abort), (error: Error) => {
      assert.match(
        error.message,
        /still refused the request on its rate limit after 3 waits \(HTTP 4\d\d\)\. Try again later, or sign in with gh/,
      );
      assert.doesNotMatch(error.message, /internal diagnostic/);
      return true;
    });
    assert.deepEqual(slept, [60_000, 120_000, 240_000]);
  }
  // A window that resets more than an hour away is not waited for, and later requests fail without asking again.
  const { slept, events, options } = clock();
  const sent: string[] = [];
  const github = await scripted(
    [response(403, { message: "API rate limit exceeded" }, limit(0, 2 * 3_600))],
    options,
    sent,
  );
  for (let i = 0; i < 2; i++)
    await assert.rejects(
      github.get("repos/openssl/openssl/issues/10", abort),
      /rate limit is used up until .*longer than the extension waits/,
    );
  assert.deepEqual([slept, events, sent.length], [[], [], 1]);
  // An ordinary 403 is not a rate limit.
  const denied = await scripted([response(403, { message: "Resource not accessible" })], clock().options);
  await assert.rejects(denied.get("repos/openssl/openssl/issues/10", abort), /GitHub read failed \(HTTP 403\)/);
});

test("cancellation ends a rate-limit wait", async () => {
  const events: (GithubWait | undefined)[] = [];
  const github = await scripted([response(429, { message: "slow down" }, "retry-after: 30\r\n")], {
    onWait: wait => events.push(wait),
  });
  const controller = new AbortController();
  const started = performance.now();
  setTimeout(() => controller.abort(), 20);
  await assert.rejects(github.get("search/issues?q=a", controller.signal), { name: "AbortError" });
  assert.ok(performance.now() - started < 5_000);
  assert.equal(events.length, 2);
  assert.equal(events[1], undefined);
});

test("a command that outgrows its output limit fails with an output limit error", async () => {
  await assert.rejects(command("git", ["--version"], { maxBuffer: 4 }), OutputLimitError);
  assert.match((await command("git", ["--version"], { maxBuffer: 1_024 })).stdout, /^git version /);
});

test("permits PR review comments endpoint and rejects unexpected GitHub paths", async () => {
  const sent: string[] = [];
  const github = await scripted([response(200, [])], {}, sent);
  assert.deepEqual((await github.get("repos/openssl/openssl/pulls/10/comments?per_page=10&page=1", abort)).data, []);
  assert.deepEqual(sent, ["/repos/openssl/openssl/pulls/10/comments"]);
  for (const bad of [
    "repos/openssl/openssl/pulls/10/commits",
    "repos/other/openssl/issues/10",
    "https://example.invalid/repos/openssl/openssl/issues/10",
  ]) {
    await assert.rejects(github.get(bad, abort), /Unexpected GitHub API endpoint/);
  }
});

test("a rate-limited timeline waits for a direct response even when a web reader is available", async () => {
  let now = 0;
  const waits: number[] = [];
  const sent: string[] = [];
  const github = await selectGithubTransport(
    abort,
    noop,
    async (bin, args) => {
      if (bin === "gh") return { ...okay, code: 1 };
      if (args.includes("--version")) return okay;
      const url = new URL(args.at(-1)!);
      sent.push(url.pathname);
      if (sent.length === 1)
        return response(
          200,
          {},
          "date: Wed, 01 Jan 2025 00:00:00 GMT\r\nx-ratelimit-remaining: 0\r\nx-ratelimit-reset: 1735689601\r\n",
        );
      assert.ok(!args.includes("--location"));
      return response(200, []);
    },
    {},
    {
      now: () => now,
      sleep: async ms => {
        now += ms;
        waits.push(ms);
      },
      web: {
        tools: ["fixture"],
        standby: [],
        notes: [],
        async attempt() {
          assert.fail("timeline must use the fixed GitHub endpoint");
        },
      },
    },
  );
  await github.get("repos/openssl/openssl/issues/10", abort);
  await github.get("repos/openssl/openssl/issues/10/timeline", abort);
  assert.equal(waits.length, 1);
  assert.deepEqual(sent, ["/repos/openssl/openssl/issues/10", "/repos/openssl/openssl/issues/10/timeline"]);
});
