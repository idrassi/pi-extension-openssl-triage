// Copyright 2026 Mounir IDRASSI
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  githubCache,
  githubRead,
  githubSearch,
  listIssues,
  readIssueEvidence,
  type IssueEvidence,
} from "../src/github.ts";
import type { IntegrationLookup } from "../src/integration.ts";
import { GithubHttpError, selectGithubTransport, type Command, type GithubTransport } from "../src/transport.ts";

const signal = new AbortController().signal;
const noop = () => {};
const result = (data: unknown, { code = 0, status = 200, link = "" } = {}) => ({
  stdout: `HTTP/2 ${status}\r\ncontent-type: application/json\r\n${link ? `link: ${link}\r\n` : ""}\r\n${JSON.stringify(data)}`,
  stderr: "",
  code,
});
const repoApi = "https://api.github.com/repos/openssl/openssl";
const row = (number: number, extra = {}) => ({
  number,
  title: "Example",
  state: "open",
  created_at: "2025-12-02T12:00:00Z",
  repository_url: repoApi,
  ...extra,
});
const authArgs = ["auth", "status", "--hostname", "github.com"];

test("looks up numeric IDs inclusively, keeps closed issues, and skips only known PRs and missing IDs", async () => {
  let calls = 0;
  const cmd: Command = async (bin, args, options) => {
    assert.equal(bin, "gh");
    assert.equal(options?.signal, signal);
    if (++calls === 1) {
      assert.deepEqual(args, authArgs);
      return { stdout: "", stderr: "Authenticated test account", code: 0 };
    }
    assert.deepEqual(args.slice(0, 4), ["api", "--hostname", "github.com", "--method"]);
    assert.equal(args[5], "--include");
    if (args[4] === "GET") {
      assert.match(args[6], /^repos\/openssl\/openssl\/issues\?state=all/);
      return result([row(104), row(103), row(102)]);
    }
    assert.deepEqual(args.slice(4, 8), ["POST", "--include", "graphql", "--raw-field"]);
    assert.match(args[8], /^query=query \{repository\(owner:"openssl",name:"openssl"\)/);
    assert.deepEqual(
      [...args[8].matchAll(/issueOrPullRequest\(number:(\d+)\)/g)].map(m => +m[1]),
      [101, 102, 103, 104],
    );
    return result(
      {
        data: {
          repository: {
            n101: {
              __typename: "Issue",
              number: 101,
              title: "closed one",
              state: "CLOSED",
              createdAt: "2025-12-01T12:00:00Z",
            },
            n102: { __typename: "PullRequest" },
            n103: null,
            n104: {
              __typename: "Issue",
              number: 104,
              title: "open one",
              state: "OPEN",
              createdAt: "2025-12-02T12:00:00Z",
            },
          },
        },
        errors: [{ type: "NOT_FOUND", path: ["repository", "n103"] }],
      },
      { code: 1 },
    );
  };
  const github = await selectGithubTransport(signal, noop, cmd, {});
  assert.equal(github.label, "authenticated gh");
  const data = await listIssues(github, { start: 101 }, { signal });
  assert.equal(calls, 3); // Auth, inventory ceiling, exact number lookup.
  assert.equal(data.start, 101);
  assert.equal(data.end, 104);
  assert.deepEqual(
    data.issues.map(i => [i.number, i.state]),
    [
      [101, "CLOSED"],
      [104, "OPEN"],
    ],
  );
});

test("falls back to anonymous curl and pages the REST inventory without following link origins", async () => {
  const pages: URL[] = [];
  const progress: string[] = [];
  const longBody = "opening\n" + "unicode é 😀\r\n".repeat(2_000) + "final line";
  const indexedIssue = row(104, { state: "closed", body: longBody, labels: [] });
  const evidence = new Map<number, IssueEvidence>();
  const cmd: Command = async (bin, args, options) => {
    assert.equal(options?.signal, signal);
    if (bin === "gh") {
      assert.deepEqual(args, authArgs);
      return { stdout: "untrusted auth output", stderr: "untrusted auth error", code: 1 };
    }
    assert.equal(bin, "curl");
    assert.equal(args[0], "--disable");
    if (args[1] === "--version") return result(null);
    assert.ok(!args.includes("--location"));
    assert.equal(args[args.indexOf("--request") + 1], "GET");
    assert.equal(options?.input, undefined);
    const url = new URL(args.at(-1)!);
    assert.equal(url.origin, "https://api.github.com");
    assert.equal(url.pathname, "/repos/openssl/openssl/issues");
    assert.equal(url.searchParams.get("state"), "all");
    pages.push(url);
    return pages.length === 1
      ? result([row(106), row(105, { pull_request: {} }), indexedIssue], {
          link: '<https://example.invalid/pagination?after=cursor%3D&page=2>; rel="next"',
        })
      : result([indexedIssue, row(102, { body: null, labels: [] }), row(101, { pull_request: {} }), row(100)]);
  };
  const github = await selectGithubTransport(signal, text => progress.push(text), cmd, {});
  assert.equal(github.label, "anonymous curl");
  assert.equal(github.query, undefined);
  const data = await listIssues(
    github,
    { start: 101, end: 105 },
    { signal, onProgress: text => progress.push(text), bodies: evidence },
  );
  assert.deepEqual(
    data.issues.map(i => [i.number, i.state]),
    [
      [102, "OPEN"],
      [104, "CLOSED"],
    ],
  );
  assert.deepEqual([...evidence.keys()], [104, 102]);
  assert.equal(evidence.get(104)?.body, longBody);
  assert.equal(evidence.get(102)?.body, "");
  assert.equal(pages.length, 2);
  assert.equal(pages[1].searchParams.get("page"), "2");
  assert.equal(pages[1].searchParams.get("after"), "cursor=");
  assert.doesNotMatch(progress.join(" "), /untrusted auth/);
});

test("uses exact anonymous REST lookups for older bounded ranges", async () => {
  const paths: string[] = [];
  const github = await selectGithubTransport(
    signal,
    noop,
    async (bin, args) => {
      if (bin === "gh") throw new Error("gh not found");
      if (args.includes("--version")) return result(null);
      const path = new URL(args.at(-1)!).pathname;
      paths.push(path);
      if (path.endsWith("/issues")) return result([row(501), row(500)]);
      if (path.endsWith("/101")) return result({}, { status: 404 });
      if (path.endsWith("/102")) return result(row(102, { pull_request: {} }));
      // Moved: curl gets GitHub's redirect, and gh may have followed it to the new repository.
      if (path.endsWith("/103")) return result({ message: "Moved Permanently", url: "" }, { status: 301 });
      if (path.endsWith("/104")) {
        return result(row(7, { repository_url: "https://api.github.com/repos/openssl/private" }));
      }
      return result(row(100));
    },
    {},
  );
  const data = await listIssues(github, { start: 100, end: 104 }, { signal });
  assert.deepEqual(
    data.issues.map(i => i.number),
    [100],
  );
  assert.deepEqual(paths, [
    "/repos/openssl/openssl/issues",
    ...[100, 101, 102, 103, 104].map(i => `/repos/openssl/openssl/issues/${i}`),
  ]);
});

test("an authenticated inventory skips issues with a triaged: label only when asked, and only then reads labels", async () => {
  const queries: string[] = [];
  const cmd: Command = async (_bin, args) => {
    if (args[0] === "auth") return result(null);
    if (args[4] === "GET") {
      return result([
        row(104, { body: "Triaged.", labels: [{ name: "triaged: bug" }] }),
        row(103, { body: "Not yet.", labels: [{ name: "issue: bug report" }] }),
      ]);
    }
    queries.push(args[8]);
    const labels = /labels\(first:100\)\{nodes\{name\}\}/.test(args[8]);
    const issue = (number: number, state: string, names: string[]) => ({
      __typename: "Issue",
      number,
      title: `Issue ${number}`,
      state,
      createdAt: "2025-12-01T12:00:00Z",
      ...(labels ? { labels: { nodes: names.map(name => ({ name })) } } : {}),
    });
    return result({
      data: {
        repository: {
          n101: issue(101, "CLOSED", ["resolved: fixed"]),
          n102: { __typename: "PullRequest" },
          n103: issue(103, "OPEN", ["issue: bug report"]),
          n104: issue(104, "OPEN", ["branch: master", "Triaged: Feature", "triaged: question"]),
        },
      },
    });
  };
  const github = await selectGithubTransport(signal, noop, cmd, {});
  const plain = await listIssues(github, { start: 101 }, { signal });
  assert.deepEqual([plain.issues.map(i => i.number), plain.skipped], [[101, 103, 104], undefined]);
  assert.doesNotMatch(queries[0], /labels/);
  const evidence = new Map<number, IssueEvidence>();
  const data = await listIssues(github, { start: 101 }, { signal, bodies: evidence, skipTriaged: true });
  assert.match(queries[1], /\.\.\. on Issue\{number title state createdAt labels\(first:100\)\{nodes\{name\}\}\}/);
  // Other labels, resolved: among them, don't count as triage.
  assert.deepEqual(
    data.issues.map(i => i.number),
    [101, 103],
  );
  assert.deepEqual(data.skipped, [
    {
      number: 104,
      title: "Issue 104",
      state: "OPEN",
      createdAt: "2025-12-01T12:00:00Z",
      labels: ["Triaged: Feature", "triaged: question"],
    },
  ]);
  // The bodies on GitHub's first listing page are kept only for issues to assess.
  assert.deepEqual([...evidence.keys()], [103]);
});

test("an anonymous inventory skips already-triaged issues, and the issue limit counts only the issues left to assess", async () => {
  // 82 issues, newest first: #101 is untriaged, and the others are triaged unless `triaged` is cleared.
  let triaged = true;
  const github = await selectGithubTransport(
    signal,
    noop,
    async (bin, args) => {
      if (bin === "gh") return { stdout: "", stderr: "", code: 1 };
      if (args.includes("--version")) return result(null);
      return result(
        Array.from({ length: 82 }, (_, i) => 182 - i).map(number =>
          row(number, {
            body: `Body ${number}`,
            labels: [{ name: number !== 101 && triaged ? "triaged: question" : "issue: question" }],
          }),
        ),
      );
    },
    {},
  );
  await assert.rejects(
    listIssues(github, { start: 101, end: 182 }, { signal }),
    /more than 80 issues\. Split it with \/openssl-triage 101 <end>, or raise the issue limit with \/openssl-triage config\./,
  );
  // A higher limit takes all 82; a lower one refuses sooner.
  assert.equal((await listIssues(github, { start: 101, end: 182 }, { signal, maxIssues: 82 })).issues.length, 82);
  await assert.rejects(listIssues(github, { start: 101, end: 182 }, { signal, maxIssues: 81 }), /more than 81 issues/);
  const evidence = new Map<number, IssueEvidence>();
  const data = await listIssues(github, { start: 101, end: 182 }, { signal, bodies: evidence, skipTriaged: true });
  assert.deepEqual(
    data.issues.map(i => i.number),
    [101],
  );
  assert.deepEqual(
    data.skipped?.map(i => i.number),
    Array.from({ length: 81 }, (_, i) => 102 + i),
  );
  assert.deepEqual(data.skipped?.[0], {
    number: 102,
    title: "Example",
    state: "OPEN",
    createdAt: "2025-12-02T12:00:00Z",
    labels: ["triaged: question"],
  });
  assert.deepEqual([...evidence.keys()], [101]);
  triaged = false;
  await assert.rejects(
    listIssues(github, { start: 101, end: 182 }, { signal, skipTriaged: true }),
    /more than 80 untriaged issues\. Split it/,
  );
});

test("exact anonymous lookups skip already-triaged issues too", async () => {
  const github = await selectGithubTransport(
    signal,
    noop,
    async (bin, args) => {
      if (bin === "gh") throw new Error("gh not found");
      if (args.includes("--version")) return result(null);
      const path = new URL(args.at(-1)!).pathname;
      if (path.endsWith("/issues")) return result([row(501), row(500)]);
      const number = Number(path.split("/").at(-1));
      return result(row(number, { body: "", labels: number === 100 ? [{ name: "triaged: documentation" }] : [] }));
    },
    {},
  );
  const evidence = new Map<number, IssueEvidence>();
  const data = await listIssues(github, { start: 100, end: 101 }, { signal, bodies: evidence, skipTriaged: true });
  assert.deepEqual(
    [data.issues.map(i => i.number), data.skipped?.map(i => [i.number, i.labels])],
    [[101], [[100, ["triaged: documentation"]]]],
  );
  assert.deepEqual([...evidence.keys()], [101]);
});

test("does not present partial data as a complete inventory", async () => {
  const cmd: Command = async (_bin, args) => {
    if (args[0] === "auth") return result(null);
    if (args[4] === "GET") return result([row(501)]);
    return result({ data: { repository: { n500: { __typename: "PullRequest" } } } });
  };
  const github = await selectGithubTransport(signal, noop, cmd, {});
  await assert.rejects(listIssues(github, { start: 500 }, { signal }), /incomplete at #501/);
  await assert.rejects(listIssues(github, { start: 1 }, { signal }), /Use \/openssl-triage/);
  await assert.rejects(listIssues(github, { start: 503 }, { signal }), /latest observed/);
});

test("GitHub tools use the selected backend, return the same filtered evidence, and reject scope injection", async () => {
  const body = "start\r\n" + "é\n".repeat(7_000) + "\nend of the full body";
  const answers = [];
  for (const authenticated of [true, false]) {
    const urls: URL[] = [];
    const cmd: Command = async (bin, args) => {
      if (bin === "gh" && args[0] === "auth") return { ...result(null), code: authenticated ? 0 : 1 };
      if (args.includes("--version")) return result(null);
      assert.equal(bin, authenticated ? "gh" : "curl");
      assert.equal(args[args.indexOf(authenticated ? "--method" : "--request") + 1], "GET");
      const url = new URL(args.at(-1)!, "https://api.github.com/");
      urls.push(url);
      if (url.pathname.endsWith("/comments")) {
        return result([{ user: { login: "tester", secret: "not exposed" }, issue_url: `${repoApi}/issues/10`, body }]);
      }
      if (url.pathname.endsWith("/files")) {
        return result([
          {
            filename: "doc/example.md",
            status: "modified",
            patch: "not exposed",
            contents_url: `${repoApi}/contents/doc/example.md?ref=abc`,
          },
        ]);
      }
      if (url.pathname.endsWith("/pulls/10")) {
        return result({
          ...row(10),
          url: `${repoApi}/pulls/10`,
          body,
          base: { ref: "master" },
          state: "closed",
          merged: false,
          merged_at: null,
        });
      }
      if (url.pathname.endsWith("/issues/10")) return result({ ...row(10), body, labels: [{ name: "docs" }] });
      return result({ total_count: 1, incomplete_results: false, items: [{ ...row(10), body: "not exposed" }] });
    };
    const github = await selectGithubTransport(signal, noop, cmd, {});
    const issue = JSON.parse(await githubRead({ github, signal }, "issue", 10));
    const pr = JSON.parse(await githubRead({ github, signal }, "pr", 10));
    const comments = JSON.parse(await githubRead({ github, signal }, "comments", 10, { page: 2 }));
    const files = JSON.parse(await githubRead({ github, signal }, "pr-files", 10));
    const search = JSON.parse(
      await githubSearch({ github, signal }, "pr", "X509 OR param", { before: "2025-12-01T12:00:00Z" }),
    );
    const comment = JSON.parse(await githubRead({ github, signal }, "comments", 10, { page: 2, commentIndex: 1 }));
    assert.equal(issue.body, body);
    assert.equal(issue.body_clipped, undefined);
    assert.deepEqual(issue.labels, ["docs"]);
    assert.equal(pr.base, "master");
    assert.equal(pr.merged, false);
    assert.equal(pr.merged_at, null);
    assert.equal(pr.body, body);
    assert.equal(comments[0].author, "tester");
    assert.equal(comments[0].body, undefined);
    assert.equal(comments[0].body_preview, body.slice(0, 2_000));
    assert.equal(comments[0].comment_index, 1);
    assert.equal(comment.body, body);
    assert.equal(comments[0].secret, undefined);
    assert.deepEqual(files, [{ filename: "doc/example.md", status: "modified" }]);
    assert.equal(search.items[0].body, undefined);
    assert.equal(urls[2].searchParams.get("page"), "2");
    assert.equal(
      urls[4].searchParams.get("q"),
      'repo:openssl/openssl is:pr "X509" "OR" "param" created:<2025-12-01T12:00:00Z',
    );
    await assert.rejects(githubSearch({ github, signal }, "issue", "repo:other/private"), /plain search words/);
    await assert.rejects(githubRead({ github, signal }, "issue", 10, { commentIndex: 1 }), /only to a comments page/);
    assert.equal(urls.length, 6);
    answers.push({ issue, pr, comments, files, search });
  }
  assert.deepEqual(answers[0], answers[1]);
});

test("PR timeline keeps integration evidence and pagination on gh and curl", async () => {
  const sha = "a".repeat(40);
  const date = "2026-01-01T00:00:00Z";
  for (const authenticated of [true, false]) {
    const page = (data: unknown, { link = "" } = {}) => ({ data, link });
    const timeline = (url: URL) => {
      assert.equal(url.origin, "https://api.github.com");
      assert.match(url.pathname, /^\/repos\/openssl\/openssl\/issues\/(10|11)\/timeline$/);
      assert.equal(url.searchParams.get("per_page"), "50");
      if (url.pathname.includes("/11/")) {
        return page([
          { event: "closed", url: `${repoApi}/issues/events/3`, actor: { login: "maintainer" }, created_at: date },
        ]);
      }
      if (url.searchParams.get("page") === "1") {
        return page(
          [{ event: "committed", sha }, { event: "head_ref_force_pushed", commit_id: sha }, { event: "reviewed" }],
          { link: '<https://api.github.com/repositories/1/issues/10/timeline?per_page=50&page=2>; rel="next"' },
        );
      }
      assert.equal(url.searchParams.get("page"), "2");
      return page([
        {
          event: "referenced",
          url: `${repoApi}/issues/events/1`,
          actor: { login: "openssl-machine" },
          created_at: date,
          commit_id: sha,
          commit_url: `https://api.github.com/repos/openssl/openssl/commits/${sha}`,
          body: "not exposed",
        },
        {
          event: "referenced",
          url: `${repoApi}/issues/events/2`,
          actor: { login: "someone" },
          created_at: date,
          commit_id: sha,
          commit_url: `https://api.github.com/repos/another/repo/commits/${sha}`,
        },
      ]);
    };
    const github = await selectGithubTransport(
      signal,
      noop,
      async (bin, args, options) => {
        if (args[0] === "auth" && args[1] === "token") return { stdout: "test-token", stderr: "", code: 0 };
        if (bin === "gh" && args[0] === "auth") return { ...result(null), code: authenticated ? 0 : 1 };
        if (args.includes("--version")) return result(null);
        assert.equal(bin, "curl");
        assert.equal(args[args.indexOf("--request") + 1], "GET");
        assert.equal(options?.signal, signal);
        const { data, link } = timeline(new URL(args.at(-1)!));
        return result(data, { link });
      },
      {},
      {
        fetch: async (input, options) => {
          assert.equal(options?.redirect, "manual");
          assert.equal(new Headers(options?.headers).get("authorization"), "Bearer test-token");
          const { data, link } = timeline(new URL(String(input)));
          return Response.json(data, { headers: link ? { link } : undefined });
        },
      },
    );

    assert.deepEqual(JSON.parse(await githubRead({ github, signal }, "pr-timeline", 10)), {
      page: 1,
      next_page: 2,
      events: [],
    });
    assert.deepEqual(JSON.parse(await githubRead({ github, signal }, "pr-timeline", 10, { page: 2 })), {
      page: 2,
      next_page: null,
      events: [
        {
          event: "referenced",
          actor: "openssl-machine",
          created_at: date,
          commit_id: sha,
          commit_html_url: `https://github.com/openssl/openssl/commit/${sha}`,
        },
        { event: "referenced", actor: "someone", created_at: date, commit_id: sha },
      ],
    });
    assert.deepEqual(JSON.parse(await githubRead({ github, signal }, "pr-timeline", 11)), {
      page: 1,
      next_page: null,
      events: [{ event: "closed", actor: "maintainer", created_at: date }],
    });
  }
});

test("PR reads, PR search hits, and timeline commits carry the checkout's integration facts", async () => {
  const sha = "b".repeat(40);
  const closedAt = "2026-01-01T00:00:00Z";
  const asked: unknown[] = [];
  const commit = `https://github.com/openssl/openssl/commit/${sha}`;
  const integration: IntegrationLookup = {
    async prs(items) {
      asked.push(items.map(item => [item.number, item.state, item.closed_at]));
      return new Map(
        items.map(item => [
          item.number as number,
          {
            status: "integrated" as const,
            branches: ["master"],
            releases: [],
            commits: [commit],
            commit_count: 1,
            refs_current_to: "2026-11-27",
            note: "No verified fetched release tag was found for this change.",
          },
        ]),
      );
    },
    async commits(shas) {
      return new Map(shas.map(value => [value, { in_checkout: true, integrates_prs: [33298], branches: ["master"] }]));
    },
    baseline: async () => ({ fetched: true, compared: true, gaps: [] }),
  };
  const reply = (data: unknown) => ({ status: 200, headers: new Headers(), data });
  const github: GithubTransport = {
    label: "fixture",
    get: async endpoint => {
      const path = endpoint.split("?")[0];
      if (path.endsWith("/pulls/10")) {
        return reply({
          ...row(10),
          url: `${repoApi}/pulls/10`,
          state: "closed",
          closed_at: closedAt,
          merged: false,
          base: { ref: "master" },
          body: "PR text",
        });
      }
      if (path.endsWith("/timeline")) {
        return reply([
          {
            event: "referenced",
            url: `${repoApi}/issues/events/1`,
            actor: { login: "openssl-machine" },
            created_at: closedAt,
            commit_id: sha,
            commit_url: `https://api.github.com/repos/openssl/openssl/commits/${sha}`,
          },
          { event: "closed", url: `${repoApi}/issues/events/2`, actor: { login: "maintainer" }, created_at: closedAt },
        ]);
      }
      return reply({
        total_count: 2,
        incomplete_results: false,
        items: [row(10, { state: "closed", closed_at: closedAt }), row(11)],
      });
    },
  };
  const pr = JSON.parse(await githubRead({ github, signal, integration }, "pr", 10));
  assert.deepEqual(pr.integration, {
    status: "integrated",
    branches: ["master"],
    releases: [],
    commits: [commit],
    commit_count: 1,
    refs_current_to: "2026-11-27",
    note: "No verified fetched release tag was found for this change.",
  });
  assert.ok(Object.keys(pr).indexOf("integration") < Object.keys(pr).indexOf("body"));
  // Search hits carry the short form, and the date the facts are current to is given once.
  const prs = JSON.parse(await githubSearch({ github, signal, integration }, "pr", "X509"));
  assert.equal(prs.integration_refs_current_to, "2026-11-27");
  assert.deepEqual(
    prs.items.map((item: { integration: unknown }) => item.integration),
    [1, 2].map(() => ({ status: "integrated", branches: ["master"], releases: [], commit })),
  );
  const issues = JSON.parse(await githubSearch({ github, signal, integration }, "issue", "X509"));
  assert.equal(issues.items[0].integration, undefined);
  assert.equal(issues.integration_refs_current_to, undefined);
  const timeline = JSON.parse(await githubRead({ github, signal, integration }, "pr-timeline", 10));
  assert.deepEqual(timeline.events[0].local_commit, {
    in_checkout: true,
    integrates_prs: [33298],
    branches: ["master"],
  });
  assert.equal(timeline.events[1].local_commit, undefined);
  assert.deepEqual(asked, [
    [[10, "closed", closedAt]],
    [
      [10, "closed", closedAt],
      [11, "open", undefined],
    ],
  ]);
});

test("a run's cache answers repeated GitHub reads, but keeps no failed read or incomplete search", async () => {
  const sent: string[] = [];
  const reply = (data: unknown) => ({ status: 200, headers: new Headers(), data });
  let commentsFail = true;
  let searchesCut = 1;
  const github: GithubTransport = {
    label: "fixture",
    async get(path) {
      sent.push(path);
      if (path.startsWith("search/issues")) {
        const q = new URL(path, "https://api.github.com/").searchParams.get("q")!;
        return reply({
          total_count: 1,
          incomplete_results: q.includes("partial") && searchesCut-- > 0,
          items: [row(10, { state: "closed", closed_at: "2026-01-01T00:00:00Z", body: "not kept" })],
        });
      }
      if (path.endsWith("/pulls/10")) {
        return reply({
          ...row(10),
          url: `${repoApi}/pulls/10`,
          state: "closed",
          base: { ref: "master" },
          body: "PR text",
        });
      }
      if (path.includes("/comments")) {
        if (commentsFail) {
          commentsFail = false;
          throw new GithubHttpError(502, "GitHub read failed (HTTP 502). Check repository access and connectivity.");
        }
        return reply([
          {
            user: { login: "tester" },
            author_association: "MEMBER",
            issue_url: `${repoApi}/issues/10`,
            body: "x".repeat(2_500),
          },
        ]);
      }
      return reply({ ...row(10), body: "Issue text", labels: [{ name: "bug" }] });
    },
  };
  const integration: IntegrationLookup = {
    prs: async items =>
      new Map(
        items.map(item => [item.number as number, { status: "not integrated" as const, note: "The PR is open." }]),
      ),
    commits: async () => new Map(),
    baseline: async () => ({ fetched: true, compared: true, gaps: [] }),
  };
  const reads = { requests: 0, reused: 0 };
  const cache = githubCache(reads);
  const search = (terms: string, page = 1, lookup?: IntegrationLookup) =>
    githubSearch({ github, signal, integration: lookup, cache }, "pr", terms, { page });

  // Integration facts are added per read, so a hit with them leaves the kept copy untouched.
  const plain = await search("X509");
  const annotated = JSON.parse(await search("X509", 1, integration));
  assert.deepEqual(annotated.items[0].integration, { status: "not integrated" });
  assert.equal(await search("X509"), plain);
  assert.equal(JSON.parse(plain).items[0].body, undefined);
  await search("X509", 2);
  // GitHub cut the first search short, so it is asked again; the full result is kept.
  for (let i = 0; i < 3; i++) await search("partial");
  assert.equal(sent.filter(path => path.startsWith("search/issues")).length, 4);

  const pr = await githubRead({ github, signal, integration, cache }, "pr", 10);
  assert.equal(await githubRead({ github, signal, integration, cache }, "pr", 10), pr);
  assert.deepEqual(JSON.parse(pr).integration, { status: "not integrated", note: "The PR is open." });
  const issue = await githubRead({ github, signal, cache }, "issue", 10);
  assert.equal(await githubRead({ github, signal, cache }, "issue", 10), issue);

  // A failed read is not kept; a comments page then serves its listing and a full comment.
  await assert.rejects(githubRead({ github, signal, cache }, "comments", 10), /HTTP 502/);
  const listing = JSON.parse(await githubRead({ github, signal, cache }, "comments", 10));
  const full = JSON.parse(await githubRead({ github, signal, cache }, "comments", 10, { commentIndex: 1 }));
  assert.deepEqual(listing, [
    {
      author: "tester",
      author_association: "MEMBER",
      comment_index: 1,
      body_length: 2_500,
      body_preview: "x".repeat(2_000),
    },
  ]);
  assert.deepEqual(full, { author: "tester", author_association: "MEMBER", comment_index: 1, body: "x".repeat(2_500) });

  // Four searches, the PR, the issue, and the comments page twice (the failure, then the page).
  assert.equal(sent.length, 8);
  assert.deepEqual(reads, { requests: 8, reused: 6 });
});

test("a full cache drops the reads used least recently", async () => {
  const reads = { requests: 0, reused: 0 };
  // Room for two entries: each value below is 10 characters of JSON.
  const cache = githubCache(reads, 25);
  const value = (text: string) => async () => text;
  await cache.read("a", value("aaaaaaaa"));
  await cache.read("b", value("bbbbbbbb"));
  assert.equal(await cache.read("a", value("reloaded")), "aaaaaaaa");
  await cache.read("c", value("cccccccc"));
  assert.equal(await cache.read("a", value("reloaded")), "aaaaaaaa");
  assert.equal(await cache.read("b", value("reloaded")), "reloaded");
  assert.deepEqual(reads, { requests: 4, reused: 2 });
});

test("reads nothing from another repository, even when gh follows GitHub's redirect for a moved issue", async () => {
  // As if every endpoint had redirected to a private repository this account can read.
  const other = "https://api.github.com/repos/openssl/private";
  const sent: string[] = [];
  const followed: Command = async (bin, args) => {
    if (args[0] === "auth" && args[1] === "token") return { stdout: "test-token", stderr: "", code: 0 };
    if (args[0] === "auth") return result(null);
    const path = args[6];
    sent.push(path);
    if (path.startsWith("search/")) {
      return result({ total_count: 1, incomplete_results: false, items: [row(10, { repository_url: other })] });
    }
    if (path.includes("/pulls/") && path.includes("/comments")) {
      return result([{ user: { login: "insider" }, pull_request_url: `${other}/pulls/7`, body: "embargoed review" }]);
    }
    if (path.includes("/comments")) {
      return result([{ user: { login: "insider" }, issue_url: `${other}/issues/7`, body: "embargoed detail" }]);
    }
    if (path.includes("/timeline")) {
      return result([{ event: "closed", url: `${other}/issues/events/1`, actor: { login: "insider" } }]);
    }
    if (path.includes("/files")) {
      return result([{ filename: "fix.c", status: "modified", contents_url: `${other}/contents/fix.c?ref=abc` }]);
    }
    if (path.includes("/pulls/")) {
      return result({ ...row(10), url: `${other}/pulls/7`, base: { ref: "main" }, body: "embargoed fix" });
    }
    return result(row(10, { repository_url: other, body: "embargoed report", labels: [] }));
  };
  const github = await selectGithubTransport(
    signal,
    noop,
    followed,
    {},
    {
      fetch: async (url, options) => {
        // The eventual payload might contain only a same-repo linking issue and no target URL.
        assert.equal(options?.redirect, "manual");
        assert.equal(new URL(String(url)).pathname, "/repos/openssl/openssl/issues/10/timeline");
        sent.push(String(url));
        return new Response(null, { status: 301, headers: { location: other + "/issues/7/timeline" } });
      },
    },
  );
  const reads: [string, () => Promise<unknown>][] = [
    ["issue", () => githubRead({ github, signal }, "issue", 10)],
    ["pr", () => githubRead({ github, signal }, "pr", 10)],
    ["comments", () => githubRead({ github, signal }, "comments", 10)],
    ["pr-review-comments", () => githubRead({ github, signal }, "pr-review-comments", 10)],
    ["timeline", () => githubRead({ github, signal }, "timeline", 10)],
    ["pr-timeline", () => githubRead({ github, signal }, "pr-timeline", 10)],
    ["pr-files", () => githubRead({ github, signal }, "pr-files", 10)],
    ["search", () => githubSearch({ github, signal }, "pr", "fix")],
    ["inventory body", () => readIssueEvidence(github, 10, signal)],
  ];
  for (const [kind, read] of reads) {
    await assert.rejects(read(), (error: Error) => {
      assert.ok(error instanceof GithubHttpError, kind);
      assert.equal(error.status, 301, kind);
      assert.match(
        error.message,
        /moved out of openssl\/openssl \((?:GitHub answered from another repository|HTTP 301)\), so it was not read/,
        kind,
      );
      assert.doesNotMatch(error.message, /embargoed|insider/, kind);
      return true;
    });
  }
  assert.equal(sent.length, reads.length);
  // curl does not follow the redirect; its 301 gets the same explanation.
  const curl = await selectGithubTransport(
    signal,
    noop,
    async (bin, args) => {
      if (bin === "gh") return { ...result(null), code: 1 };
      if (args.includes("--version")) return result(null);
      return {
        ...result({ message: "Moved Permanently", url: "" }, { status: 301 }),
        stdout: "HTTP/2 301\r\nlocation: \r\n\r\n{}",
      };
    },
    {},
  );
  await assert.rejects(
    githubRead({ github: curl, signal }, "comments", 10),
    /^Error: GitHub says this item has moved out of openssl\/openssl \(HTTP 301\), so it was not read\.$/,
  );
});

test("rejects an absent or malformed body instead of treating it as empty", async () => {
  for (const body of [undefined, 1]) {
    const github = {
      label: "fixture",
      get: async () => ({
        status: 200,
        headers: new Headers(),
        data: { number: 10, repository_url: repoApi, labels: [], body },
      }),
    };
    await assert.rejects(readIssueEvidence(github, 10, signal), /did not return the text body/);
  }
});

test("exposes issue/PR workflow metadata, PR review comments, and search after/state filters", async () => {
  const urls: URL[] = [];
  const longComment = "review note ".repeat(250);
  const github: GithubTransport = {
    label: "fixture",
    async get(path) {
      const url = new URL(path, "https://api.github.com/");
      urls.push(url);
      if (url.pathname.endsWith("/issues/10")) {
        return {
          status: 200,
          headers: new Headers(),
          data: {
            ...row(10),
            user: { login: "reporter" },
            author_association: "NONE",
            milestone: { title: "3.5.1" },
            labels: [{ name: "issue: bug report" }],
            comments: 2,
            state_reason: null,
            body: "Issue details",
          },
        };
      }
      if (url.pathname.endsWith("/pulls/20")) {
        return {
          status: 200,
          headers: new Headers(),
          data: {
            ...row(20),
            url: `${repoApi}/pulls/20`,
            user: { login: "contributor" },
            author_association: "CONTRIBUTOR",
            draft: true,
            labels: [{ name: "hold: need to confirm" }, { name: "branch: 3.5" }],
            milestone: { title: "3.5.1" },
            comments: 3,
            review_comments: 4,
            changed_files: 2,
            base: { ref: "openssl-3.5" },
            merged: false,
            merged_at: null,
            body: "PR body",
          },
        };
      }
      if (url.pathname.endsWith("/pulls/20/comments")) {
        return {
          status: 200,
          headers: new Headers(),
          data: [
            {
              user: { login: "maintainer" },
              author_association: "MEMBER",
              created_at: "2026-01-02T00:00:00Z",
              html_url: "https://github.com/openssl/openssl/pull/20#discussion_r1",
              pull_request_url: `${repoApi}/pulls/20`,
              path: "ssl/ssl_lib.c",
              line: 42,
              body: longComment,
            },
            {
              user: { login: "contributor" },
              author_association: "CONTRIBUTOR",
              created_at: "2026-01-03T00:00:00Z",
              html_url: "https://github.com/openssl/openssl/pull/20#discussion_r2",
              pull_request_url: `${repoApi}/pulls/20`,
              path: "ssl/ssl_lib.c",
              line: null,
              original_line: 40,
              start_line: null,
              original_start_line: 38,
              side: "LEFT",
              start_side: "LEFT",
              commit_id: "a".repeat(40),
              original_commit_id: "b".repeat(40),
              in_reply_to_id: 1,
              body: "Updated.",
            },
          ],
        };
      }
      if (url.pathname.endsWith("/pulls/20/files")) {
        return {
          status: 200,
          headers: new Headers(),
          data: [
            {
              filename: "ssl/ssl_lib.c",
              status: "modified",
              additions: 12,
              deletions: 3,
              patch: "not exposed",
              contents_url: `${repoApi}/contents/ssl/ssl_lib.c?ref=abc`,
            },
          ],
        };
      }
      return {
        status: 200,
        headers: new Headers(),
        data: {
          total_count: 1,
          incomplete_results: false,
          items: [
            {
              ...row(20),
              labels: [{ name: "triaged: bug" }],
              comments: 5,
              state_reason: "completed",
              draft: false,
            },
          ],
        },
      };
    },
  };
  const cache = githubCache();
  const issue = JSON.parse(await githubRead({ github, signal, cache }, "issue", 10));
  assert.equal(issue.author, "reporter");
  assert.equal(issue.author_association, "NONE");
  assert.equal(issue.milestone, "3.5.1");

  const pr = JSON.parse(await githubRead({ github, signal, cache }, "pr", 20));
  assert.equal(pr.author, "contributor");
  assert.equal(pr.author_association, "CONTRIBUTOR");
  assert.equal(pr.draft, true);
  assert.deepEqual(pr.labels, ["hold: need to confirm", "branch: 3.5"]);
  assert.equal(pr.milestone, "3.5.1");
  assert.equal(pr.comments, 3);
  assert.equal(pr.review_comments, 4);

  const reviewListing = JSON.parse(await githubRead({ github, signal, cache }, "pr-review-comments", 20));
  assert.equal(reviewListing[0].path, "ssl/ssl_lib.c");
  assert.equal(reviewListing[0].line, 42);
  assert.equal(reviewListing[0].body_length, longComment.length);
  assert.equal(reviewListing[0].body_preview, longComment.slice(0, 2_000));
  assert.equal(reviewListing[1].line, null);
  assert.equal(reviewListing[1].original_line, 40);
  assert.equal(reviewListing[1].original_start_line, 38);
  assert.equal(reviewListing[1].start_line, null);
  assert.equal(reviewListing[1].side, "LEFT");
  assert.equal(reviewListing[1].start_side, "LEFT");
  assert.equal(reviewListing[1].commit_id, "a".repeat(40));
  assert.equal(reviewListing[1].original_commit_id, "b".repeat(40));
  assert.equal(reviewListing[1].in_reply_to_id, 1);
  assert.equal(reviewListing[1].body, "Updated.");
  const reviewFull = JSON.parse(
    await githubRead({ github, signal, cache }, "pr-review-comments", 20, { commentIndex: 1 }),
  );
  assert.equal(reviewFull.body, longComment);

  const files = JSON.parse(await githubRead({ github, signal, cache }, "pr-files", 20));
  assert.deepEqual(files, [{ filename: "ssl/ssl_lib.c", status: "modified", additions: 12, deletions: 3 }]);
  assert.equal(urls.find(u => u.pathname.endsWith("/files"))?.searchParams.get("per_page"), "30");

  const search = JSON.parse(
    await githubSearch({ github, signal, cache }, "pr", "SSL_CTX", {
      after: "2025-01-01",
      before: "2026-01-01",
      state: "closed",
    }),
  );
  assert.equal(
    urls.at(-1)?.searchParams.get("q"),
    'repo:openssl/openssl is:pr is:closed "SSL_CTX" created:2025-01-02T00:00:00Z..2025-12-31T23:59:59Z',
  );
  assert.deepEqual(search.items[0].labels, ["triaged: bug"]);
  assert.equal(search.items[0].comments, 5);
  assert.equal(search.items[0].state_reason, "completed");
  assert.equal(search.items[0].draft, false);

  await assert.rejects(
    githubSearch({ github, signal }, "issue", "SSL_CTX", { after: "2026-01-01", before: "2025-01-01" }),
    /after must be earlier than before/,
  );
  await assert.rejects(githubSearch({ github, signal }, "issue", "SSL_CTX", { after: "not-a-date" }), /UTC timestamp/);
});

test("issue/PR timeline exposes same-repo cross-references with PR integration and drops external repos", async () => {
  const sha = "c".repeat(40);
  const date = "2026-02-01T00:00:00Z";
  const commitUrl = `https://github.com/openssl/openssl/commit/${sha}`;
  const integration: IntegrationLookup = {
    prs: async items =>
      new Map(
        items.map(item => [
          item.number as number,
          {
            status: "integrated" as const,
            branches: ["master", "openssl-3.5"],
            releases: ["openssl-3.5.2"],
            commits: [commitUrl],
            commit_count: 1,
            refs_current_to: "2026-02-10",
          },
        ]),
      ),
    commits: async shas =>
      new Map(
        shas.map(value => [
          value,
          { in_checkout: true, integrates_prs: [400], branches: ["master"], releases: ["openssl-3.5.2"] },
        ]),
      ),
    baseline: async () => ({ fetched: true, compared: true, gaps: [] }),
  };
  const github: GithubTransport = {
    label: "fixture",
    get: async () => ({
      status: 200,
      headers: new Headers(),
      data: [
        {
          event: "cross-referenced",
          actor: { login: "maintainer" },
          created_at: date,
          source: {
            type: "issue",
            issue: {
              number: 400,
              title: "Fix TLS state machine",
              state: "closed",
              closed_at: date,
              html_url: "https://github.com/openssl/openssl/pull/400",
              repository_url: repoApi,
              pull_request: { url: `${repoApi}/pulls/400` },
            },
          },
        },
        {
          event: "cross-referenced",
          actor: { login: "reporter" },
          created_at: date,
          source: {
            type: "issue",
            issue: {
              number: 399,
              title: "Duplicate report",
              state: "open",
              closed_at: null,
              html_url: "https://github.com/openssl/openssl/issues/399",
              repository_url: repoApi,
            },
          },
        },
        {
          // External/private repo mention must be silently dropped, never leaked or failed.
          event: "cross-referenced",
          actor: { login: "outsider" },
          created_at: date,
          source: {
            type: "issue",
            issue: {
              number: 1,
              title: "Secret downstream advisory",
              state: "open",
              html_url: "https://github.com/vendor/private/issues/1",
              repository_url: "https://api.github.com/repos/vendor/private",
            },
          },
        },
        {
          event: "closed",
          url: `${repoApi}/issues/events/10`,
          actor: { login: "openssl-machine" },
          created_at: date,
          commit_id: sha,
          commit_url: `${repoApi}/commits/${sha}`,
        },
      ],
    }),
  };
  const timeline = JSON.parse(await githubRead({ github, signal, integration }, "timeline", 350));
  assert.equal(timeline.integration_refs_current_to, "2026-02-10");
  assert.equal(timeline.events.length, 3);
  assert.doesNotMatch(JSON.stringify(timeline), /outsider|Secret downstream|vendor\/private/);
  assert.deepEqual(timeline.events[0], {
    event: "cross-referenced",
    actor: "maintainer",
    created_at: date,
    source: {
      kind: "pr",
      number: 400,
      title: "Fix TLS state machine",
      state: "closed",
      closed_at: date,
      html_url: "https://github.com/openssl/openssl/pull/400",
      integration: {
        status: "integrated",
        branches: ["master", "openssl-3.5"],
        releases: ["openssl-3.5.2"],
        commit: commitUrl,
      },
    },
  });
  assert.deepEqual(timeline.events[1], {
    event: "cross-referenced",
    actor: "reporter",
    created_at: date,
    source: {
      kind: "issue",
      number: 399,
      title: "Duplicate report",
      state: "open",
      closed_at: null,
      html_url: "https://github.com/openssl/openssl/issues/399",
    },
  });
  assert.deepEqual(timeline.events[2].local_commit, {
    in_checkout: true,
    integrates_prs: [400],
    branches: ["master"],
    releases: ["openssl-3.5.2"],
  });
});

test("search converts exclusive date bounds to one inclusive range at UTC second resolution", async () => {
  const queries: string[] = [];
  const github: GithubTransport = {
    label: "fixture",
    async get(path) {
      queries.push(new URL(path, "https://api.github.com").searchParams.get("q")!);
      return { status: 200, headers: new Headers(), data: { total_count: 0, incomplete_results: false, items: [] } };
    },
  };
  await githubSearch({ github, signal }, "issue", "CLI", { after: "2024-02-28T23:59:59Z", before: "2024-03-01" });
  assert.deepEqual(queries[0].match(/created:\S+/g), ["created:2024-02-29T00:00:00Z..2024-02-29T23:59:59Z"]);
  await githubSearch({ github, signal }, "issue", "CLI", { after: "2024-02-28", before: "2024-02-29T00:00:01Z" });
  assert.deepEqual(queries[1].match(/created:\S+/g), ["created:2024-02-29T00:00:00Z..2024-02-29T00:00:00Z"]);
  assert.equal(
    JSON.parse(await githubSearch({ github, signal }, "issue", "CLI", { after: "2024-02-28", before: "2024-02-29" }))
      .total_count,
    0,
  );
  await assert.rejects(githubSearch({ github, signal }, "issue", "CLI", { before: "2025-02-29" }), /UTC timestamp/);
  assert.equal(queries.length, 2);
});
