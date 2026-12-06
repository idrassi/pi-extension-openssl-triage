// Copyright 2026 Mounir IDRASSI
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { lstat, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  checkpointPath,
  initialProgress,
  loadCheckpoint,
  lockCheckpoint,
  saveCheckpoint,
  type Checkpoint,
} from "../src/checkpoint.ts";
import { switchPassModel, type ResolvedPass } from "../src/config.ts";
import { fileVersion } from "../src/storage.ts";
import { newRun, runWorkflow, type Batch, type OpenConversation } from "../src/workflow.ts";
import { assessmentMarkdown, checkout, integration, inventory, issueEvidence, usage } from "./fixtures.ts";

const passes: ResolvedPass[] = [
  { kind: "draft", step: 1, repeat: 1, model: "test/draft", thinkingLevel: "off" },
  { kind: "review", step: 2, repeat: 1, model: "test/review", thinkingLevel: "off" },
];
const versionOf = async (path: string) => (await fileVersion(path))?.id;
const markdown = (batch: Batch) =>
  batch.issues.map(({ number }) => assessmentMarkdown(number, `Assessment from ${batch.pass.model}.`)).join("\n\n");

async function fixture(t: { after: (fn: () => Promise<void>) => void }, count = 3) {
  const dir = await mkdtemp(join(tmpdir(), "triage-checkpoint-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "report.md");
  const scope = { ...inventory, issues: inventory.issues.slice(0, count) };
  const local = { ...checkout, root: dir };
  const file = checkpointPath(dir, local.root);
  await writeFile(path, "old report\n");
  const state: Checkpoint = {
    version: 1,
    checkout: local,
    inventory: scope,
    passes: [...passes],
    expected: await versionOf(path),
    evidence: scope.issues.map(issue => issueEvidence.get(issue.number)!),
    progress: initialProgress(),
  };
  return {
    path,
    file,
    state,
    async load() {
      const loaded = await loadCheckpoint(file, local.root);
      assert.ok(loaded);
      return loaded;
    },
  };
}

function execute(
  path: string,
  file: string,
  state: Checkpoint,
  open: OpenConversation,
  signal = new AbortController().signal,
  update: () => void = () => {},
) {
  const { passes, inventory, checkout, evidence, progress, expected, batchSize, batchTimeoutMinutes } = state;
  return runWorkflow({
    stats: newRun(),
    passes,
    inventory,
    checkout,
    integration,
    issueEvidence: new Map(evidence.map(item => [item.number, item])),
    path,
    expected,
    progress,
    batchSize,
    batchTimeoutMinutes,
    open,
    signal,
    update,
    extension: "pi-openssl-triage 0.0.0-test",
    saveProgress: next => saveCheckpoint(file, { ...state, progress: next }),
  });
}

test("resumes after a failed batch without rerunning completed passes or sections, and allows regrouping", async t => {
  const { path, file, state, load } = await fixture(t, 5);
  const release = await lockCheckpoint(file);
  try {
    const opened: [string, number[]][] = [];
    const open: OpenConversation = batch => {
      assert.equal(batch.batchTimeoutMinutes, 10);
      const ids = batch.issues.map(issue => issue.number);
      opened.push([batch.pass.model, ids]);
      return {
        async prompt(text) {
          if (batch.pass.kind === "review") {
            assert.equal(batch.prior.size, 5);
            if (ids[0] === 12) throw new Error("Batch timed out after 10 minutes");
            if (text.startsWith("Independently fact-check")) return "A completed fact-check";
          }
          return markdown(batch);
        },
        dispose() {},
      };
    };
    state.batchSize = 2;
    state.batchTimeoutMinutes = 10;
    await assert.rejects(execute(path, file, state, open), /Batch timed out/);
    assert.equal(await readFile(path, "utf8"), "old report\n");
    assert.deepEqual(opened, [
      ["test/draft", [10, 11]],
      ["test/draft", [12, 13]],
      ["test/draft", [14]],
      ["test/review", [10, 11]],
      ["test/review", [12, 13]],
    ]);
    const saved = await load();
    assert.equal(saved.progress.passIndex, 1);
    assert.deepEqual(
      saved.progress.sections.map(([id]) => id),
      [10, 11],
    );
    assert.equal(saved.progress.memo, undefined);
    if (process.platform !== "win32") assert.equal((await lstat(file)).mode & 0o777, 0o600);

    assert.equal(saved.batchTimeoutMinutes, 10);
    saved.batchSize = 1;
    saved.batchTimeoutMinutes = undefined;
    saved.passes[1] = { ...saved.passes[1], model: "different/faster" };
    const resumed: number[][] = [];
    await execute(path, file, saved, batch => {
      resumed.push(batch.issues.map(issue => issue.number));
      assert.equal(batch.batchTimeoutMinutes, undefined);
      assert.equal(batch.pass.model, "different/faster");
      assert.match(batch.prior.get(10)!, /test\/draft/);
      return {
        async prompt(text) {
          return text.startsWith("Independently fact-check") ? "Rechecked" : markdown(batch);
        },
        dispose() {},
      };
    });
    assert.deepEqual(resumed, [[12], [13], [14]]);
    const report = await readFile(path, "utf8");
    assert.equal((report.match(/^- \*\*Summary:\*\* Assessment from test\/review/gm) ?? []).length, 2);
    assert.equal((report.match(/^- \*\*Summary:\*\* Assessment from different\/faster/gm) ?? []).length, 3);
    assert.equal((report.match(/^### Issue #\d+/gm) ?? []).length, 5);
  } finally {
    await release();
  }
});

test("saves a completed review memo before rewriting and reuses it after cancellation", async t => {
  const { path, file, state, load } = await fixture(t, 2);
  const release = await lockCheckpoint(file);
  try {
    const controller = new AbortController();
    await assert.rejects(
      execute(
        path,
        file,
        state,
        batch => ({
          async prompt(text) {
            if (batch.pass.kind === "draft") return markdown(batch);
            if (text.startsWith("Independently fact-check")) return "Memo: confirmed issue details";
            controller.abort();
            return "unfinished rewrite";
          },
          dispose() {},
        }),
        controller.signal,
      ),
      { name: "AbortError" },
    );
    const saved = await load();
    assert.deepEqual(saved.progress.memo, { issues: [10, 11], text: "Memo: confirmed issue details" });
    assert.equal(await readFile(path, "utf8"), "old report\n");
    let calls = 0;
    await execute(path, file, { ...saved, batchSize: 1 }, batch => ({
      async prompt(text) {
        calls++;
        assert.deepEqual(
          batch.issues.map(i => i.number),
          [10, 11],
        );
        assert.match(text, /Memo: confirmed issue details/);
        assert.match(text, /Full body for issue #10/);
        assert.doesNotMatch(text, /Independently fact-check/);
        return markdown(batch);
      },
      dispose() {},
    }));
    assert.equal(calls, 1);
    assert.doesNotMatch(await readFile(path, "utf8"), /Memo:/);
  } finally {
    await release();
  }
});

test("retains completed work if the report changes and recognizes an already-published report", async t => {
  const { path, file, state, load } = await fixture(t, 1);
  const release = await lockCheckpoint(file);
  try {
    await writeFile(path, "user edit\n");
    await assert.rejects(
      execute(path, file, state, batch => ({
        async prompt(text) {
          return text.startsWith("Independently fact-check") ? "Reviewed" : markdown(batch);
        },
        dispose() {},
      })),
      /changed during this run/,
    );
    const ready = await load();
    assert.equal(ready.progress.passIndex, ready.passes.length);
    assert.ok(ready.progress.reportDigest);
    assert.equal(await readFile(path, "utf8"), "user edit\n");
    const noModel = () => assert.fail("Publication should not make a model request");
    await execute(path, file, { ...ready, expected: await versionOf(path) }, noModel);
    const published = await versionOf(path);
    await execute(path, file, ready, noModel);
    assert.equal(await versionOf(path), published);
  } finally {
    await release();
  }
});

test("the report records its extension, pass models, and the usage of every attempt", async t => {
  const { path, file, state, load } = await fixture(t, 1);
  const release = await lockCheckpoint(file);
  try {
    // The first attempt drafts, then fails in the review after one more model response.
    await assert.rejects(
      execute(path, file, state, batch => ({
        async prompt() {
          batch.onUsage(usage);
          if (batch.pass.kind === "review") throw new Error("Provider unavailable");
          return markdown(batch);
        },
        dispose() {},
      })),
      /Provider unavailable/,
    );
    const failed = await load();
    assert.equal(failed.progress.usage?.messages, 2);
    // The resume switches the review model, as if the replaced one had produced part of the pass.
    const passes = [failed.passes[0], switchPassModel(failed.passes[1], "test/other", "low", true)];
    await execute(path, file, { ...failed, passes }, batch => ({
      async prompt(text) {
        batch.onUsage(usage);
        return text.startsWith("Independently fact-check") ? "Memo" : markdown(batch);
      },
      dispose() {},
    }));
    const report = await readFile(path, "utf8");
    assert.match(report, /^- \*\*Generated:\*\* \d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ by pi-openssl-triage 0\.0\.0-test$/m);
    assert.match(
      report,
      /^- \*\*Passes:\*\* 1\.1 draft: test\/draft · thinking off; 2\.1 review: test\/other · thinking low \(earlier batches: test\/review · thinking off\)$/m,
    );
    assert.match(report, /^- \*\*Model usage:\*\* 4 model responses · 120 tokens · \$0\.0400 reported$/m);
  } finally {
    await release();
  }
});

test("a checkpoint keeps the issues its run skipped as already triaged, and rejects an inconsistent list", async t => {
  const { file, state, load } = await fixture(t, 2);
  const release = await lockCheckpoint(file);
  try {
    const triaged = (number: number, labels = ["triaged: bug"]) => ({
      number,
      title: `Triaged ${number}`,
      state: "OPEN" as const,
      createdAt: "2025-12-18T00:00:00Z",
      labels,
    });
    const skipping = {
      ...state,
      inventory: {
        ...state.inventory,
        skipped: [triaged(12), triaged(14, ["triaged: question", "Triaged: Documentation"])],
      },
    };
    await saveCheckpoint(file, skipping);
    assert.deepEqual(await load(), skipping);
    await saveCheckpoint(file, { ...state, inventory: { ...state.inventory, skipped: [] } });
    assert.deepEqual((await load()).inventory.skipped, []);
    // Assessed (#10 and #11), unordered, repeated or out of range; no triage label; a malformed entry or list.
    for (const skipped of [
      [triaged(11)],
      [triaged(14), triaged(12)],
      [triaged(12), triaged(12)],
      [triaged(19)],
      [triaged(9)],
      [triaged(12, [])],
      [triaged(12, ["issue: bug report"])],
      [triaged(12, ["triaged: bug", "resolved: fixed"])],
      [{ ...triaged(12), state: "open" }],
      [{ ...triaged(12), labels: "triaged: bug" }],
      {},
    ]) {
      await writeFile(file, JSON.stringify({ ...state, inventory: { ...state.inventory, skipped } }));
      await assert.rejects(load(), /Invalid or incompatible checkpoint/);
    }
  } finally {
    await release();
  }
});

test("a checkpoint made under a higher issue limit loads whatever the limit is now", async t => {
  const { file, state, load } = await fixture(t, 1);
  const release = await lockCheckpoint(file);
  try {
    const issues = Array.from({ length: 500 }, (_, i) => ({
      number: 1_000 + i,
      title: `Issue ${1_000 + i}`,
      state: "OPEN" as const,
      createdAt: "2025-12-18T00:00:00Z",
    }));
    const large = { ...state, inventory: { ...state.inventory, start: 1_000, end: 1_499, issues }, evidence: [] };
    await saveCheckpoint(file, large);
    assert.equal((await load()).inventory.issues.length, 500);
  } finally {
    await release();
  }
});

test("locks checkpoint updates and rejects invalid coverage without deleting the checkpoint", async t => {
  const { file, state, load } = await fixture(t, 2);
  const release = await lockCheckpoint(file);
  try {
    await assert.rejects(lockCheckpoint(file), /already locked/);
    await saveCheckpoint(file, state);
    assert.deepEqual(await load(), state);
    const invalid = {
      ...state,
      progress: { ...initialProgress(), sections: [[11, assessmentMarkdown(11, "Wrong issue order.")]] },
    };
    const raw = JSON.stringify(invalid);
    await writeFile(file, raw);
    await assert.rejects(load(), /Invalid or incompatible checkpoint/);
    assert.equal(await readFile(file, "utf8"), raw);
    const spent = { usd: 0.01, messages: 1, tokens: 30, priced: 1, estimated: 0, unpriced: 0 };
    for (const bad of [
      { ...state, progress: { ...initialProgress(), usage: { ...spent, usd: -1 } } },
      { ...state, checkout: { ...state.checkout, integrationFrom: "<img src=x>" } },
      { ...state, progress: { ...initialProgress(), usage: { ...spent, messages: 1.5 } } },
      {
        ...state,
        passes: [state.passes[0], { ...state.passes[1], earlier: [{ model: "no-provider", thinkingLevel: "off" }] }],
      },
      { ...state, passes: [state.passes[0], { ...state.passes[1], earlier: [] }] },
      { ...state, passes: [state.passes[0], { ...state.passes[1], step: 1, repeat: 2 }] },
      {
        ...state,
        evidence: [...state.evidence],
        progress: { ...initialProgress(), sections: [[10, "## #10\n\nAn unstructured section."]] },
      },
    ]) {
      await writeFile(file, JSON.stringify(bad));
      await assert.rejects(load(), /Invalid or incompatible checkpoint/);
    }
    await saveCheckpoint(file, {
      ...state,
      checkout: { ...state.checkout, integrationFrom: "amcrypto-jp/openssl" },
      progress: { ...initialProgress(), usage: spent },
    });
    assert.deepEqual((await load()).progress.usage, spent);
    assert.equal((await load()).checkout.integrationFrom, "amcrypto-jp/openssl");
    assert.notEqual(
      checkpointPath(state.checkout.root, state.checkout.root),
      checkpointPath(state.checkout.root, `${state.checkout.root}-other`),
    );
  } finally {
    await release();
  }
  await (
    await lockCheckpoint(file)
  )();
});

test("an interrupted correction and a repeated unsupported closure retain the reason for resume", async t => {
  const { path, file, state, load } = await fixture(t, 1);
  state.passes = state.passes.slice(0, 1);
  const bad = assessmentMarkdown(10, "Closure suggested.", { Disposition: "Addressed" });
  let prompts = 0;
  await assert.rejects(
    execute(path, file, state, () => ({
      async prompt() {
        if (++prompts === 2) throw new Error("correction interrupted");
        return bad;
      },
      dispose() {},
    })),
    /correction interrupted/,
  );
  const interrupted = await load();
  assert.deepEqual(interrupted.progress.sections, []);
  assert.match(interrupted.progress.verification![0][1][0], /issue #10.*Addressed.*cites no related/);
  await assert.rejects(
    execute(path, file, interrupted, () => ({
      async prompt() {
        return bad;
      },
      dispose() {},
    })),
    /Verification requires another assessment/,
  );
  assert.equal((await load()).progress.passIndex, 0);
  assert.equal(await readFile(path, "utf8"), "old report\n");
  await execute(path, file, await load(), () => ({
    async prompt() {
      return assessmentMarkdown(10, "Follow up.");
    },
    dispose() {},
  }));
  assert.deepEqual((await load()).progress.verification, []);
  assert.doesNotMatch(await readFile(path, "utf8"), /Unresolved verification/);
});

test("a private handoff survives a failed correction and a fresh conversation", async t => {
  const { path, file, state, load } = await fixture(t, 1);
  state.passes = state.passes.slice(0, 1);
  const referral = assessmentMarkdown(10, "Handoff needed.", {
    Disposition: "Private security referral",
    Priority: "No action",
    References: "#999",
  });
  const ordinary = assessmentMarkdown(10, "Close routinely.");
  let turns = 0;
  await assert.rejects(
    execute(path, file, state, () => ({
      async prompt() {
        return ++turns === 1 ? referral : ordinary;
      },
      dispose() {},
    })),
    /retain its private security handoff/,
  );
  const saved = await load();
  assert.deepEqual(saved.progress.referrals, [10]);
  assert.equal(await readFile(path, "utf8"), "old report\n");
  await execute(path, file, saved, () => ({
    async prompt(prompt) {
      assert.match(prompt, /Keep the private security handoff for #10/);
      return referral.replace("No action", "Review");
    },
    dispose() {},
  }));
  const report = await readFile(path, "utf8");
  assert.match(report, /Private security referrals/);
  assert.doesNotMatch(report, /#999|issues\/999|### No action/);
});

test("unresolved ordinary verification accompanies its issue across resume and publication", async t => {
  const { path, file, state, load } = await fixture(t, 2);
  state.passes = state.passes.slice(0, 1);
  state.batchSize = 1;
  const bad = assessmentMarkdown(10, "The previous draft left scope open.");
  await assert.rejects(
    execute(path, file, state, batch => ({
      async prompt() {
        if (batch.issues[0].number === 11) throw new Error("second batch interrupted");
        return bad;
      },
      dispose() {},
    })),
    /second batch interrupted/,
  );
  const saved = await load();
  assert.deepEqual(
    saved.progress.sections.map(([id]) => id),
    [10],
  );
  assert.deepEqual(
    saved.progress.verification?.map(([id]) => id),
    [10],
  );
  await execute(path, file, saved, batch => ({
    async prompt() {
      return markdown(batch);
    },
    dispose() {},
  }));
  const report = await readFile(path, "utf8");
  assert.match(report, /Unresolved verification\*\* — see \[#10\]/);
  const details = report.split("### Issue #10")[1].split("### Issue #11");
  assert.match(details[0], /> \*\*Unresolved verification\*\*/);
  assert.doesNotMatch(details[1], /> \*\*Unresolved verification\*\*/);
});

test("legacy completed private sections normalize references and re-open unsupported closures before publication", async t => {
  const { path, file, state, load } = await fixture(t, 2);
  state.passes = state.passes.slice(0, 1);
  const privateSection = assessmentMarkdown(10, "Refer privately.", {
    Disposition: "Private security referral",
    "Related issues and PRs": "Deferred for private review",
    References: "Related #999",
  });
  const unsupported = assessmentMarkdown(11, "Closure proposed.", { Disposition: "Likely duplicate" });
  state.progress = {
    passIndex: 1,
    prior: [
      [10, privateSection],
      [11, unsupported],
    ],
    sections: [],
  };
  await saveCheckpoint(file, state);
  const old = await load();
  assert.doesNotMatch(old.progress.prior[0][1], /#999/);
  await execute(path, file, old, batch => ({
    async prompt() {
      assert.deepEqual(
        batch.issues.map(i => i.number),
        [11],
      );
      return markdown(batch);
    },
    dispose() {},
  }));
  const report = await readFile(path, "utf8");
  assert.doesNotMatch(report, /#999|Closure proposed/);
  assert.match(report, /Issue #10/);
});
