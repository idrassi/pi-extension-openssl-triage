// Copyright 2026 Mounir IDRASSI
// SPDX-License-Identifier: Apache-2.0

import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { baselineText, briefIntegration, earliestReleases, integrationLookup } from "../src/integration.ts";
import { command, type Command } from "../src/transport.ts";

const signal = new AbortController().signal;
const pr = (n: number) => `https://github.com/openssl/openssl/pull/${n}`;
const commitUrl = (sha: string) => `https://github.com/openssl/openssl/commit/${sha}`;

async function repository(t: { after: (fn: () => Promise<void>) => void }) {
  const root = await mkdtemp(join(tmpdir(), "triage-integration-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (args: string[], options: { input?: string; date?: string } = {}) =>
    execFileSync("git", args, {
      cwd: root,
      input: options.input ?? "",
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.invalid",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.invalid",
        ...(options.date ? { GIT_AUTHOR_DATE: options.date, GIT_COMMITTER_DATE: options.date } : {}),
      },
    }).trim();
  git(["init", "-q"]);
  const tree = git(["mktree"]);
  const commit = (message: string, date: string, ...parents: string[]) =>
    git(["commit-tree", tree, ...parents.flatMap(parent => ["-p", parent]), "-m", message], { date });
  return { root, git, commit };
}

test("finds integration commits by their Merged-from trailers on public branches only", async t => {
  const { root, git, commit } = await repository(t);
  git(["remote", "add", "origin", "https://github.com/openssl/openssl.git"]);
  git(["remote", "add", "fork", "git@github.com:someone/openssl.git"]);
  const base = commit("Initial", "2025-01-01T00:00:00Z");
  const c100 = commit(`Fix A\n\nReviewed-by: Someone\nMerged-from: ${pr(100)}`, "2025-02-01T00:00:00Z", base);
  const c200 = commit(`Fix B\n\nReviewed-by: Someone\n(Merged from ${pr(200)})`, "2025-02-02T00:00:00Z", c100);
  const c1000 = commit(`Fix C\n\nMerged-from: ${pr(1000)}`, "2025-02-03T00:00:00Z", c200);
  const mention = commit(
    `Follow-up\n\nThis follows the approach proposed in #300.\n\nMerged-from: ${pr(301)}`,
    "2025-03-01T00:00:00Z",
    c1000,
  );
  const backport = commit(`Fix C\n\nMerged-from: ${pr(1000)}`, "2025-02-10T00:00:00Z", c200);
  const feature = commit(`Feature work\n\nMerged-from: ${pr(500)}`, "2025-02-05T00:00:00Z", base);
  const forked = commit(`Fork only\n\nMerged-from: ${pr(600)}`, "2025-02-06T00:00:00Z", base);
  const staged = commit(`Staged\n\nMerged-from: ${pr(700)}`, "2025-04-01T00:00:00Z", base);
  for (const [ref, sha] of Object.entries({
    "refs/remotes/origin/master": mention,
    "refs/remotes/origin/openssl-3.6": backport,
    "refs/remotes/origin/feature/x": feature,
    "refs/remotes/origin/pr-700": staged,
    "refs/remotes/fork/master": forked,
    "refs/tags/openssl-3.6.0-alpha1": c200,
    "refs/tags/openssl-3.6.0": backport,
  }))
    git(["update-ref", ref, sha]);

  let logs = 0;
  const advertised = upstream({
    master: mention,
    "openssl-3.6": backport,
    "feature/x": feature,
    "refs/tags/openssl-3.6.0-alpha1": c200,
    "refs/tags/openssl-3.6.0": backport,
  });
  const counting: Command = async (bin, args, options) => {
    if (args[0] === "log" && args[1] === "-E") logs++;
    return advertised(bin, args, options);
  };
  const lookup = integrationLookup({ root }, counting, { upstream: true });
  const closed = (number: number, closed_at = "2025-01-15T00:00:00Z") => ({ number, state: "closed", closed_at });
  const facts = await lookup.prs(
    [
      closed(100),
      closed(200),
      closed(1000),
      closed(10),
      closed(500),
      closed(600),
      closed(700),
      closed(300),
      closed(400, "2025-03-05T00:00:00Z"),
      { number: 800, state: "open", closed_at: null },
    ],
    signal,
  );
  assert.deepEqual(facts.get(100), {
    status: "integrated",
    branches: ["master", "openssl-3.6"],
    releases: ["openssl-3.6.0"],
    commits: [commitUrl(c100)],
    commit_count: 1,
  });
  assert.deepEqual(facts.get(200), {
    status: "integrated",
    branches: ["master", "openssl-3.6"],
    releases: ["openssl-3.6.0"],
    commits: [commitUrl(c200)],
    commit_count: 1,
  });
  // The master commit and its backport are both found; neither matches #10's prefix.
  assert.equal(facts.get(1000)?.commit_count, 2);
  assert.deepEqual(facts.get(1000)?.branches, ["master", "openssl-3.6"]);
  assert.equal(facts.get(10)?.status, "not integrated");
  assert.deepEqual(facts.get(500), {
    status: "feature branch only",
    feature_branches: ["feature/x"],
    commits: [commitUrl(feature)],
    commit_count: 1,
    note: "Only on feature branches, not on master or a release branch.",
  });
  // A fork's branches and the public repository's PR staging branches are not integration evidence.
  assert.equal(facts.get(600)?.status, "not integrated");
  assert.equal(facts.get(700)?.status, "not integrated");
  assert.match(facts.get(300)?.note ?? "", /may have been superseded \(see pr-timeline\)/);
  assert.equal(facts.get(400)?.status, "not integrated");
  assert.deepEqual(facts.get(800), { status: "not integrated", note: "The PR is open." });
  assert.equal(logs, 1);

  // Cached for the run: another read of the same PR does not walk the history again.
  assert.equal((await lookup.prs([closed(100)], signal)).get(100)?.status, "integrated");
  assert.equal(logs, 1);

  const commits = await lookup.commits([mention, backport, forked, "f".repeat(40), "not a sha"], signal);
  assert.deepEqual(commits.get(mention), { in_checkout: true, integrates_prs: [301], branches: ["master"] });
  assert.deepEqual(commits.get(backport), {
    in_checkout: true,
    integrates_prs: [1000],
    branches: ["openssl-3.6"],
    releases: ["openssl-3.6.0"],
  });
  assert.deepEqual(commits.get(forked), { in_checkout: true, in_scope: false });
  assert.deepEqual(commits.get("f".repeat(40)), { in_checkout: false });
  assert.equal(commits.size, 4);
});

test("uses one fork's fetched branches when the checkout has no openssl/openssl remote", async t => {
  const { root, git, commit } = await repository(t);
  git(["remote", "add", "fork", "git@github.com:someone/openssl.git"]);
  // A second fork is a different repository, so its branches are not mixed into the evidence.
  git(["remote", "add", "other", "git@github.com:elsewhere/openssl.git"]);
  const fix = commit(`Fix\n\nMerged-from: ${pr(100)}`, "2025-02-01T00:00:00Z");
  const elsewhere = commit(`Other\n\nMerged-from: ${pr(200)}`, "2025-02-02T00:00:00Z");
  git(["update-ref", "refs/remotes/fork/master", fix]);
  git(["update-ref", "refs/remotes/other/master", elsewhere]);
  const facts = await integrationLookup({ root }, upstream({ master: fix }), { upstream: true }).prs(
    [
      { number: 100, state: "closed", closed_at: "2025-01-15T00:00:00Z" },
      { number: 200, state: "closed", closed_at: "2025-01-15T00:00:00Z" },
    ],
    signal,
  );
  assert.deepEqual(facts.get(100), {
    status: "integrated",
    branches: ["master"],
    releases: [],
    commits: [commitUrl(fix)],
    commit_count: 1,
    note: "No verified fetched release tag was found for this change.",
  });
  assert.equal(facts.get(200)?.status, "not integrated");
});

test("reports integration as unknown without fetched OpenSSL branches or when Git fails", async t => {
  const { root, git, commit } = await repository(t);
  git(["remote", "add", "fork", "git@github.com:someone/openssl.git"]);
  const none = await integrationLookup({ root }).prs([{ number: 100, state: "closed" }], signal);
  assert.equal(none.get(100)?.status, "unknown");
  assert.match(none.get(100)?.note ?? "", /no verified OpenSSL branch or release tips/);
  // A fork's fetched branch needs an independently verified upstream tip.
  git(["update-ref", "refs/remotes/fork/master", commit(`Fix\n\nMerged-from: ${pr(100)}`, "2025-02-01T00:00:00Z")]);
  assert.equal(
    (await integrationLookup({ root }).prs([{ number: 100, state: "closed" }], signal)).get(100)?.status,
    "unknown",
  );
  git(["remote", "add", "origin", "https://github.com/openssl/openssl"]);
  git(["update-ref", "refs/remotes/origin/master", commit("Initial", "2025-01-01T00:00:00Z")]);
  const api = upstream({ master: git(["rev-parse", "refs/remotes/origin/master"]) });
  const failing: Command = async (bin, args, options) =>
    args[0] === "log" ? { stdout: "", stderr: "fatal", code: 128 } : api(bin, args, options);
  const failed = await integrationLookup({ root }, failing, { upstream: true }).prs(
    [{ number: 100, state: "closed" }],
    signal,
  );
  assert.deepEqual(failed.get(100), {
    status: "unknown",
    note: "The local integration lookup failed; treat integration as unverified.",
    refs_current_to: "2025-01-01",
  });
});

test("search hits get a short form with one citable commit and only an explanatory note", () => {
  const commits = [commitUrl("a".repeat(40)), commitUrl("b".repeat(40))];
  assert.deepEqual(
    briefIntegration({
      status: "integrated",
      branches: ["master"],
      releases: [],
      commits,
      commit_count: 2,
      refs_current_to: "2026-11-27",
      note: "No verified fetched release tag was found for this change.",
    }),
    { status: "integrated", branches: ["master"], releases: [], commit: commits[0] },
  );
  assert.deepEqual(
    briefIntegration({ status: "not integrated", refs_current_to: "2026-11-27", note: "The PR is open." }),
    { status: "not integrated" },
  );
  assert.deepEqual(briefIntegration({ status: "unknown", note: "Fetch first." }), {
    status: "unknown",
    note: "Fetch first.",
  });
});

test("reports the earliest release of each series, preferring final releases", () => {
  assert.deepEqual(
    earliestReleases([
      "openssl-3.6.0-alpha1",
      "openssl-3.6.1",
      "openssl-3.6.0",
      "openssl-4.0.0-beta1",
      "OpenSSL_1_1_1w",
      "OpenSSL_1_1_1a",
      "OpenSSL_1_1_1-pre9",
      "OpenSSL_1_1_1",
      "OpenSSL_1_0_2za",
      "OpenSSL_1_0_2z",
      "OpenSSL_1_0_2-pre-auto-reformat",
      "openssl-3.6.0-rc",
      "random",
    ]),
    ["OpenSSL_1_0_2z", "OpenSSL_1_1_1", "openssl-3.6.0", "openssl-4.0.0-beta1 (pre-release)"],
  );
});

// A command that answers `git ls-remote` with the given openssl/openssl heads, recording how it was run.
function upstream(
  heads: Record<string, string> | "fail",
  calls: { args: string[]; env?: Record<string, string> }[] = [],
): Command {
  return async (bin, args, options) => {
    if (args[0] !== "ls-remote") return command(bin, args, options);
    calls.push({ args, env: options?.env });
    if (heads === "fail") return { stdout: "", stderr: "fatal: unable to access", code: 128 };
    return {
      stdout: Object.entries(heads)
        .map(([name, sha]) => `${sha}\t${name.startsWith("refs/") ? name : "refs/heads/" + name}\n`)
        .join(""),
      stderr: "",
      code: 0,
    };
  };
}

test("compares the branches with openssl/openssl, and reports those it could not check as unverified, never as absent", async t => {
  const { root, git, commit } = await repository(t);
  git(["remote", "add", "origin", "https://github.com/openssl/openssl.git"]);
  const base = commit("Initial", "2025-01-01T00:00:00Z");
  const fix = commit(`Fix A\n\nMerged-from: ${pr(100)}`, "2025-02-01T00:00:00Z", base);
  const master = commit("Later work", "2025-06-01T00:00:00Z", fix);
  const backport = commit(`Fix A\n\nMerged-from: ${pr(100)}`, "2025-02-02T00:00:00Z", base);
  const stale = commit("3.6 work", "2025-03-01T00:00:00Z", backport);
  const forkOnly = commit(`Fork work\n\nMerged-from: ${pr(600)}`, "2025-02-05T00:00:00Z", base);
  for (const [ref, sha] of Object.entries({
    "refs/remotes/origin/master": master,
    "refs/remotes/origin/openssl-3.6": stale,
    "refs/tags/openssl-3.6.1": stale,
    "refs/remotes/origin/feature/fork-only": forkOnly,
    // The 1.0.2 series' last release, long before these PRs.
    "refs/tags/OpenSSL_1_0_2u": commit("Release 1.0.2u", "2019-12-20T00:00:00Z"),
  }))
    git(["update-ref", ref, sha]);
  // openssl/openssl has moved 3.6 on, has a 4.1 and an old 1.0.2 branch this checkout lacks, and no feature/fork-only.
  const heads = {
    master,
    "refs/tags/openssl-3.6.1": stale,
    "refs/tags/OpenSSL_1_0_2u": git(["rev-parse", "OpenSSL_1_0_2u"]),
    "openssl-3.6": "e".repeat(40),
    "openssl-4.1": "d".repeat(40),
    "OpenSSL_1_0_2-stable": "c".repeat(40),
    "feature/x": "b".repeat(40),
  };
  const calls: { args: string[]; env?: Record<string, string> }[] = [];
  const lookup = integrationLookup({ root }, upstream(heads, calls), { upstream: true });
  const closed = (number: number, closed_at: string) => ({ number, state: "closed", closed_at });
  const facts = await lookup.prs(
    [
      closed(100, "2025-02-01T00:00:00Z"),
      closed(200, "2025-02-15T00:00:00Z"),
      closed(300, "2025-04-01T00:00:00Z"),
      closed(600, "2025-02-05T00:00:00Z"),
    ],
    signal,
  );
  // Found on master and 3.6; 4.1 could not be checked. The dormant 1.0.2 series does not matter for a 2025 PR.
  assert.equal(facts.get(100)?.status, "integrated");
  assert.deepEqual(facts.get(100)?.branches, ["master", "openssl-3.6"]);
  assert.deepEqual(facts.get(100)?.unverified_branches, ["openssl-4.1"]);
  assert.equal(facts.get(100)?.refs_current_to, undefined);
  // Not on the checked branches, so unknown rather than "not integrated". 3.6's copy holds what was pushed
  // before its last commit, so it counts as checked only for a PR closed before then.
  assert.equal(facts.get(200)?.status, "unknown");
  assert.deepEqual(facts.get(200)?.unverified_branches, ["openssl-4.1"]);
  assert.match(facts.get(200)?.note ?? "", /could not check openssl-4\.1\.$/);
  assert.deepEqual(facts.get(300)?.unverified_branches, ["openssl-4.1", "openssl-3.6"]);
  // A branch openssl/openssl does not have is no evidence.
  assert.equal(facts.get(600)?.status, "unknown");
  assert.equal(facts.get(600)?.feature_branches, undefined);
  // openssl/openssl was read without the user's Git configuration or any repository's.
  assert.deepEqual(
    calls.map(call => call.args),
    [["ls-remote", "--heads", "--tags", "https://github.com/openssl/openssl.git"]],
  );
  assert.equal(calls[0].env?.GIT_DIR, "/nonexistent");
  assert.equal(calls[0].env?.HOME, "/nonexistent");
  const baseline = await lookup.baseline(signal);
  assert.deepEqual(baseline, {
    fetched: true,
    compared: true,
    gaps: [
      { branch: "openssl-4.1", why: "not fetched" },
      { branch: "openssl-3.6", why: "behind openssl/openssl" },
    ],
  });
  assert.equal(
    baselineText(baseline),
    "openssl-4.1 not fetched; openssl-3.6 behind openssl/openssl. " +
      "PR integration on these branches is reported as unverified; fetch them for complete results",
  );
  assert.equal(calls.length, 1);

  // Once the checkout matches openssl/openssl, a PR on none of its branches is not integrated.
  const current = integrationLookup({ root }, upstream({ master, "openssl-3.6": stale }), { upstream: true });
  const now = await current.prs([closed(200, "2025-02-15T00:00:00Z"), closed(600, "2025-02-05T00:00:00Z")], signal);
  assert.equal(now.get(200)?.status, "not integrated");
  assert.equal(now.get(200)?.unverified_branches, undefined);
  assert.equal(now.get(600)?.status, "not integrated");
  assert.equal(baselineText(await current.baseline(signal)), "up to date with openssl/openssl");

  const offline = integrationLookup({ root, head: master }, upstream("fail"), { upstream: true });
  const unchecked = await offline.prs(
    [closed(100, "2025-02-01T00:00:00Z"), closed(600, "2025-02-05T00:00:00Z")],
    signal,
  );
  assert.equal(unchecked.get(100)?.status, "unknown");
  assert.equal(unchecked.get(600)?.status, "unknown");
  assert.equal((await offline.sourceRefs!(signal)).size, 0);
  assert.match(baselineText(await offline.baseline(signal)), /no verified OpenSSL branches or release tags.*ls-remote/);
});

test("a branch a shallow fetch cut short is unverified for PRs from before the cut, and release tags still find its backports", async t => {
  const { root, git, commit } = await repository(t);
  git(["remote", "add", "origin", "https://github.com/openssl/openssl.git"]);
  const base = commit("Initial", "2025-01-01T00:00:00Z");
  const fix = commit(`Fix A\n\nMerged-from: ${pr(100)}`, "2025-02-01T00:00:00Z", base);
  const master = commit("Later work", "2025-09-01T00:00:00Z", fix);
  const backport = commit(`Fix A\n\nMerged-from: ${pr(100)}`, "2025-02-02T00:00:00Z", base);
  const boundary = commit("4.0 work", "2025-05-01T00:00:00Z", backport);
  const recent = commit(`Fix D\n\nMerged-from: ${pr(400)}`, "2025-07-01T00:00:00Z", boundary);
  for (const [ref, sha] of Object.entries({
    "refs/remotes/origin/master": master,
    "refs/remotes/origin/openssl-4.0": recent,
    "refs/tags/openssl-4.0.0": backport,
  }))
    git(["update-ref", ref, sha]);
  // As a shallow fetch of openssl-4.0 leaves it: the history behind the boundary is gone from the branch.
  await writeFile(join(root, ".git", "shallow"), `${boundary}\n`);
  assert.equal(git(["rev-parse", "--is-shallow-repository"]), "true");
  const lookup = integrationLookup(
    { root },
    upstream({ master, "openssl-4.0": recent, "refs/tags/openssl-4.0.0": backport }),
    { upstream: true },
  );
  const closed = (number: number, closed_at: string) => ({ number, state: "closed", closed_at });
  const facts = await lookup.prs(
    [
      closed(100, "2025-02-01T00:00:00Z"),
      closed(400, "2025-07-01T00:00:00Z"),
      closed(500, "2025-08-01T00:00:00Z"),
      closed(501, "2025-03-01T00:00:00Z"),
    ],
    signal,
  );
  // The 4.0 backport is no longer on the branch's history here, but the 4.0.0 tag reaches it, and a
  // final 4.0 release was cut from openssl-4.0, so that branch has the change.
  assert.deepEqual(facts.get(100), {
    status: "integrated",
    branches: ["master", "openssl-4.0"],
    releases: ["openssl-4.0.0"],
    commits: [commitUrl(backport), commitUrl(fix)],
    commit_count: 2,
  });
  assert.deepEqual(facts.get(400)?.branches, ["openssl-4.0"]);
  assert.equal(facts.get(400)?.unverified_branches, undefined);
  // After the cut, the branch's copy is complete; before it, it is not.
  assert.equal(facts.get(500)?.status, "not integrated");
  assert.equal(facts.get(501)?.status, "unknown");
  assert.deepEqual(facts.get(501)?.unverified_branches, ["openssl-4.0"]);
  assert.deepEqual((await lookup.baseline(signal)).gaps, [
    { branch: "openssl-4.0", why: "cut short by a shallow fetch (nothing before 2025-05-01)" },
  ]);
});

test("a PR closed before every integration carried a trailer is unknown without one, not 'not integrated'", async t => {
  const { root, git, commit } = await repository(t);
  git(["remote", "add", "origin", "https://github.com/openssl/openssl.git"]);
  const base = commit("Initial", "2016-01-01T00:00:00Z");
  const informal = commit("GH787: Fix ALPN", "2016-03-01T00:00:00Z", base);
  const trailer = commit(`Fix\n\nReviewed-by: Someone\n(Merged from ${pr(952)})`, "2016-04-28T00:00:00Z", informal);
  git(["update-ref", "refs/remotes/origin/master", commit("Later", "2017-06-01T00:00:00Z", trailer)]);
  const closed = (number: number, closed_at: string) => ({ number, state: "closed", closed_at });
  const facts = await integrationLookup(
    { root },
    upstream({ master: git(["rev-parse", "refs/remotes/origin/master"]) }),
    { upstream: true },
  ).prs(
    [closed(787, "2016-03-01T00:00:00Z"), closed(952, "2016-04-28T00:00:00Z"), closed(1500, "2017-03-01T00:00:00Z")],
    signal,
  );
  assert.equal(facts.get(787)?.status, "unknown");
  assert.match(
    facts.get(787)?.note ?? "",
    /before OpenSSL marked every integration with a Merged-from trailer \(from February 2017\)/,
  );
  assert.equal(facts.get(952)?.status, "integrated");
  assert.equal(facts.get(1500)?.status, "not integrated");
});

test("says where a later commit reverted a PR's change, unless that revert was reverted too", async t => {
  const { root, git, commit } = await repository(t);
  git(["remote", "add", "origin", "https://github.com/openssl/openssl.git"]);
  const base = commit("Initial", "2025-01-01T00:00:00Z");
  const fixA = commit(`Fix A\n\nMerged-from: ${pr(100)}`, "2025-02-01T00:00:00Z", base);
  const revertA = commit(
    `Revert "Fix A"\n\nThis reverts commit ${fixA}.\n\nMerged-from: ${pr(101)}`,
    "2025-03-01T00:00:00Z",
    fixA,
  );
  const fixB = commit(`Fix B\n\nMerged-from: ${pr(200)}`, "2025-03-05T00:00:00Z", revertA);
  const revertB = commit(`Revert "Fix B"\n\nThis reverts commit ${fixB}.`, "2025-03-10T00:00:00Z", fixB);
  const reapplyB = commit(
    `Revert "Revert "Fix B""\n\nThis reverts commit ${revertB}.`,
    "2025-03-20T00:00:00Z",
    revertB,
  );
  const backportA = commit(`Fix A\n\nMerged-from: ${pr(100)}`, "2025-02-02T00:00:00Z", base);
  for (const [ref, sha] of Object.entries({
    "refs/remotes/origin/master": reapplyB,
    "refs/remotes/origin/openssl-3.6": backportA,
    "refs/tags/openssl-3.6.0": backportA,
    "refs/tags/openssl-4.0.0": revertA,
  }))
    git(["update-ref", ref, sha]);
  const closed = (number: number) => ({ number, state: "closed", closed_at: "2025-02-01T00:00:00Z" });
  const facts = await integrationLookup(
    { root },
    upstream({
      master: reapplyB,
      "openssl-3.6": backportA,
      "refs/tags/openssl-3.6.0": backportA,
      "refs/tags/openssl-4.0.0": revertA,
    }),
    { upstream: true },
  ).prs([closed(100), closed(200)], signal);
  // Still on 3.6 and in 3.6.0, but reverted on master, and 4.0.0 already had the revert.
  assert.deepEqual(facts.get(100)?.branches, ["master", "openssl-3.6"]);
  assert.deepEqual(facts.get(100)?.releases, ["openssl-3.6.0", "openssl-4.0.0"]);
  assert.deepEqual(facts.get(100)?.reverted_on, ["master"]);
  assert.deepEqual(facts.get(100)?.reverted_in, ["openssl-4.0.0"]);
  assert.deepEqual(facts.get(100)?.reverts, [commitUrl(revertA)]);
  assert.equal(facts.get(200)?.status, "integrated");
  assert.equal(facts.get(200)?.reverted_on, undefined);
  assert.equal(facts.get(200)?.reverts, undefined);
  assert.deepEqual(briefIntegration(facts.get(100)!), {
    status: "integrated",
    branches: ["master", "openssl-3.6"],
    releases: ["openssl-3.6.0", "openssl-4.0.0"],
    commit: facts.get(100)!.commits![0],
    reverted_on: ["master"],
    reverted_in: ["openssl-4.0.0"],
  });
});

test("a re-application after a release does not erase that release's revert", async t => {
  const { root, git, commit } = await repository(t);
  git(["remote", "add", "origin", "https://github.com/openssl/openssl.git"]);
  const fix = commit(`Fix\n\nMerged-from: ${pr(900)}`, "2025-01-01T00:00:00Z");
  const revert = commit(`Revert\n\nThis reverts commit ${fix}.`, "2025-01-02T00:00:00Z", fix);
  const restored = commit(`Reapply\n\nThis reverts commit ${revert}.`, "2025-01-03T00:00:00Z", revert);
  git(["update-ref", "refs/remotes/origin/master", restored]);
  git(["update-ref", "refs/remotes/origin/openssl-3.5", revert]);
  git(["tag", "openssl-3.5.0", revert]);
  const lookup = integrationLookup(
    { root },
    upstream({ master: restored, "openssl-3.5": revert, "refs/tags/openssl-3.5.0": revert }),
    { upstream: true },
  );
  const facts = (await lookup.prs([{ number: 900 }], signal)).get(900);
  assert.deepEqual(facts?.branches, ["master", "openssl-3.5"]);
  assert.deepEqual(facts?.reverted_on, ["openssl-3.5"]);
  assert.deepEqual(facts?.reverted_in, ["openssl-3.5.0"]);
});
