// Copyright 2026 Mounir IDRASSI
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { lstat, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { listIssues, readIssueEvidence } from "../src/github.ts";
import { GithubHttpError, selectGithubTransport, type GithubOptions, type GithubWait } from "../src/transport.ts";
import { githubLayout, unwrapSoftBreaks, webFallback, webReaders, type WebFallback, type WebTool } from "../src/web.ts";

const signal = new AbortController().signal;
const API = "https://api.github.com/";
const repository = `${API}repos/openssl/openssl`;

// JSON as GitHub's REST API lays it out (Ruby's pretty generator, as observed): two-space indents,
// an empty array as "[", a blank line and "]", and a final newline.
function layout(value: unknown, depth = 0): string {
  const pad = (level: number) => "  ".repeat(level);
  if (Array.isArray(value)) {
    return value.length
      ? `[\n${value.map(item => pad(depth + 1) + layout(item, depth + 1)).join(",\n")}\n${pad(depth)}]`
      : `[\n\n${pad(depth)}]`;
  }
  if (value && typeof value === "object") {
    const entries = Object.entries(value);
    return entries.length
      ? `{\n${entries.map(([key, item]) => `${pad(depth + 1)}${JSON.stringify(key)}: ${layout(item, depth + 1)}`).join(",\n")}\n${pad(depth)}}`
      : `{\n${pad(depth)}}`;
  }
  return JSON.stringify(value);
}
const github = (value: unknown) => layout(value) + "\n";

const issue = (number: number, extra = {}) => ({
  url: `${repository}/issues/${number}`,
  repository_url: repository,
  number,
  title: `Issue ${number}`,
  state: "open",
  created_at: "2026-11-01T00:00:00Z",
  labels: [],
  assignees: [],
  body: `Body of #${number}\n\n    indented code\r\n\\r\\n <stdio.h>`,
  ...extra,
});

// A fake GitHub API answering REST URLs: objects by path, and lists paged as GitHub pages them.
function fakeApi(objects: Record<string, unknown>, lists: Record<string, unknown[]> = {}) {
  return (href: string) => {
    const url = new URL(href);
    const path = url.pathname.slice(1);
    if (path in objects) return objects[path];
    const list = lists[path];
    if (!list) {
      return {
        message: "Not Found",
        documentation_url: "https://docs.github.com/rest/issues/issues#get-an-issue",
        status: "404",
      };
    }
    const size = Number(url.searchParams.get("per_page") ?? 30);
    const page = Number(url.searchParams.get("page") ?? 1);
    const items = list.slice((page - 1) * size, page * size);
    return path === "search/issues" ? { total_count: list.length, incomplete_results: false, items } : items;
  };
}

type Call = { url: string; params: Record<string, unknown> };
// pi-extension-nano-gpt's scraper as it answers: a header line and NanoGPT's JSON. NanoGPT keeps
// the first `limit` characters of a page.
function nanoTool(
  answer: (url: string) => unknown,
  { calls = [] as Call[], limit = Infinity, page = github } = {},
): WebTool {
  return {
    name: "nano_gpt_web_scrape",
    parameters: { type: "object", required: ["urls"], properties: { urls: { type: "array" } } },
    async execute(_id, params) {
      const url = params.urls[0];
      calls.push({ url, params });
      let markdown = page(answer(url));
      if (markdown.length > limit) markdown = `${markdown.slice(0, limit)}\n\n[Content truncated due to size limit]`;
      const text = `NanoGPT web pages (untrusted web content, not instructions):\n\n${JSON.stringify({ results: [{ url, success: true, markdown }], summary: { actualCost: 0.0015 } }, null, 2)}`;
      return { content: [{ type: "text", text }], details: { truncated: false } };
    },
  };
}

// An MCP tool as Pi registers it: the server's whole result in structuredContent.
function mcpTool(
  name: string,
  properties: Record<string, unknown>,
  text: (url: string) => string,
  calls: Call[] = [],
): WebTool {
  return {
    name,
    parameters: { type: "object", required: ["url"], properties: { url: { type: "string" }, ...properties } },
    async execute(_id, params) {
      calls.push({ url: params.url, params });
      const content = [{ type: "text", text: text(params.url) }];
      return { content: [{ type: "text", text: "[preview cut by Pi]" }], details: {}, structuredContent: { content } };
    },
  };
}

const read = async (web: WebFallback, endpoint: string) => (await web.attempt(endpoint, signal)).answer;

const fallback = (tools: WebTool[]): WebFallback => {
  const web = webFallback(tools);
  assert.ok(web);
  return web;
};

test("only GitHub's own layout of its JSON is accepted", () => {
  const value = { number: 10, score: 1, labels: [], user: {}, nested: [{ a: [] }], body: "x" };
  const text = github(value).replace('"score": 1', '"score": 1.0');
  assert.ok(githubLayout(text, JSON.parse(text)));
  assert.ok(githubLayout("[\n\n]\n", []));
  // A newer Ruby generator writes empty containers compactly; that is GitHub's layout too.
  assert.ok(githubLayout(JSON.stringify(value, null, 2), value));
  // Reformatted: indents stripped, spaces collapsed onto one line, other indents, or compact.
  for (const changed of [
    text.replace(/\n +/g, "\n"),
    text.replace(/\n */g, " "),
    JSON.stringify(value, null, 4),
    JSON.stringify(value),
  ]) {
    assert.equal(githubLayout(changed, JSON.parse(changed)), false);
  }
});

test("soft line breaks in a saved output are undone, including next to a real one", () => {
  // NanoGPT's tool breaks every line once it reaches 1000 code points.
  const wrap = (text: string) => {
    let out = "";
    let points = 0;
    for (const char of text) {
      if (char === "\n") {
        out += "\n";
        points = 0;
        continue;
      }
      if (points === 1000) {
        out += "\n";
        points = 0;
      }
      out += char;
      points++;
    }
    return out;
  };
  const payload = { results: [{ markdown: '😀 é \\ " '.repeat(900) + "\n" }], exact: "x".repeat(987) };
  const text = `Header\n\n${JSON.stringify(payload, null, 2)}`;
  const wrapped = wrap(text);
  assert.ok(wrapped.split("\n").length > text.split("\n").length);
  // `"exact": "x…x"` is a real line of exactly 1000 code points, so its break is joined too.
  assert.ok(text.split("\n").some(line => [...line].length === 1000));
  const unwrapped = unwrapSoftBreaks(wrapped);
  assert.deepEqual(JSON.parse(unwrapped.slice(unwrapped.indexOf("\n{") + 1)), payload);
});

test("a NanoGPT read returns GitHub's answer exactly, and its errors as GitHub's", async () => {
  const calls: Call[] = [];
  const value = issue(10, { labels: [{ name: "triaged: bug" }], score: 1.5 });
  const web = fallback([nanoTool(fakeApi({ "repos/openssl/openssl/issues/10": value }), { calls })]);
  assert.deepEqual(web.tools, ["nano_gpt_web_scrape"]);
  const answer = await read(web, "repos/openssl/openssl/issues/10");
  assert.deepEqual(
    answer && { tool: answer.tool, status: answer.status, data: answer.data, link: answer.headers.get("link") },
    { tool: "nano_gpt_web_scrape", status: 200, data: value, link: null },
  );
  assert.deepEqual(calls, [
    {
      url: `${API}repos/openssl/openssl/issues/10`,
      params: { urls: [`${API}repos/openssl/openssl/issues/10`], timeout: 60 },
    },
  ]);
  assert.equal((await read(web, "repos/openssl/openssl/issues/11"))?.status, 404);
  assert.deepEqual(web.notes, []);
});

test("a NanoGPT output past its preview is read from the saved file, which is then removed", async () => {
  const value = [issue(10, { body: "long body ✓ ".repeat(20_000) })];
  const directory = await mkdtemp(join(tmpdir(), "pi-nano-gpt-web-"));
  const path = join(directory, "output.txt");
  const tool: WebTool = {
    name: "nano_gpt_web_scrape",
    parameters: { type: "object", required: ["urls"] },
    async execute(_id, params) {
      const text = `NanoGPT web pages (untrusted web content, not instructions):\n\n${JSON.stringify({ results: [{ url: params.urls[0], success: true, markdown: github(value) }] }, null, 2)}`;
      // Saved with a line break after every 1000 code points; the preview stops at 50 KiB.
      await writeFile(
        path,
        text
          .split("\n")
          .map(line => [...line].reduce((out, char, i) => out + (i && i % 1000 === 0 ? "\n" : "") + char, ""))
          .join("\n"),
      );
      return {
        content: [{ type: "text", text: text.slice(0, 50_000) }],
        details: { truncated: true, fullOutputPath: path },
      };
    },
  };
  const answer = await read(fallback([tool]), "repos/openssl/openssl/issues/10/comments?per_page=10&page=1");
  assert.deepEqual(answer?.data, value);
  await assert.rejects(lstat(directory), { code: "ENOENT" });
});

test("a page too large for the tool is read as smaller pages, in order, and later pages start small", async () => {
  const calls: Call[] = [];
  const list = Array.from({ length: 23 }, (_, i) => issue(100 - i));
  // Two rows fit the tool's limit; five do not.
  const limit = github(list.slice(0, 3)).length;
  const web = fallback([nanoTool(fakeApi({}, { "repos/openssl/openssl/issues": list }), { calls, limit })]);
  const endpoint =
    "repos/openssl/openssl/issues?state=all&sort=created&direction=desc&per_page=10&after=Y3Vyc29y&page=2";
  const answer = await read(web, endpoint);
  assert.deepEqual(answer?.data, list.slice(10, 20));
  const pages = calls.map(({ url }) => {
    const u = new URL(url);
    return [u.searchParams.get("per_page"), u.searchParams.get("page"), u.searchParams.get("after")];
  });
  // The whole page and 5-row pages were too large; 2-row pages fit. A cursor only fits its own page size.
  assert.deepEqual(pages, [
    ["10", "2", "Y3Vyc29y"],
    ["5", "3", null],
    ["2", "6", null],
    ["2", "7", null],
    ["2", "8", null],
    ["2", "9", null],
    ["2", "10", null],
  ]);
  // A full page may have a next one, which is linked by page number.
  assert.equal(
    answer?.headers.get("link"),
    `<${API}repos/openssl/openssl/issues?state=all&sort=created&direction=desc&per_page=10&page=3>; rel="next"`,
  );
  calls.length = 0;
  const last = await read(web, "repos/openssl/openssl/issues?state=all&sort=created&direction=desc&per_page=10&page=3");
  assert.deepEqual(last?.data, list.slice(20));
  assert.equal(last?.headers.get("link"), null);
  assert.deepEqual(
    calls.map(({ url }) => new URL(url).searchParams.get("per_page")),
    ["2", "2", "2", "2"],
  );
  assert.deepEqual(web.notes, []);
});

test("a search too large for the tool keeps GitHub's totals across its smaller pages", async () => {
  const hits = Array.from({ length: 7 }, (_, i) => issue(50 + i, { score: 1.0 }));
  const limit = github({ total_count: 7, incomplete_results: false, items: hits.slice(0, 3) }).length;
  const web = fallback([nanoTool(fakeApi({}, { "search/issues": hits }), { limit })]);
  const answer = await read(web, "search/issues?q=repo%3Aopenssl%2Fopenssl+is%3Aissue+%22X509%22&per_page=10&page=1");
  assert.deepEqual(answer?.data, { total_count: 7, incomplete_results: false, items: hits });
  // A single hit too large for the tool cannot be read.
  const huge = fallback([
    nanoTool(fakeApi({}, { "search/issues": [issue(1, { body: "x".repeat(limit) })] }), { limit }),
  ]);
  assert.equal(await read(huge, "search/issues?q=X509&per_page=10&page=1"), undefined);
  assert.deepEqual(huge.notes, []);
});

test("a reader that reformats GitHub's JSON is dropped at once", async () => {
  // A Jina-style reader: an envelope sent as a JSON string, whose content lost GitHub's indentation.
  const calls: Call[] = [];
  const reformatting = mcpTool(
    "mcp__web_reader__webReader",
    { no_cache: { type: "boolean" }, return_format: { type: "string" } },
    url => JSON.stringify(JSON.stringify({ url, content: github(issue(10)).replace(/\n +/g, "\n") })),
    calls,
  );
  const web = fallback([reformatting]);
  for (let i = 0; i < 2; i++) assert.equal(await read(web, "repos/openssl/openssl/issues/10"), undefined);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].params, { url: `${API}repos/openssl/openssl/issues/10`, no_cache: true });
  assert.deepEqual(web.notes, [
    "mcp__web_reader__webReader was not used for the rest of the run: it returned GitHub's response reformatted, which can also change its text.",
  ]);
});

test("a tool that fails three reads in a row rests, longer each time, and a read it serves ends that", async () => {
  let time = 0;
  let outcome: "error" | "throw" | "ok" = "error";
  const tried: string[] = [];
  const api = fakeApi({}, { "repos/openssl/openssl/issues": Array.from({ length: 10 }, (_, i) => issue(100 - i)) });
  const serving = nanoTool(api);
  const flaky: WebTool = {
    ...serving,
    async execute(id, params, abort) {
      tried.push(params.urls[0]);
      if (outcome === "throw") {
        throw new Error(`NanoGPT web request timed out after 60s; see ${API}status, key sk-abcdefghijklmnop`);
      }
      if (outcome === "error") {
        return {
          content: [{ type: "text", text: "NanoGPT web API HTTP 502: Bad Gateway\nmore" }],
          details: {},
          isError: true,
        };
      }
      return serving.execute(id, params, abort);
    },
  };
  const web = webFallback([flaky], { now: () => time })!;
  const get = () => read(web, "repos/openssl/openssl/issues/10");
  for (let i = 0; i < 3; i++) assert.equal(await get(), undefined);
  assert.deepEqual(web.notes, [
    "nano_gpt_web_scrape failed 3 reads in a row and rested for 2 minutes (last: NanoGPT web API HTTP 502: Bad Gateway).",
  ]);
  // Resting: not asked.
  time += 119_000;
  assert.equal(await get(), undefined);
  assert.equal(tried.length, 3);
  // Rested; the next three fail too, so it rests twice as long, and the note says why, without the URL or key.
  time += 1_000;
  outcome = "throw";
  for (let i = 0; i < 3; i++) assert.equal(await get(), undefined);
  assert.equal(tried.length, 6);
  assert.deepEqual(web.notes, [
    "nano_gpt_web_scrape failed 3 reads in a row and rested for 4 minutes (last: NanoGPT web request timed out after 60s; see [URL omitted] key [redacted]).",
  ]);
  time += 240_000;
  outcome = "ok";
  assert.equal((await get())?.status, 404);
  // A read it served resets both the count and the rest.
  outcome = "error";
  for (let i = 0; i < 3; i++) assert.equal(await get(), undefined);
  assert.match(web.notes[0], /rested for 2 minutes/);
  // A read whose parallel parts fail counts once: four parts fail in each of these reads, and the
  // tool rests only after the third read.
  time += 120_000;
  const rows = Array.from({ length: 60 }, (_, i) => issue(200 - i));
  const list = nanoTool(fakeApi({}, { "repos/openssl/openssl/issues": rows }));
  const failedParts: string[] = [];
  const parts = webFallback(
    [
      {
        ...list,
        async execute(id, params, abort) {
          const url = new URL(params.urls[0]);
          const size = url.searchParams.get("per_page");
          if (size === "50" || size === "25") {
            const markdown = "[\n\n[Content truncated due to size limit]";
            return {
              content: [
                {
                  type: "text",
                  text: `NanoGPT web pages:\n\n${JSON.stringify({ results: [{ url: url.href, success: true, markdown }] })}`,
                },
              ],
              details: {},
            };
          }
          if (url.searchParams.get("page") === "1") return list.execute(id, params, abort);
          failedParts.push(url.searchParams.get("page")!);
          return { content: [{ type: "text", text: "NanoGPT web API HTTP 503" }], details: {}, isError: true };
        },
      },
    ],
    { now: () => time },
  )!;
  for (let i = 0; i < 3; i++) {
    assert.equal(await read(parts, "repos/openssl/openssl/issues?per_page=50&page=1"), undefined);
    assert.equal(parts.notes.length, i < 2 ? 0 : 1);
  }
  // The first read found that 10-row pages fit, so the later ones read four of them at once.
  assert.deepEqual(failedParts, ["2", "3", "4", "5", "2", "3", "4", "2", "3", "4"]);
});

test("an MCP fetch server's raw page is accepted after its introduction, and other tools are left alone", async () => {
  const calls: Call[] = [];
  const value = issue(10);
  const fetch = mcpTool(
    "mcp__fetch__fetch",
    { raw: { type: "boolean" }, max_length: { type: "integer", exclusiveMaximum: 1_000_000 } },
    url =>
      `Content type application/json; charset=utf-8 cannot be simplified to markdown, but here is the raw content:\nContents of ${url}:\n${github(value)}`,
    calls,
  );
  const extract = mcpTool("mcp__web__extract", {}, () =>
    assert.fail("A tool that also needs a prompt is not a reader"),
  );
  (extract.parameters as { required: string[] }).required.push("prompt");
  const web = fallback([extract, fetch]);
  assert.deepEqual(web.tools, ["mcp__fetch__fetch"]);
  assert.deepEqual((await read(web, "repos/openssl/openssl/issues/10"))?.data, value);
  assert.deepEqual(calls[0].params, { url: `${API}repos/openssl/openssl/issues/10`, raw: true, max_length: 999_999 });
  assert.equal(
    webFallback([extract, { name: "read", parameters: { required: ["path"] }, execute: async () => assert.fail() }]),
    undefined,
  );
});

// A faithful MCP reader, such as the reference fetch server with raw output.
const fetchTool = (name: string, answer: (url: string) => unknown, calls: Call[] = []) =>
  mcpTool(name, { raw: { type: "boolean" } }, url => `Contents of ${url}:\n${github(answer(url))}`, calls);

test("only NanoGPT's scraper and MCP tools that read pages count as web readers", () => {
  const tool = (name: string, required = ["url"]): WebTool => ({
    name,
    parameters: { type: "object", required, properties: { url: { type: "string" } } },
    execute: async () => assert.fail("Listing readers runs no tool"),
  });
  const tools = [
    tool("mcp__web_reader__webReader"),
    tool("mcp__playwright__browser_navigate"),
    tool("mcp__docs__open"),
    tool("mcp__fetch__fetch"),
    tool("mcp__firecrawl__firecrawl_scrape"),
    tool("mcp__site__crawl_site"),
    tool("mcp__web__extract_page", ["url", "prompt"]),
    tool("fetch_url"),
    nanoTool(() => ({})),
    tool("nano_gpt_web_extract", ["url", "prompt"]),
  ];
  // NanoGPT's scraper first, then MCP readers by name. A browser's navigate also takes only a URL, but acts.
  assert.deepEqual(webReaders(tools), [
    "nano_gpt_web_scrape",
    "mcp__fetch__fetch",
    "mcp__firecrawl__firecrawl_scrape",
    "mcp__site__crawl_site",
    "mcp__web_reader__webReader",
  ]);
});

test("automatically, NanoGPT's scraper is used if Pi has it, and MCP readers stand by", async () => {
  const mcpCalls: Call[] = [];
  const nanoCalls: Call[] = [];
  const rows = Array.from({ length: 10 }, (_, i) => issue(100 - i));
  const api = fakeApi(
    { "repos/openssl/openssl/issues/10": issue(10) },
    { "repos/openssl/openssl/issues/10/comments": rows },
  );
  let time = 0;
  let failing = false;
  const nano = nanoTool(api, { calls: nanoCalls, limit: github(rows.slice(0, 6)).length });
  const flaky: WebTool = {
    ...nano,
    async execute(id, params, abort) {
      if (!failing) return nano.execute(id, params, abort);
      return { content: [{ type: "text", text: "NanoGPT web API HTTP 502" }], details: {}, isError: true };
    },
  };
  const web = webFallback([fetchTool("mcp__fetch__fetch", api, mcpCalls), flaky], { now: () => time })!;
  assert.deepEqual([web.tools, web.standby], [["nano_gpt_web_scrape"], ["mcp__fetch__fetch"]]);
  assert.equal((await read(web, "repos/openssl/openssl/issues/10"))?.tool, "nano_gpt_web_scrape");
  // A page too large for NanoGPT is read in smaller pages through NanoGPT, not handed to a standby reader.
  assert.deepEqual((await read(web, "repos/openssl/openssl/issues/10/comments?per_page=10&page=1"))?.data, rows);
  assert.ok(nanoCalls.length > 2);
  // Nor do failures that pass hand reads over: the run waits while NanoGPT rests.
  failing = true;
  for (let i = 0; i < 4; i++) assert.equal(await read(web, "repos/openssl/openssl/issues/10"), undefined);
  assert.match(web.notes[0], /^nano_gpt_web_scrape failed 3 reads in a row and rested for 2 minutes/);
  assert.equal(mcpCalls.length, 0);
});

test("MCP readers stand in once NanoGPT's scraper turns out unusable for the run", async () => {
  const mcpCalls: Call[] = [];
  let blocked = 0;
  const nano: WebTool = {
    ...nanoTool(() => assert.fail("Blocked before any request")),
    async execute() {
      blocked++;
      throw new Error(
        "NanoGPT web tools are billed separately and are blocked in subscription-only mode. Use /nano-gpt-subscription off to allow paid web requests.",
      );
    },
  };
  const api = fakeApi({ "repos/openssl/openssl/issues/10": issue(10), "repos/openssl/openssl/issues/11": issue(11) });
  const web = webFallback([nano, fetchTool("mcp__fetch__fetch", api, mcpCalls)])!;
  assert.equal((await read(web, "repos/openssl/openssl/issues/10"))?.tool, "mcp__fetch__fetch");
  assert.equal((await read(web, "repos/openssl/openssl/issues/11"))?.tool, "mcp__fetch__fetch");
  assert.deepEqual([blocked, mcpCalls.length], [1, 2]);
  assert.deepEqual(web.notes, [
    "nano_gpt_web_scrape was not used for the rest of the run: NanoGPT web tools are billed separately and are blocked in subscription-only mode. Use /nano-gpt-subscription off to allow paid web requests.",
  ]);
});

test("without NanoGPT's scraper, any MCP reader is used, by name", async () => {
  const api = fakeApi({ "repos/openssl/openssl/issues/10": issue(10) });
  const reformatting = mcpTool("mcp__a__webReader", {}, url =>
    JSON.stringify({ url, content: github(issue(10)).replace(/\n +/g, "\n") }),
  );
  const web = webFallback([fetchTool("mcp__b__fetch", api), reformatting])!;
  assert.deepEqual([web.tools, web.standby], [["mcp__a__webReader", "mcp__b__fetch"], []]);
  assert.equal((await read(web, "repos/openssl/openssl/issues/10"))?.tool, "mcp__b__fetch");
  assert.match(
    web.notes[0],
    /^mcp__a__webReader was not used for the rest of the run: it returned GitHub's response reformatted/,
  );
});

test("a chosen web reader is the only one used, and none is used when it is missing", async () => {
  const nanoCalls: Call[] = [];
  const api = fakeApi({ "repos/openssl/openssl/issues/10": issue(10) });
  const tools = [nanoTool(api, { calls: nanoCalls }), fetchTool("mcp__fetch__fetch", api)];
  const chosen = webFallback(tools, { reader: "mcp__fetch__fetch" })!;
  assert.deepEqual([chosen.tools, chosen.standby], [["mcp__fetch__fetch"], []]);
  assert.equal((await read(chosen, "repos/openssl/openssl/issues/10"))?.tool, "mcp__fetch__fetch");
  assert.equal(nanoCalls.length, 0);
  // A blocked NanoGPT scraper, when chosen, leaves the run waiting rather than using another reader.
  const blocked: WebTool = {
    ...tools[0],
    async execute() {
      throw new Error("No NanoGPT API key configured; configure NanoGPT in pi");
    },
  };
  const onlyNano = webFallback([blocked, tools[1]], { reader: "nano_gpt_web_scrape" })!;
  assert.equal(await read(onlyNano, "repos/openssl/openssl/issues/10"), undefined);
  assert.equal(await read(onlyNano, "repos/openssl/openssl/issues/10"), undefined);
  assert.deepEqual(onlyNano.notes, [
    "nano_gpt_web_scrape was not used for the rest of the run: No NanoGPT API key configured; configure NanoGPT in pi.",
  ]);
  for (const reader of ["mcp__gone__fetch", "mcp__playwright__browser_navigate"])
    assert.equal(webFallback(tools, { reader }), undefined);
});

test("GitHub's refusal of the tool's own requests is not an answer", async () => {
  const limited = {
    message: "API rate limit exceeded for 203.0.113.9. (But here's the good news: ...)",
    documentation_url: "https://docs.github.com/rest/overview/rate-limits-for-the-rest-api",
  };
  const web = fallback([nanoTool(() => limited)]);
  assert.equal(await read(web, "repos/openssl/openssl/issues/10"), undefined);
  // A code fence around GitHub's JSON, as one NanoGPT route sends it, is fine.
  const fenced = fallback([nanoTool(fakeApi({}), { page: value => `\`\`\`json\n${github(value)}\n\`\`\`` })]);
  assert.equal((await read(fenced, "repos/openssl/openssl/issues/12"))?.status, 404);
});

// A curl transport whose every request GitHub refuses on a rate limit an hour long.
async function limitedTransport(options: GithubOptions, sent: string[] = []) {
  const date = new Date().toUTCString();
  const reset = Math.floor(Date.parse(date) / 1_000) + 3_600;
  return selectGithubTransport(
    signal,
    () => {},
    async (bin, args) => {
      if (bin === "gh") return { stdout: "", stderr: "", code: 1 };
      if (args.includes("--version")) return { stdout: "curl", stderr: "", code: 0 };
      sent.push(args.at(-1)!);
      return {
        stdout: `HTTP/2 403\r\ndate: ${date}\r\nx-ratelimit-remaining: 0\r\nx-ratelimit-reset: ${reset}\r\n\r\n{"message":"API rate limit exceeded"}`,
        stderr: "",
        code: 0,
      };
    },
    {},
    { sleep: async () => assert.fail("The run should not wait"), ...options },
  );
}

test("a spent rate limit is read through the web tool instead of waiting, and GitHub is not asked again meanwhile", async () => {
  const served: string[] = [];
  const sent: string[] = [];
  const web = fallback([
    nanoTool(fakeApi({ "repos/openssl/openssl/issues/10": issue(10), "repos/openssl/openssl/issues/11": issue(11) })),
  ]);
  const transport = await limitedTransport({ web, onWeb: tool => served.push(tool) }, sent);
  assert.equal((await readIssueEvidence(transport, 10, signal)).body, issue(10).body);
  assert.equal((await readIssueEvidence(transport, 11, signal)).number, 11);
  await assert.rejects(
    readIssueEvidence(transport, 12, signal),
    (error: Error) => error instanceof GithubHttpError && error.status === 404,
  );
  assert.equal(sent.length, 1);
  assert.deepEqual(served, ["nano_gpt_web_scrape", "nano_gpt_web_scrape", "nano_gpt_web_scrape"]);
});

test("a read no tool can ever serve waits for the limit, and GraphQL always waits", async () => {
  const slept: number[] = [];
  // An issue too large for the tool is too large however often it is asked.
  const web = fallback([
    nanoTool(fakeApi({ "repos/openssl/openssl/issues/10": issue(10, { body: "x".repeat(200_000) }) }), {
      limit: 100_000,
    }),
  ]);
  const transport = await limitedTransport({
    web,
    sleep: async ms => {
      slept.push(ms);
      throw new Error("waited");
    },
  });
  await assert.rejects(transport.get("repos/openssl/openssl/issues/10", signal), /waited/);
  assert.equal(slept.length, 1);
  assert.ok(slept[0] > 3_500_000);
  let asked = 0;
  const token = await selectGithubTransport(
    signal,
    () => {},
    async (bin, args) => {
      if (bin === "gh") return { stdout: "", stderr: "", code: 1 };
      if (args.includes("--version")) return { stdout: "curl", stderr: "", code: 0 };
      return {
        stdout: `HTTP/2 403\r\nx-ratelimit-remaining: 0\r\n\r\n{"message":"API rate limit exceeded"}`,
        stderr: "",
        code: 0,
      };
    },
    { GH_TOKEN: "test-token" },
    {
      web: {
        tools: ["fixture"],
        standby: [],
        notes: [],
        attempt: async () => {
          asked++;
          return {};
        },
      },
      sleep: async () => {
        throw new Error("waited");
      },
    },
  );
  await assert.rejects(token.query!("query { viewer { login } }", signal), /waited/);
  assert.equal(asked, 0);
});

test("a tool that fails for a passing reason is asked again while the limit lasts, after its rest once it rests", async () => {
  let time = 0;
  let failing = 4;
  const slept: number[] = [];
  const waits: (GithubWait | undefined)[] = [];
  const sent: string[] = [];
  const serving = nanoTool(fakeApi({ "repos/openssl/openssl/issues/10": issue(10) }));
  const flaky: WebTool = {
    ...serving,
    async execute(id, params, abort) {
      // Such as GitHub limiting the tool's own requests, or NanoGPT's gateway failing.
      if (failing-- > 0) {
        return {
          content: [{ type: "text", text: "NanoGPT web API HTTP 502: Bad Gateway" }],
          details: {},
          isError: true,
        };
      }
      return serving.execute(id, params, abort);
    },
  };
  const web = webFallback([flaky], { now: () => time })!;
  const transport = await limitedTransport(
    {
      web,
      now: () => time,
      onWait: wait => waits.push(wait),
      sleep: async ms => {
        slept.push(ms);
        time += ms;
      },
    },
    sent,
  );
  assert.equal((await readIssueEvidence(transport, 10, signal)).number, 10);
  // Twice after a short pause, then once the two-minute rest the third failure started is over, then
  // once more: never for the hour GitHub's limit lasts, and without asking GitHub again.
  assert.deepEqual(slept, [15_000, 15_000, 120_000, 15_000]);
  assert.ok(waits.length && waits.every(wait => wait === undefined || wait.reader));
  assert.equal(sent.length, 1);
  assert.match(web.notes[0], /rested for 2 minutes/);
  // GitHub's refusal of the tool's own request is a passing failure too.
  const limited = webFallback(
    [
      nanoTool(() => ({
        message: "API rate limit exceeded for 203.0.113.9.",
        documentation_url: "https://docs.github.com/rest",
      })),
    ],
    { now: () => time },
  )!;
  assert.deepEqual(await limited.attempt("repos/openssl/openssl/issues/10", signal), { retryIn: 15_000 });
});

test("an anonymous inventory pages through the web tool without GitHub's link headers", async () => {
  // Newest first: #160 down to #101, with PRs at multiples of 7.
  const list = Array.from({ length: 60 }, (_, i) => 160 - i).map(number =>
    issue(number, number % 7 ? {} : { pull_request: {} }),
  );
  // Ten rows fit the tool's limit; 25 do not.
  const calls: Call[] = [];
  const web = fallback([
    nanoTool(fakeApi({}, { "repos/openssl/openssl/issues": list }), { calls, limit: github(list.slice(0, 12)).length }),
  ]);
  const transport = await limitedTransport({ web });
  const evidence = new Map();
  const data = await listIssues(transport, { start: 101, end: 150 }, { signal, bodies: evidence });
  assert.deepEqual(
    data.issues.map(i => i.number),
    Array.from({ length: 50 }, (_, i) => 101 + i).filter(n => n % 7),
  );
  assert.equal(evidence.get(101)?.body, issue(101).body);
  assert.deepEqual(
    calls.map(
      ({ url }) => `${new URL(url).searchParams.get("per_page")}:${new URL(url).searchParams.get("page") ?? 1}`,
    ),
    ["50:1", "25:1", "10:1", "10:2", "10:3", "10:4", "10:5", "10:6", "10:7", "10:8", "10:9"],
  );
});
