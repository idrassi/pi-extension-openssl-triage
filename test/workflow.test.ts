// Copyright 2026 Mounir IDRASSI
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, writeFile, rm, symlink, lstat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  BATCH_SIZE,
  DEFAULT_BATCH_SIZE,
  DEFAULT_DRAFT_MODEL,
  DEFAULT_MAX_ISSUES,
  DEFAULT_REVIEW_MODEL,
  MAX_BATCH_TIMEOUT_MINUTES,
  MAX_RANGE,
  expandPipeline,
  loadPipeline,
  parseBatchSize,
  parseBatchTimeout,
  parseIssue,
  parseMaxIssues,
  parseRange,
  parseWebReader,
  resolvePass,
  savePipeline,
  switchPassModel,
  validatePipeline,
  type ResolvedPass,
} from "../src/config.ts";
import { parseAssessments } from "../src/assessment.ts";
import { formatReport } from "../src/report.ts";
import { atomicWrite, fileVersion, reportPath } from "../src/storage.ts";
import { openAgent } from "../src/agent.ts";
import type { GithubTransport } from "../src/transport.ts";
import {
  addUsage,
  formatCost,
  formatGithub,
  githubUsed,
  newRun,
  runWorkflow,
  type Batch,
  type OpenConversation,
} from "../src/workflow.ts";
import {
  assessmentMarkdown,
  checkout,
  fakeStream,
  integration,
  inventory,
  issueEvidence,
  model,
  usage,
} from "./fixtures.ts";

const pipeline = {
  version: 1 as const,
  draft: DEFAULT_DRAFT_MODEL,
  reviews: [
    { model: DEFAULT_DRAFT_MODEL, passes: 1 },
    { model: DEFAULT_REVIEW_MODEL, passes: 2 },
  ],
};
const passes = expandPipeline(pipeline).map(pass => resolvePass(pass, model));
const markdown = (batch: Batch) =>
  batch.issues
    .map(i => assessmentMarkdown(i.number, `Triage at step ${batch.pass.step}.${batch.pass.repeat}.`))
    .join("\n\n");

async function directory(t: { after: (fn: () => Promise<void>) => void }) {
  const path = await mkdtemp(join(tmpdir(), "triage-test-"));
  t.after(() => rm(path, { force: true, recursive: true }));
  return path;
}

test("validates issue arguments and inclusive bounds", () => {
  assert.deepEqual(parseRange(""), {});
  assert.deepEqual(parseRange("https://github.com/openssl/openssl/issues/33930 #33932"), { start: 33930, end: 33932 });
  assert.equal(parseIssue(" #33930 "), 33930);
  for (const bad of [
    "0",
    "-1",
    "33930.1",
    "2147483648",
    "https://github.com/openssl/openssl/pull/33930",
    "https://example.test/33930",
  ]) {
    assert.throws(() => parseIssue(bad), /valid positive/);
  }
  assert.throws(() => parseRange("11 10"), /at or after/);
  assert.throws(() => parseRange("11 12 13"), /Usage/);
});

test("round-trips models and repetition counts, but not a starting issue", async t => {
  const path = join(await directory(t), "prefs", "pipeline.json");
  assert.equal(await loadPipeline(path), undefined);
  await savePipeline(path, pipeline);
  assert.deepEqual(await loadPipeline(path), pipeline);
  assert.deepEqual(
    passes.map(x => [x.step, x.repeat, x.model]),
    [
      [1, 1, DEFAULT_DRAFT_MODEL],
      [2, 1, DEFAULT_DRAFT_MODEL],
      [3, 1, DEFAULT_REVIEW_MODEL],
      [3, 2, DEFAULT_REVIEW_MODEL],
    ],
  );
  assert.equal(expandPipeline(validatePipeline({ ...pipeline, reviews: [] })).length, 1);
  assert.throws(
    () => validatePipeline({ ...pipeline, reviews: [{ model: DEFAULT_DRAFT_MODEL, passes: 1.5 }] }),
    /pass count/,
  );
  await writeFile(path, "{");
  await assert.rejects(() => loadPipeline(path), /Cannot load saved pipeline/);
});

test("persists thinking overrides, and loads a pipeline without them unchanged", async t => {
  const path = join(await directory(t), "pipeline.json");
  const plain = JSON.stringify(pipeline);
  await writeFile(path, plain);
  assert.deepEqual(await loadPipeline(path), pipeline);
  assert.equal(await readFile(path, "utf8"), plain);

  const customized = validatePipeline({
    ...pipeline,
    draftThinkingLevel: "high",
    reviews: [
      { model: DEFAULT_DRAFT_MODEL, passes: 1, thinkingLevel: "off" },
      { model: DEFAULT_REVIEW_MODEL, passes: 2, thinkingLevel: "xhigh" },
    ],
  });
  await savePipeline(path, customized);
  const saved = await loadPipeline(path);
  assert.deepEqual(saved, customized);
  assert.deepEqual(
    expandPipeline(saved!).map(pass => pass.thinkingLevel),
    ["high", "off", "xhigh", "xhigh"],
  );
  assert.throws(
    () => validatePipeline({ ...pipeline, draftThinkingLevel: "ultra" }),
    /Invalid thinking level in step 1/,
  );
  assert.throws(
    () => validatePipeline({ ...pipeline, reviews: [{ model: DEFAULT_DRAFT_MODEL, passes: 1, thinkingLevel: null }] }),
    /Invalid thinking level in step 2/,
  );
});

test("defaults to unlimited batch time and persists an optional limit in minutes", async t => {
  const path = join(await directory(t), "pipeline.json");
  assert.equal(validatePipeline(pipeline).batchTimeoutMinutes, undefined);
  for (const input of ["off", " Infinite ", "0"]) assert.equal(parseBatchTimeout(input), undefined);
  for (const input of ["", "-1", "30m", "0x10", "1e2", String(MAX_BATCH_TIMEOUT_MINUTES + 1)]) {
    assert.throws(() => parseBatchTimeout(input), /Batch timeout must be/);
  }
  for (const value of [null, "30", Infinity, NaN, -1]) {
    assert.throws(() => validatePipeline({ ...pipeline, batchTimeoutMinutes: value }), /Batch timeout must be/);
  }
  const configured = { ...pipeline, batchTimeoutMinutes: parseBatchTimeout(" 30.5 ") };
  await savePipeline(path, configured);
  assert.deepEqual(await loadPipeline(path), { ...pipeline, batchTimeoutMinutes: 30.5 });
  await savePipeline(path, { ...configured, batchTimeoutMinutes: parseBatchTimeout("off") });
  assert.deepEqual(await loadPipeline(path), pipeline);
});

test("includes already-triaged issues by default, and saves a choice to skip them", async t => {
  const path = join(await directory(t), "pipeline.json");
  assert.equal(validatePipeline(pipeline).skipTriaged, undefined);
  for (const value of [null, "true", 1, 0]) {
    assert.throws(() => validatePipeline({ ...pipeline, skipTriaged: value }), /skipTriaged must be true or false/);
  }
  await savePipeline(path, { ...pipeline, skipTriaged: true });
  assert.deepEqual(await loadPipeline(path), { ...pipeline, skipTriaged: true });
  // Switching back saves the same file as a pipeline that never had the setting.
  await savePipeline(path, { ...pipeline, skipTriaged: false });
  assert.equal(await readFile(path, "utf8"), JSON.stringify(pipeline, null, 2) + "\n");
});

test("chooses a web reader automatically by default, and saves a chosen tool or none", async t => {
  const path = join(await directory(t), "pipeline.json");
  assert.equal(validatePipeline(pipeline).webReader, undefined);
  // "auto" and "off" are what a user types; the file keeps the automatic choice implicit and none as false.
  assert.equal(validatePipeline({ ...pipeline, webReader: "auto" }).webReader, undefined);
  assert.equal(validatePipeline({ ...pipeline, webReader: "off" }).webReader, false);
  assert.equal(validatePipeline({ ...pipeline, webReader: "mcp__fetch__fetch" }).webReader, "mcp__fetch__fetch");
  for (const value of [null, true, 0, "", "two words", "x".repeat(201)]) {
    assert.throws(
      () => validatePipeline({ ...pipeline, webReader: value }),
      /webReader must be auto, off, or a tool name/,
    );
  }
  assert.equal(parseWebReader(undefined), undefined);
  await savePipeline(path, { ...pipeline, webReader: false });
  assert.deepEqual(await loadPipeline(path), { ...pipeline, webReader: false });
  await savePipeline(path, { ...pipeline, webReader: "nano_gpt_web_scrape" });
  assert.deepEqual(await loadPipeline(path), { ...pipeline, webReader: "nano_gpt_web_scrape" });
  // Choosing the default again saves the same file as a pipeline that never had the setting.
  await savePipeline(path, { ...pipeline, webReader: undefined });
  assert.equal(await readFile(path, "utf8"), JSON.stringify(pipeline, null, 2) + "\n");
});

test("limits a run to 80 issues by default, and saves another limit up to the range size", async t => {
  const path = join(await directory(t), "pipeline.json");
  assert.equal(validatePipeline(pipeline).maxIssues, undefined);
  for (const value of [1, 120, MAX_RANGE])
    assert.equal(validatePipeline({ ...pipeline, maxIssues: value }).maxIssues, value);
  for (const value of [0, -1, 1.5, MAX_RANGE + 1, "120", null, NaN]) {
    assert.throws(
      () => validatePipeline({ ...pipeline, maxIssues: value }),
      /issue limit must be a whole number from 1 to 500/,
    );
  }
  assert.equal(parseMaxIssues(" 120 "), 120);
  for (const input of ["", "abc", "0", "501", "1e2", "12.0", "-5", "100000"])
    assert.throws(() => parseMaxIssues(input), /issue limit/);
  await savePipeline(path, { ...pipeline, maxIssues: 160 });
  assert.deepEqual(await loadPipeline(path), { ...pipeline, maxIssues: 160 });
  // Choosing the default again saves the same file as a pipeline that never had the setting.
  await savePipeline(path, { ...pipeline, maxIssues: DEFAULT_MAX_ISSUES });
  assert.equal(await readFile(path, "utf8"), JSON.stringify(pipeline, null, 2) + "\n");
});

test("defaults to 4 issues per batch, and saves a configured batch size from 1 to 6", async t => {
  const path = join(await directory(t), "pipeline.json");
  assert.equal(DEFAULT_BATCH_SIZE, 4);
  assert.equal(validatePipeline(pipeline).batchSize, undefined);
  for (const value of [1, 2, 3, 5, BATCH_SIZE]) {
    assert.equal(validatePipeline({ ...pipeline, batchSize: value }).batchSize, value);
  }
  for (const value of [0, -1, 1.5, BATCH_SIZE + 1, "4", null, NaN]) {
    assert.throws(
      () => validatePipeline({ ...pipeline, batchSize: value }),
      /Batch size must be a whole number from 1 to 6/,
    );
  }
  assert.equal(parseBatchSize(" 2 "), 2);
  for (const input of ["", "0", "7", "2.5", "abc"]) {
    assert.throws(() => parseBatchSize(input), /Batch size/);
  }
  await savePipeline(path, { ...pipeline, batchSize: 2 });
  assert.deepEqual(await loadPipeline(path), { ...pipeline, batchSize: 2 });
  await savePipeline(path, { ...pipeline, batchSize: DEFAULT_BATCH_SIZE });
  assert.equal(await readFile(path, "utf8"), JSON.stringify(pipeline, null, 2) + "\n");
});

test("resolves Auto and rejects unsupported explicit levels before a run", () => {
  const [draft] = expandPipeline(pipeline);
  const reasoning = { ...model, reasoning: true };
  const extended = { ...reasoning, thinkingLevelMap: { medium: null, xhigh: "xhigh" } };
  assert.equal(resolvePass(draft, model, "high").thinkingLevel, "off");
  assert.equal(resolvePass(draft, reasoning).thinkingLevel, "medium");
  assert.equal(resolvePass(draft, reasoning, "high").thinkingLevel, "high");
  assert.equal(resolvePass(draft, extended).thinkingLevel, "high");
  assert.equal(resolvePass({ ...draft, thinkingLevel: "off" }, reasoning, "high").thinkingLevel, "off");
  assert.equal(resolvePass({ ...draft, thinkingLevel: "xhigh" }, extended, "low").thinkingLevel, "xhigh");
  assert.throws(
    () => resolvePass({ ...draft, thinkingLevel: "xhigh" }, reasoning),
    /Step 1.*xhigh.*openssl-triage thinking/,
  );
  assert.throws(() => resolvePass({ ...draft, thinkingLevel: "high" }, model), /no longer offers thinking level high/);
});

test("checks exact issue coverage", () => {
  const scope = inventory.issues.slice(0, 2);
  const good = [assessmentMarkdown(10, "Assessment."), assessmentMarkdown(11, "More evidence.")].join("\n\n");
  assert.deepEqual([...parseAssessments(good, scope).keys()], [10, 11]);
  for (const bad of [
    "",
    good.replace("## #11", "## #12"),
    good.replace("## #11", "## #10"),
    assessmentMarkdown(10, "Only one."),
    good + "\n  ## #99\nNot in scope",
  ]) {
    assert.throws(() => parseAssessments(bad, scope));
  }
  assert.throws(() => formatReport(inventory, checkout, parseAssessments(good, scope)), /Missing completed assessment/);
});

test("drafts and reviews all batches in fresh conversations, passing only the previous pass forward", async t => {
  const path = join(await directory(t), "report.md");
  const stats = newRun();
  const calls: string[][] = [];
  const phases: string[] = [];
  let disposed = 0;
  const integrations = new Set();
  const open: OpenConversation = batch => {
    const prompts: string[] = [];
    calls.push(prompts);
    integrations.add(batch.integration);
    if (batch.pass.kind === "review") assert.equal(batch.prior.size, inventory.issues.length);
    return {
      async prompt(prompt, phase) {
        prompts.push(prompt);
        phases.push(`${batch.pass.kind}:${phase}`);
        batch.onUsage(usage);
        return batch.pass.kind === "review" && prompts.length === 1 ? "Review memo: verified claims." : markdown(batch);
      },
      dispose() {
        disposed++;
      },
    };
  };
  await runWorkflow({
    integration,
    stats,
    passes,
    inventory,
    checkout,
    issueEvidence,
    path,
    signal: new AbortController().signal,
    open,
    update() {},
  });
  assert.equal(calls.length, 8);
  assert.equal(disposed, 8);
  assert.deepEqual(
    calls.map(call => call.length),
    [1, 1, 2, 2, 2, 2, 2, 2],
  );
  assert.deepEqual(phases.slice(0, 4), ["draft:research", "draft:research", "review:research", "review:rewrite"]);
  // Every batch shares one integration lookup, so facts are computed once per run.
  assert.equal(integrations.size, 1);
  assert.ok([...integrations][0]);
  assert.match(calls[2][0], /Triage at step 1\.1/);
  assert.match(calls[4][0], /Triage at step 2\.1/);
  assert.match(calls[6][0], /Triage at step 3\.1/);
  assert.match(calls[2][1], /Now rewrite/);
  assert.deepEqual(
    stats.passes.map(p => p.usage.messages),
    [2, 4, 4, 4],
  );
  assert.ok(stats.passes.every(p => p.duration! >= 0));
  assert.equal(stats.total.tokens, 420);
  assert.equal(formatCost(stats.total), "$0.1400 reported");
  const out = await readFile(path, "utf8");
  assert.match(out, /#10–#18/);
  assert.match(out, /8 issues \(7 open, 1 closed/);
  assert.equal((out.match(/^### Issue #\d+/gm) ?? []).length, 8);
  assert.equal((out.match(/^- \*\*Summary:\*\* Triage at step 3\.2/gm) ?? []).length, 8);
  assert.doesNotMatch(out, /Review memo|step 1\.1|step 2\.1/);
  if (process.platform !== "win32") assert.equal((await lstat(path)).mode & 0o777, 0o600);
});

test("every pass and batch of a run shares one cache of GitHub reads", async t => {
  const path = join(await directory(t), "report.md");
  const sent: string[] = [];
  const github: GithubTransport = {
    label: "fixture",
    async get(endpoint) {
      sent.push(endpoint);
      const repository = "https://api.github.com/repos/openssl/openssl";
      const data = endpoint.startsWith("search/")
        ? {
            total_count: 1,
            incomplete_results: false,
            items: [{ number: 33, title: "Fix", state: "closed", repository_url: repository, body: "not kept" }],
          }
        : {
            number: 33,
            title: "Fix",
            state: "closed",
            url: `${repository}/pulls/33`,
            base: { ref: "master" },
            body: "PR text",
          };
      return { status: 200, headers: new Headers(), data };
    },
  };
  const results = new Map<string, Set<string>>();
  const stats = newRun();
  // Two issues, one per batch, through a draft and a review: every prompt makes the same two reads.
  await runWorkflow({
    stats,
    passes: passes.slice(0, 2),
    inventory: { ...inventory, issues: inventory.issues.slice(0, 2) },
    checkout,
    issueEvidence,
    integration,
    path,
    batchSize: 1,
    signal: new AbortController().signal,
    update() {},
    open: batch =>
      openAgent(batch, model, github, (m, context) => {
        const last = context.messages.at(-1);
        if (last?.role === "user") {
          return fakeStream(
            [
              { type: "toolCall", id: "search", name: "github_search", arguments: { kind: "pr", terms: "ackm loss" } },
              { type: "toolCall", id: "read", name: "github_read", arguments: { kind: "pr", number: 33 } },
            ],
            "toolUse",
            m,
          );
        }
        for (const message of context.messages) {
          if (message.role !== "toolResult") continue;
          const text = message.content.map(block => (block.type === "text" ? block.text : "")).join("");
          results.set(message.toolName, (results.get(message.toolName) ?? new Set()).add(text));
        }
        return fakeStream([{ type: "text", text: markdown(batch) }], "stop", m);
      }),
  });
  // Six prompts (two drafts, two fact-checks, two rewrites) made twelve reads; two reached GitHub.
  assert.deepEqual(
    sent.map(endpoint => endpoint.split("?")[0]),
    ["search/issues", "repos/openssl/openssl/pulls/33"],
  );
  assert.deepEqual({ ...stats.github }, { requests: 2, reused: 10, waits: 0 });
  assert.equal(formatGithub(stats.github), "2 requests for the model · 10 repeats answered from this run's cache");
  assert.equal(
    formatGithub({ requests: 1, reused: 0, waits: 1, web: { nano_gpt_web_scrape: 3, mcp__fetch__fetch: 1 } }),
    "1 request for the model · 3 reads through nano_gpt_web_scrape while rate-limited · 1 read through mcp__fetch__fetch while rate-limited · 1 rate-limit wait",
  );
  assert.equal(githubUsed({ requests: 0, reused: 0, waits: 0, web: { nano_gpt_web_scrape: 1 } }), true);
  assert.equal(githubUsed(newRun().github), false);
  // A repeat gets the same result as the request.
  assert.deepEqual(
    [...results.values()].map(texts => texts.size),
    [1, 1],
  );
  assert.match(await readFile(path, "utf8"), /^### Issue #11/m);
});

test("draft and review receive every body intact and isolate a long issue in its own batch", async t => {
  const path = join(await directory(t), "report.md");
  const longBody = "start\r\n" + "log entry 😀\n".repeat(3_000) + "last line after the old cutoff";
  const longIssue = inventory.issues[1].number;
  const evidence = new Map(issueEvidence).set(longIssue, { number: longIssue, body: longBody });
  const groups: number[][] = [];
  await runWorkflow({
    integration,
    stats: newRun(),
    passes: passes.slice(0, 2),
    inventory,
    checkout,
    issueEvidence: evidence,
    path,
    contextWindow: () => 32_000,
    signal: new AbortController().signal,
    update() {},
    open: batch => {
      const ids = batch.issues.map(issue => issue.number);
      groups.push(ids);
      let first = true;
      return {
        async prompt(text) {
          if (first) {
            first = false;
            const { fullIssues } = JSON.parse(text.slice(text.lastIndexOf("\n") + 1));
            assert.deepEqual(
              fullIssues,
              ids.map(id => evidence.get(id)),
            );
            if (batch.pass.kind === "review") return "Review memo";
          }
          return markdown(batch);
        },
        dispose() {},
      };
    },
  });
  assert.deepEqual(groups, [[10], [11], [12, 13, 14, 15], [17, 18], [10], [11], [12, 13, 14, 15], [17, 18]]);
  assert.equal((await readFile(path, "utf8")).includes(longBody), false);
});

test("refuses to start a model pass when any assigned issue has no full evidence", async t => {
  const path = join(await directory(t), "report.md");
  await assert.rejects(
    runWorkflow({
      integration,
      stats: newRun(),
      passes,
      inventory,
      checkout,
      issueEvidence: new Map(),
      path,
      signal: new AbortController().signal,
      update() {},
      open: () => assert.fail("A pass started without all issue bodies"),
    }),
    /Missing full issue evidence for #10/,
  );
  await assert.rejects(readFile(path, "utf8"), { code: "ENOENT" });
});

test("repairs invalid Markdown once, otherwise preserves the old report", async t => {
  const path = join(await directory(t), "report.md");
  await writeFile(path, "old report");
  const expected = (await fileVersion(path))?.id;
  let attempts = 0;
  const phases: (string | undefined)[] = [];
  let stats = newRun();
  const start = (repair: boolean) =>
    runWorkflow({
      integration,
      stats: (stats = newRun()),
      passes: passes.slice(0, 1),
      inventory,
      checkout,
      issueEvidence,
      path,
      expected,
      signal: new AbortController().signal,
      update() {},
      open: batch => ({
        async prompt(prompt, phase) {
          attempts++;
          phases.push(phase);
          if (phase === "repair") {
            assert.match(prompt, /could not be assembled into the report: issue #\d+ is missing fields: Area/);
          }
          return repair && phase === "repair"
            ? markdown(batch)
            : batch.issues.map(issue => `## #${issue.number}\n\nMissing briefing fields.`).join("\n\n");
        },
        dispose() {},
      }),
    });
  await assert.rejects(() => start(false), /missing fields/);
  assert.equal(attempts, 2);
  assert.deepEqual(phases, ["research", "repair"]);
  assert.equal(await readFile(path, "utf8"), "old report");
  // Each repair is recorded with the batch's issues and the problems found, for /openssl-triage stats.
  assert.deepEqual(
    stats.passes[0].repairs.map(({ batch, issues }) => ({ batch, issues })),
    [{ batch: 1, issues: [10, 11, 12, 13] }],
  );
  assert.match(stats.passes[0].repairs[0].reason, /^issue #10 is missing fields: Area, Disposition/);
  await start(true);
  assert.equal(attempts, 6);
  assert.equal(stats.passes[0].repairs.length, 2);
  assert.match(await readFile(path, "utf8"), /# OpenSSL issue triage/);
});

test("does not publish after cancellation, concurrent edits, or replacement with a symlink", async t => {
  const dir = await directory(t);
  const path = join(dir, "report.md");
  await writeFile(path, "original");
  const expected = (await fileVersion(path))?.id;
  const controller = new AbortController();
  let disposed = 0;
  await assert.rejects(
    runWorkflow({
      integration,
      stats: newRun(),
      passes,
      inventory,
      checkout,
      issueEvidence,
      path,
      expected,
      signal: controller.signal,
      update() {},
      open: batch => ({
        async prompt() {
          controller.abort();
          return markdown(batch);
        },
        dispose() {
          disposed++;
        },
      }),
    }),
    { name: "AbortError" },
  );
  assert.equal(disposed, 1);
  assert.equal(await readFile(path, "utf8"), "original");
  await writeFile(path, "manual edit");
  await assert.rejects(
    atomicWrite(path, "overwritten", { expected, signal: new AbortController().signal }),
    /changed during this run/,
  );
  assert.equal(await readFile(path, "utf8"), "manual edit");
  const link = join(dir, "linked.md");
  await symlink(path, link);
  await assert.rejects(fileVersion(link), /symlink/);
});

test("keeps each run's report in the repository's Git directory, where Git cannot pick it up", async t => {
  const dir = await realpath(await directory(t));
  const repo = join(dir, "openssl");
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args], {
      cwd,
      stdio: "pipe",
    });
  await mkdir(repo);
  git(repo, "init", "-q");
  git(repo, "commit", "-q", "--allow-empty", "-m", "Initial");
  const expected = join(repo, ".git", "openssl-triage", "openssl-triage-33930-34070-20261130T151500Z.md");
  const inventory = { start: 33930, end: 34070, capturedAt: "2026-11-30T15:15:00.123Z" };
  assert.equal(await reportPath(repo, inventory), expected);
  assert.notEqual(await reportPath(repo, { ...inventory, capturedAt: "2026-11-30T15:15:01Z" }), expected);
  // Linked worktrees share the repository's reports.
  git(repo, "worktree", "add", "-q", join(dir, "linked"));
  assert.equal(await reportPath(join(dir, "linked"), inventory), expected);
  await runWorkflow({
    integration,
    stats: newRun(),
    passes,
    inventory: { ...inventory, issues: [] },
    checkout: { root: repo, head: "a".repeat(40) },
    issueEvidence,
    path: expected,
    signal: new AbortController().signal,
    update() {},
    open: () => assert.fail("No model needed"),
  });
  assert.equal((await lstat(join(repo, ".git", "openssl-triage"))).mode & 0o777, 0o700);
  assert.equal((await lstat(expected)).mode & 0o777, 0o600);
  assert.equal(git(repo, "status", "--porcelain", "--ignored", "--untracked-files=all").toString(), "");
});

test("records a model that produced part of a pass before a resume replaced it", () => {
  const pass: ResolvedPass = { kind: "review", step: 2, repeat: 1, model: "a/one", thinkingLevel: "high" };
  assert.equal(switchPassModel(pass, "a/one", "high", true), pass);
  assert.deepEqual(switchPassModel(pass, "b/two", "low", false), { ...pass, model: "b/two", thinkingLevel: "low" });
  const switched = switchPassModel(pass, "b/two", "low", true);
  assert.deepEqual(switched.earlier, [{ model: "a/one", thinkingLevel: "high" }]);
  // Switching back lists only the replaced model, once.
  assert.deepEqual(switchPassModel(switched, "a/one", "high", true).earlier, [
    { model: "b/two", thinkingLevel: "low" },
  ]);
  assert.deepEqual(switchPassModel(switchPassModel(switched, "c/three", "off", true), "b/two", "low", true).earlier, [
    { model: "a/one", thinkingLevel: "high" },
    { model: "c/three", thinkingLevel: "off" },
  ]);
});

test("distinguishes reported zero, missing usage, and partial estimates", () => {
  const { total } = newRun();
  addUsage(total, { ...usage, cost: { ...usage.cost, total: 0 } });
  assert.equal(formatCost(total), "$0.00 reported");
  addUsage(total, { ...usage, cost: { ...usage.cost, total: 0, totalFromProvider: false } });
  assert.equal(formatCost(total), "$0.00 reported + unpriced usage");
  addUsage(total, { ...usage, cost: { ...usage.cost, input: 0.005, total: 0.005, totalFromProvider: false } });
  assert.equal(formatCost(total), "$0.0050 est. + unpriced usage");
  const noUsage = newRun().total;
  addUsage(noUsage, undefined);
  assert.equal(formatCost(noUsage), "cost unavailable");
});

test("an empty inventory publishes a standalone report without model requests", async t => {
  const path = join(await directory(t), "report.md");
  await runWorkflow({
    integration,
    stats: newRun(),
    passes,
    inventory: { ...inventory, issues: [] },
    checkout,
    issueEvidence,
    path,
    signal: new AbortController().signal,
    update() {},
    open: () => {
      assert.fail("No model needed");
    },
  });
  const report = await readFile(path, "utf8");
  assert.match(report, /No issues in this range/);
  assert.match(report, /^- \*\*Passes:\*\* none needed\n- \*\*Model usage:\*\* no model requests$/m);
});

test("triggers one targeted verification correction when local checks find discrepancies", async t => {
  const path = join(await directory(t), "report.md");
  const stats = newRun();
  const fakeSha = "e".repeat(40);
  const phases: (string | undefined)[] = [];
  const promptsSeen: string[] = [];
  const checkingIntegration = {
    ...integration,
    commits: async (shas: string[]) => new Map(shas.map(sha => [sha, { in_checkout: false }])),
  };
  await runWorkflow({
    integration: checkingIntegration,
    stats,
    passes: passes.slice(0, 1),
    inventory: { ...inventory, issues: inventory.issues.slice(0, 1) },
    checkout,
    issueEvidence,
    path,
    signal: new AbortController().signal,
    update() {},
    open: () => ({
      async prompt(prompt, phase) {
        phases.push(phase);
        promptsSeen.push(prompt);
        if (phases.length === 1) {
          return assessmentMarkdown(10, "Initial assessment.", {
            Disposition: "Addressed",
            "Related issues and PRs": `Fixed by https://github.com/openssl/openssl/commit/${fakeSha}.`,
          });
        }
        return assessmentMarkdown(10, "Corrected assessment.", {
          Disposition: "Actionable",
          "Related issues and PRs": "Searched for fixing PRs; none found.",
        });
      },
      dispose() {},
    }),
  });
  assert.deepEqual(phases, ["research", "rewrite"]);
  assert.match(promptsSeen[1], /Local verification found factual or contract discrepancies/);
  assert.match(promptsSeen[1], /commit eeeeeeeeeeee cited by #10 does not exist/);
  assert.equal(stats.passes[0].verifications?.length, 1);
  assert.equal(stats.passes[0].verifications?.[0].remaining, undefined);
  assert.match(await readFile(path, "utf8"), /Corrected assessment\./);
});

test("subtracts peer inventory overhead when sizing batches for smaller context windows", async t => {
  const path = join(await directory(t), "report.md");
  // 20 issues with ~150-byte titles (~4 KB inventory) and 3 KB bodies each under a 32k context window:
  // budget is max(0, floor(32000/3) - inventoryBytes), shrinking batches compared to ignoring inventory.
  const many = Array.from({ length: 20 }, (_, i) => ({
    number: 100 + i,
    title: `Long OpenSSL issue title number ${i} ${"x".repeat(120)}`,
    state: "OPEN" as const,
    createdAt: "2025-12-18T00:00:00Z",
  }));
  const evidence = new Map(many.map(issue => [issue.number, { number: issue.number, body: "b".repeat(3_000) }]));
  const sizes: number[] = [];
  await runWorkflow({
    integration,
    stats: newRun(),
    passes: passes.slice(0, 1),
    inventory: { start: 100, end: 119, capturedAt: inventory.capturedAt, issues: many },
    checkout,
    issueEvidence: evidence,
    path,
    contextWindow: () => 32_000,
    signal: new AbortController().signal,
    update() {},
    open: batch => {
      sizes.push(batch.issues.length);
      return {
        async prompt() {
          return markdown(batch);
        },
        dispose() {},
      };
    },
  });
  // Without subtracting ~4 KB inventory, floor(32000/3)=10666 would allow 3 issues/batch (3*3070 < 10666).
  // With inventory subtracted (~6.5 KB remaining), at most 2 issues fit per batch.
  assert.ok(
    sizes.every(size => size <= 2),
    `expected <= 2 per batch, got ${sizes.join(",")}`,
  );
});

test("the batch deadline also cancels local verification before completing the batch", async t => {
  const path = join(await directory(t), "report.md");
  const sha = "c".repeat(40);
  const runSignal = new AbortController().signal;
  let checked = false,
    saved = false;
  await assert.rejects(
    runWorkflow({
      stats: newRun(),
      passes: passes.slice(0, 1),
      inventory: { ...inventory, issues: inventory.issues.slice(0, 1) },
      checkout,
      issueEvidence,
      path,
      signal: runSignal,
      batchTimeoutMinutes: 0.003,
      update() {},
      saveProgress: async progress => {
        if (progress.passIndex || progress.sections.length) saved = true;
      },
      integration: {
        ...integration,
        async commits(shas, signal) {
          checked = true;
          assert.notEqual(signal, runSignal);
          await delay(500, undefined, { signal });
          return new Map(shas.map(s => [s, { in_checkout: true }]));
        },
      },
      open: () => ({
        async prompt() {
          return assessmentMarkdown(10, "Verification.", {
            References: `https://github.com/openssl/openssl/commit/${sha}`,
          });
        },
        dispose() {},
      }),
    }),
    /Batch timed out/,
  );
  assert.equal(checked, true);
  assert.equal(saved, false);
  assert.equal(await fileVersion(path), undefined);
  assert.equal(runSignal.aborted, false);
});

test("tiny context windows keep one issue per batch when the inventory consumes the allowance", async t => {
  const groups: number[] = [];
  await runWorkflow({
    stats: newRun(),
    passes: passes.slice(0, 1),
    inventory,
    checkout,
    issueEvidence,
    integration,
    path: join(await directory(t), "report.md"),
    signal: new AbortController().signal,
    contextWindow: () => 600,
    update() {},
    open: batch => {
      groups.push(batch.issues.length);
      return {
        async prompt() {
          return markdown(batch);
        },
        dispose() {},
      };
    },
  });
  assert.deepEqual(
    groups,
    inventory.issues.map(() => 1),
  );
});
