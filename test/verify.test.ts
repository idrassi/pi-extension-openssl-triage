// Copyright 2026 Mounir IDRASSI
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { parseAssessments } from "../src/assessment.ts";
import { integrationLookup, type IntegrationLookup, type PrIntegration } from "../src/integration.ts";
import { formatReport } from "../src/report.ts";
import { inspectCheckout, sourceRead } from "../src/source.ts";
import { verifyAssessments } from "../src/verify.ts";
import { assessmentMarkdown, checkout, inventory } from "./fixtures.ts";

const signal = new AbortController().signal;
const REPO = "https://github.com/openssl/openssl";

function lookupWith(
  prs: Map<number, PrIntegration>,
  commits: Map<string, { in_checkout: boolean }> = new Map(),
): IntegrationLookup {
  return {
    prs: async () => new Map(),
    commits: async shas => new Map(shas.map(sha => [sha, commits.get(sha) ?? { in_checkout: false }])),
    baseline: async () => ({ fetched: true, compared: true, gaps: [] }),
    observedPrs: () => prs,
  };
}

test("verifyAssessments catches contract and policy violations", async () => {
  const issues = inventory.issues.slice(0, 4);
  const sections = parseAssessments(
    [
      assessmentMarkdown(10, "Duplicate without citation.", {
        Disposition: "Likely duplicate",
        "Related issues and PRs": "No match recorded.",
      }),
      assessmentMarkdown(11, "Leaks review provenance.", {
        "Validity and impact": "The previous draft missed a branch check; confirmed on inspection.",
      }),
      assessmentMarkdown(12, "Private referral with No action and source leak.", {
        Disposition: "Private security referral",
        Priority: "No action",
        References: `${REPO}/issues/12; ${REPO}/pull/999; \`ssl/ssl_lib.c:10\``,
      }),
      assessmentMarkdown(13, "Clean ordinary assessment.", {
        Disposition: "Addressed",
        "Related issues and PRs": `Fixed by ${REPO}/pull/500 (integrated on master).`,
      }),
    ].join("\n\n"),
    issues,
  );
  const findings = await verifyAssessments(sections, { checkout, signal });
  assert.ok(findings.some(f => /issue #10 has Disposition "Likely duplicate" but cites no related/.test(f)));
  assert.ok(findings.some(f => /issue #11 mentions prior drafts, review memos, or passes/.test(f)));
  assert.ok(findings.some(f => /issue #12 is a "Private security referral" but has Priority "No action"/.test(f)));
  assert.doesNotMatch(sections.get(12)!, /pull\/999|ssl_lib/);
  assert.ok(!findings.some(f => /#13/.test(f)));
});

test("verifyAssessments catches PR integration contradictions, unnoted reverts, and unverified branch claims", async () => {
  const issues = inventory.issues.slice(0, 3);
  const observed = new Map<number, PrIntegration>([
    [501, { status: "not integrated", note: "The PR is open." }],
    [
      502,
      {
        status: "integrated",
        branches: ["master", "openssl-3.5"],
        releases: ["openssl-3.5.0"],
        reverted_on: ["master"],
        reverted_in: ["openssl-4.0.0"],
      },
    ],
    [
      503,
      {
        status: "integrated",
        branches: ["master"],
        unverified_branches: ["openssl-3.5"],
      },
    ],
  ]);
  const sections = parseAssessments(
    [
      assessmentMarkdown(10, "False integration claim.", {
        Disposition: "Addressed",
        "Related issues and PRs": `Fixed by PR #501 (integrated on master).`,
      }),
      assessmentMarkdown(11, "Missing revert mention.", {
        Disposition: "Addressed",
        "Related issues and PRs": `Addressed by ${REPO}/pull/502 on master and openssl-3.5.`,
      }),
      assessmentMarkdown(12, "Claims absence on unverified branch.", {
        "Related issues and PRs": `PR #503 integrated on master; not backported to openssl-3.5.`,
      }),
    ].join("\n\n"),
    issues,
  );
  const findings = await verifyAssessments(sections, {
    checkout,
    integration: lookupWith(observed),
    signal,
  });
  assert.deepEqual(findings, [
    'issue #10 has Disposition "Addressed" but its cited PRs do not establish an effective integrated change',
    'issue #10 describes PR #501 as integrated, but local integration status is "not integrated"',
    "issue #11 cites PR #502 without noting that it was reverted on master",
    "issue #12 claims PR #503 is absent from openssl-3.5, which is in unverified_branches",
  ]);

  // Properly qualified sections produce no findings.
  const clean = parseAssessments(
    [
      assessmentMarkdown(10, "Open PR.", {
        "Related issues and PRs": "PR #501 is open and not integrated.",
      }),
      assessmentMarkdown(11, "Reverted on master.", {
        "Related issues and PRs": `${REPO}/pull/502 landed on openssl-3.5 but was later reverted on master.`,
      }),
      assessmentMarkdown(12, "Unverified branch noted.", {
        "Related issues and PRs": "PR #503 landed on master; openssl-3.5 integration is unverified in this checkout.",
      }),
    ].join("\n\n"),
    issues,
  );
  assert.deepEqual(await verifyAssessments(clean, { checkout, integration: lookupWith(observed), signal }), []);
});

test("verifyAssessments grounds commit SHAs and source path:line citations against the real checkout", async t => {
  const root = await mkdtemp(join(tmpdir(), "triage-verify-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe", encoding: "utf8" }).trim();
  git("init", "-q");
  git("remote", "add", "origin", "https://github.com/openssl/openssl.git");
  await mkdir(dirname(join(root, "ssl/ssl_lib.c")), { recursive: true });
  await writeFile(join(root, "ssl/ssl_lib.c"), "line1\nline2\nline3\n");
  git("add", "-A");
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-qm",
    "Fix\n\nMerged-from: https://github.com/openssl/openssl/pull/700",
  );
  const realSha = git("rev-parse", "HEAD");
  git("update-ref", "refs/remotes/origin/master", realSha);
  const fakeSha = "f".repeat(40);
  const realCheckout = await inspectCheckout(root, signal);
  const lookup = integrationLookup(realCheckout);

  const issues = inventory.issues.slice(0, 2);
  const bad = parseAssessments(
    [
      assessmentMarkdown(10, "Bad commit and out-of-range line.", {
        "Related issues and PRs": `See ${REPO}/commit/${fakeSha} and ${REPO}/commit/${realSha}.`,
        References: `\`ssl/ssl_lib.c:1-50\`; \`ssl/nonexistent.c:5\`; \`ssl/ssl_lib.c:10-5\``,
      }),
      assessmentMarkdown(11, "Good citations.", {
        "Related issues and PRs": `Integrated in ${REPO}/commit/${realSha}.`,
        References: `${REPO}/commit/${realSha}; \`ssl/ssl_lib.c:1-3\``,
      }),
    ].join("\n\n"),
    issues,
  );
  const findings = await verifyAssessments(bad, { checkout: realCheckout, integration: lookup, signal });
  assert.deepEqual(findings, [
    `commit ${fakeSha.slice(0, 12)} cited by #10 does not exist in this checkout (verify the SHA or remove the unverified commit URL)`,
    "source citation `ssl/ssl_lib.c:1-50` in #10 exceeds the line count of `ssl/ssl_lib.c` at pinned HEAD (3 lines)",
    "source path `ssl/nonexistent.c` cited by #10 is unavailable as an approved text file at pinned HEAD",
    "invalid source line range `ssl/ssl_lib.c:10-5` cited by #10",
  ]);

  // All valid citations pass cleanly.
  const good = parseAssessments(
    assessmentMarkdown(11, "Good citations.", {
      "Related issues and PRs": `Integrated in ${REPO}/commit/${realSha}.`,
      References: `${REPO}/commit/${realSha}; \`ssl/ssl_lib.c:1-3\``,
    }),
    [issues[1]],
  );
  assert.deepEqual(await verifyAssessments(good, { checkout: realCheckout, integration: lookup, signal }), []);
});

test("binds integration, release, revert and uncertainty claims to the individual PR", async () => {
  const observed = new Map<number, PrIntegration>([
    [501, { status: "not integrated" }],
    [502, { status: "integrated", branches: ["master"], releases: [] }],
    [503, { status: "integrated", branches: ["master"], reverted_on: ["master"] }],
    [504, { status: "integrated", branches: ["master"], reverted_on: ["master"] }],
    [505, { status: "feature branch only", feature_branches: ["feature/abc"] }],
  ]);
  const check = (text: string) =>
    verifyAssessments(
      parseAssessments(
        assessmentMarkdown(10, "Triage.", {
          "Related issues and PRs": text,
        }),
        [inventory.issues[0]],
      ),
      { checkout, integration: lookupWith(observed), signal },
    );
  assert.deepEqual(
    await check("PR #501 was superseded. PR #502 landed on master. A GitHub review comment explains the change."),
    [],
  );
  assert.deepEqual(await check("PR #502 landed on master for a bug reported on 3.5.0."), []);
  assert.deepEqual(await check("PR #501 was superseded by PR #502, which landed on master."), []);
  assert.deepEqual(await check("PR #502 landed on master and PR #505 landed on feature/abc."), []);
  assert.match(
    (await check("PR #502 landed on master and was released in openssl-3.5.0.")).join(" "),
    /#502.*openssl-3.5.0/,
  );
  assert.match((await check("PR #505 landed on master.")).join(" "), /#505.*master/);
  const mixed = await check("PR #503 landed on master. PR #504 was reverted on master.");
  assert.equal(mixed.length, 1);
  assert.match(mixed[0], /PR #503.*reverted on master/);
  assert.deepEqual(await check("PR #503 landed on master but was reverted on master. PR #502 landed on master."), []);
});

test("checks and indexes each source citation at its own immutable revision", async t => {
  const root = await mkdtemp(join(tmpdir(), "triage-citation-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe", encoding: "utf8" }).trim();
  git("init", "-q");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.invalid");
  git("config", "commit.gpgsign", "false");
  git("remote", "add", "origin", "https://github.com/openssl/openssl.git");
  await writeFile(join(root, "file.c"), "one\ntwo\nthree\n");
  await writeFile(join(root, "empty.c"), "");
  git("add", ".");
  git("commit", "-qm", "Release");
  const release = git("rev-parse", "HEAD");
  await writeFile(join(root, "file.c"), "one\n");
  git("commit", "-qam", "Shorten file");
  const pinned = await inspectCheckout(root, signal);
  const source = { ...pinned, sourceRefs: async () => new Map([["openssl-3.5", release]]) };
  const read = await sourceRead(source, "file.c", 2, 2, signal, undefined, { ref: "openssl-3.5" });
  const citation = `\`${release}:file.c:2-3\``;
  assert.ok(read.includes(citation));
  const sections = parseAssessments(
    assessmentMarkdown(10, "Revision comparison.", { References: `${citation}, \`file.c:2-3\`, \`empty.c:1\`` }),
    [inventory.issues[0]],
  );
  const warnings = await verifyAssessments(sections, { checkout: source, signal });
  assert.equal(warnings.length, 2);
  assert.match(warnings[0], /at pinned HEAD \(1 lines?\)/);
  assert.match(warnings[1], /0 lines/);
  const report = formatReport({ ...inventory, issues: inventory.issues.slice(0, 1) }, pinned, sections);
  assert.ok(report.includes("### Source and documentation by commit\n\n- " + citation));
  assert.ok(report.includes("### Pinned source and documentation\n\n- `file.c:2-3`"));
});

test("checks explicit PRs after a resume and rejects a mutable revision in a source citation", async () => {
  const requested: number[] = [];
  const lookup: IntegrationLookup = {
    ...lookupWith(new Map()),
    async prs(items) {
      requested.push(...items.map(item => Number(item.number)));
      return new Map([[630, { status: "integrated", branches: ["master"], reverted_on: ["master"] }]]);
    },
  };
  const assessment = parseAssessments(
    assessmentMarkdown(10, "Closure suggested.", {
      Disposition: "Addressed",
      "Related issues and PRs": "PR #630 landed on master but was subsequently reverted on master.",
      References: "`openssl-3.5:file.c:5`",
    }),
    [inventory.issues[0]],
  );
  const warnings = await verifyAssessments(assessment, { checkout, integration: lookup, signal });
  assert.deepEqual(requested, [630]);
  assert.ok(warnings.some(w => w.includes("do not establish an effective integrated change")));
  assert.ok(warnings.some(w => w.includes("without a full commit ID")));
});
