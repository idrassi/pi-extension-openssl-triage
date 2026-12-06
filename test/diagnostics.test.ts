// Copyright 2026 Mounir IDRASSI
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { lstat, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { describeProviderFailure, providerDetail, responseDiagnostic, saveRunDiagnostics } from "../src/diagnostics.ts";
import { newRun } from "../src/workflow.ts";

const fixtureSecret = "fixture-credential-value";

test("classifies provider errors without returning arbitrary provider prose", () => {
  assert.equal(
    describeProviderFailure(`Provider API error (429): ${fixtureSecret}`),
    "Provider rate limit or throttling.",
  );
  assert.equal(describeProviderFailure("ECONNRESET", 429), "Provider connection or response stream was interrupted.");
  assert.equal(describeProviderFailure("", 503), "Provider or upstream service returned a server error.");
  assert.equal(
    describeProviderFailure("unrecognized upstream text with a secret"),
    "Provider returned an unclassified error.",
  );
  assert.equal(describeProviderFailure(undefined, 200), "No provider error detail was returned.");
});

test("selects only safe response metadata and strips common secrets from the on-demand excerpt", t => {
  const key = "TRIAGE_TEST_API_KEY";
  const saved = process.env[key];
  process.env[key] = fixtureSecret;
  t.after(() => {
    if (saved === undefined) delete process.env[key];
    else process.env[key] = saved;
  });
  assert.deepEqual(
    responseDiagnostic({ status: 429, headers: { "X-Request-ID": "req-abc", "Set-Cookie": "never save this" } }),
    { lastHttpStatus: 429, lastRequestId: "req-abc" },
  );
  assert.equal(
    responseDiagnostic({ status: 500, headers: { "X-Request-ID": fixtureSecret } }).lastRequestId,
    undefined,
  );
  const text = providerDetail(
    `429 ${JSON.stringify({
      error: {
        message: `Upstream unavailable: ${fixtureSecret} at https://example.test/?key=url-secret \x1b[31mAuthorization: Bearer bearer-secret\x1b[0m; apiKey: "secret with spaces"`,
        request: "echoed request not part of the error message",
      },
    })}`,
  );
  assert.ok(text?.startsWith("Upstream unavailable"));
  assert.doesNotMatch(
    text!,
    /fixture-credential-value|url-secret|bearer-secret|secret with spaces|echoed request|\x1b/,
  );
});

test("writes private last-run metadata without the provider excerpt or transcript", async t => {
  const root = await mkdtemp(join(tmpdir(), "triage-diagnostics-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "triage", "last-run.json");
  const stats = newRun();
  stats.duration = 10_013.4;
  stats.status = "Pass 2/3 · step 2.1 review";
  stats.detail = "Batch 1/2 (#10–#11) · Rewriting standalone sections";
  const scope = { checkout: "/fixture", start: 10, end: 18 };
  await saveRunDiagnostics(path, scope, stats, {
    ok: false,
    message: "Failed; no report published: Provider connection or response stream was interrupted.",
    providerExcerpt: "provider-echoed prompt and credentials",
    modelFailure: {
      model: "test/model",
      request: 4,
      issues: [10, 11],
      stopReason: "error",
      lastHttpStatus: 200,
      lastRequestId: "req-abc",
    },
  });
  const raw = await readFile(path, "utf8");
  assert.doesNotMatch(raw, /providerExcerpt|provider-echoed/);
  const data = JSON.parse(raw);
  assert.deepEqual(data.github, { requests: 0, reused: 0, waits: 0 });
  assert.equal(data.outcome, "failed");
  assert.equal(data.durationMs, 10_013);
  assert.equal(data.detail, stats.detail);
  assert.equal(data.start, 10);
  assert.equal(data.end, 18);
  assert.equal(data.modelFailure.lastRequestId, "req-abc");
  if (process.platform !== "win32") assert.equal((await lstat(path)).mode & 0o777, 0o600);
  // A pass's structural repairs and verification corrections are kept with their reasons.
  stats.passes.push({
    pass: { kind: "draft", step: 1, repeat: 1, model: "test/model", thinkingLevel: "high" },
    index: 1,
    started: 0,
    duration: 5,
    usage: { usd: 0, messages: 0, tokens: 0, priced: 0, estimated: 0, unpriced: 0 },
    retries: [],
    repairs: [{ batch: 2, issues: [12], reason: "unexpected section for #17874" }],
    verifications: [{ batch: 2, issues: [12], findings: ["commit eeeeeeeeeeee cited by #12 does not exist"] }],
  });
  await saveRunDiagnostics(path, scope, stats, { ok: true, message: "Saved" });
  const savedPass = JSON.parse(await readFile(path, "utf8")).passes[0];
  assert.deepEqual(savedPass.repairs, [{ batch: 2, issues: [12], reason: "unexpected section for #17874" }]);
  assert.deepEqual(savedPass.verifications, [
    { batch: 2, issues: [12], findings: ["commit eeeeeeeeeeee cited by #12 does not exist"] },
  ]);
  stats.passes.length = 0;
  // Reads web reader tools answered while a rate limit was spent, and why a tool stopped being used.
  stats.github.web = { nano_gpt_web_scrape: 4 };
  stats.github.webNotes = [
    "mcp__web_reader__webReader is not used for the rest of the run: it returned GitHub's response reformatted, which can also change its text.",
  ];
  await saveRunDiagnostics(path, scope, stats, { ok: false, cancelled: true, message: "Cancelled" });
  const cancelled = JSON.parse(await readFile(path, "utf8"));
  assert.equal(cancelled.outcome, "cancelled");
  assert.deepEqual(cancelled.github, {
    requests: 0,
    reused: 0,
    waits: 0,
    web: { nano_gpt_web_scrape: 4 },
    webNotes: stats.github.webNotes,
  });
});
