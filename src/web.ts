// Copyright 2026 Mounir IDRASSI
// SPDX-License-Identifier: Apache-2.0

import { lstat, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname } from "node:path";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { diagnosticText } from "./diagnostics.ts";
import { errorMessage, isRecord, MINUTE_MS } from "./util.ts";

// Reads GitHub's public REST URLs through a web reader tool, from the tool's own network, while this
// machine's rate limit is spent. Only GitHub's own answer, laid out as GitHub lays it out, is
// accepted: a reader that reformats the JSON can also change the text inside it.

const API = "https://api.github.com/";
// The same limit as for curl and gh.
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const READ_TIMEOUT_SECONDS = 60;
// A tool that fails this many reads in a row rests, since each request may be billed and the run
// can still wait for the limit. Each rest that follows another is twice as long.
const MAX_FAILURES = 3;
const FIRST_REST_MS = 2 * MINUTE_MS;
const LONGEST_REST_MS = 30 * MINUTE_MS;
// How soon a read a tool failed for a passing reason, such as a timeout, is tried again.
const RETRY_MS = 15_000;

/** A tool Pi lets the extension run itself, such as a web reader from another extension or an MCP server. */
export type WebTool = Pick<AgentTool<any>, "name" | "parameters" | "execute">;
/** GitHub's answer, read through `tool`. `headers` only carries a `link` to the next page when one may exist. */
export type WebAnswer = { tool: string; status: number; headers: Headers; data: unknown };
/**
 * GitHub's answer, or none and how long until a tool may give one: `retryIn` (ms) is set when a tool
 * still in use failed for a passing reason or rests, and absent when trying again cannot help, because
 * every tool was set aside for the run or found the read too large.
 */
export type WebAttempt = { answer: WebAnswer; retryIn?: undefined } | { answer?: undefined; retryIn?: number };
export type WebFallback = {
  /** The tools it uses, in the order it tries them. */
  readonly tools: readonly string[];
  /** Tools it uses instead once all of `tools` turn out unusable for the run, in order. */
  readonly standby: readonly string[];
  /** Why tools were set aside during the run, one line per tool. The array is updated in place. */
  readonly notes: readonly string[];
  /** GitHub's answer to a public REST GET, or when to try again if no tool could read it faithfully. */
  attempt(endpoint: string, signal?: AbortSignal): Promise<WebAttempt>;
};

type Row = Record<string, unknown>;
const record = (value: unknown): Row | undefined => (isRecord(value) ? value : undefined);
// `unavailable`: the tool can't be used in this run, as configured (not a passing failure).
type Reading = { text: string } | { failed: string; unavailable?: true };
type Reader = { readonly name: string; read: (url: string, signal?: AbortSignal) => Promise<Reading> };
// A read the tool cut short at a size limit of its own (NanoGPT keeps 100 KiB of a page).
const TOO_LARGE = { tooLarge: true } as const;
const tooLarge = (value: unknown): value is typeof TOO_LARGE => value === TOO_LARGE;
// The most tool requests for one GitHub read, when a list page is read as smaller pages, and how many
// of those run at once.
const MAX_PARTS = 64;
const PARALLEL_PARTS = 4;

let calls = 0;
const callId = () => `openssl-triage-web-${++calls}`;

// A tool's own error, without credentials, URLs or control characters, short enough for a note.
function reason(text: string): string {
  const line = diagnosticText(text.split("\n").find(line => line.trim()) ?? "");
  return line.slice(0, 160).replace(/[.\s]+$/, "") || "no detail";
}

function texts(blocks: unknown): string {
  return (Array.isArray(blocks) ? blocks : [])
    .flatMap(block => {
      const item = record(block);
      return item?.type === "text" && typeof item.text === "string" ? [item.text] : [];
    })
    .join("\n");
}

// Tools save output they could not show in full to private temp files for a model to read. No model
// reads these, so they are removed, but only at the places those tools use.
async function discard(path: unknown, kind: "nano" | "mcp"): Promise<void> {
  if (typeof path !== "string") return;
  const name = kind === "nano" ? basename(dirname(path)) : basename(path);
  const valid =
    kind === "nano"
      ? /^pi-nano-gpt-web-[A-Za-z0-9]{6}$/.test(name) && basename(path) === "output.txt"
      : /^pi-mcp-[0-9a-f]{16}\.txt$/.test(name);
  if (!valid || dirname(kind === "nano" ? dirname(path) : path) !== tmpdir()) return;
  await rm(kind === "nano" ? dirname(path) : path, { recursive: kind === "nano", force: true }).catch(() => {});
}

async function readSaved(path: string): Promise<string> {
  const stat = await lstat(path);
  if (!stat.isFile() || stat.size > MAX_OUTPUT_BYTES) throw new Error("Saved output is not a readable file");
  return readFile(path, "utf8");
}

function codePoints(line: string): number {
  let count = line.length;
  for (let i = 0; i < line.length - 1; i++) {
    const unit = line.charCodeAt(i);
    if (unit >= 0xd800 && unit <= 0xdbff && (line.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
      count--;
      i++;
    }
  }
  return count;
}

/**
 * NanoGPT's tool saves its full output with every line broken after a fixed number of code points:
 * the longest lines are the broken ones. Its other line breaks fall between JSON tokens (string
 * values are escaped), so joining each longest line with the next restores the output, and where a
 * real line break happened to follow one, joining it leaves equivalent JSON.
 */
export function unwrapSoftBreaks(text: string): string {
  const lines = text.split("\n");
  const sizes = lines.map(codePoints);
  const width = sizes.reduce((widest, size) => Math.max(widest, size), 0);
  return lines.reduce((joined, line, i) => (i === 0 ? line : joined + (sizes[i - 1] === width ? "" : "\n") + line), "");
}

// pi-extension-nano-gpt's scraper: a header line, then NanoGPT's JSON with each page's text. Past
// 50 KiB, it shows a preview and saves the whole output to a file. Its web tools refuse every request,
// without sending one, in NanoGPT's subscription-only mode or without an API key.
function nanoScrape(tool: WebTool): Reader | undefined {
  const required = record(tool.parameters)?.required;
  if (tool.name !== "nano_gpt_web_scrape" || !Array.isArray(required) || !required.includes("urls")) return undefined;
  return {
    name: tool.name,
    async read(url, signal) {
      let result: Awaited<ReturnType<WebTool["execute"]>>;
      try {
        result = await tool.execute(callId(), { urls: [url], timeout: READ_TIMEOUT_SECONDS }, signal);
      } catch (error) {
        const message = errorMessage(error);
        if (/subscription-only mode|No NanoGPT API key/i.test(message) && !signal?.aborted) {
          return { failed: reason(message), unavailable: true };
        }
        throw error;
      }
      const details = record(result.details);
      try {
        if (result.isError) return { failed: reason(texts(result.content)) };
        let output = texts(result.content);
        if (details?.truncated === true) {
          if (details.serializationTruncated === true || typeof details.fullOutputPath !== "string") {
            return { failed: "its output was too large" };
          }
          output = unwrapSoftBreaks(await readSaved(details.fullOutputPath));
        }
        let page: Row | undefined;
        try {
          const results = record(JSON.parse(output.slice(output.indexOf("\n{") + 1)))?.results;
          page = Array.isArray(results) ? record(results[0]) : undefined;
        } catch {}
        if (page?.success !== true) {
          return { failed: page ? "it could not read the page" : "its output could not be read" };
        }
        const text = typeof page.markdown === "string" && page.markdown ? page.markdown : page.content;
        return typeof text === "string" ? { text } : { failed: "it returned no page text" };
      } finally {
        await discard(details?.fullOutputPath, "nano");
      }
    },
  };
}

// An MCP reader: mcp__<server>__<tool> taking only `url`, whose own name says it reads, fetches,
// scrapes or crawls pages (a browser's navigate also takes only a URL, but acts). Pi gives callers
// the server's whole result as structuredContent. `no_cache`, `raw` and the largest `max_length`,
// where declared, ask for a fresh, unconverted copy.
function mcpReader(tool: WebTool): Reader | undefined {
  const schema = record(tool.parameters);
  const properties = record(schema?.properties) ?? {};
  const required = Array.isArray(schema?.required) ? schema.required : [];
  const own = tool.name.slice(tool.name.indexOf("__", 5) + 2);
  if (
    !tool.name.startsWith("mcp__") ||
    !/read|fetch|scrap|crawl/i.test(own) ||
    required.length !== 1 ||
    required[0] !== "url" ||
    record(properties.url)?.type !== "string"
  )
    return undefined;
  const options: Row = {};
  for (const flag of ["no_cache", "raw"]) if (record(properties[flag])?.type === "boolean") options[flag] = true;
  const length = record(properties.max_length);
  const most =
    typeof length?.maximum === "number"
      ? length.maximum
      : typeof length?.exclusiveMaximum === "number"
        ? length.exclusiveMaximum - 1
        : undefined;
  if (length?.type === "integer" && most !== undefined && Number.isSafeInteger(most) && most > 0) {
    options.max_length = Math.min(most, MAX_OUTPUT_BYTES);
  }
  return {
    name: tool.name,
    async read(url, signal) {
      const result = await tool.execute(callId(), { url, ...options }, signal);
      try {
        if (result.isError) return { failed: reason(texts(result.content)) };
        const whole = record(result.structuredContent)?.content;
        return { text: unwrapEnvelope(texts(Array.isArray(whole) ? whole : result.content), url) };
      } finally {
        await discard(record(result.details)?.fullOutputPath, "mcp");
      }
    },
  };
}

// Some readers wrap a page in JSON of their own, such as {"url": ..., "content": ...}, which may
// itself be sent as a JSON string.
function unwrapEnvelope(text: string, url: string): string {
  try {
    let value: unknown = JSON.parse(text);
    if (typeof value === "string") value = JSON.parse(value);
    const envelope = record(value);
    if (envelope?.url === url && typeof envelope.content === "string") return envelope.content;
  } catch {}
  return text;
}

// Strings become "" and numbers 0, so only the layout between tokens remains. An empty array or
// object is written either way Ruby's generator has written them.
function skeleton(text: string): string {
  return text
    .replace(/"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?/g, token => (token[0] === '"' ? '""' : "0"))
    .replace(/\[\n\n *\]/g, "[]")
    .replace(/\{\n *\}/g, "{}");
}

function layout(value: unknown, depth: number): string {
  const pad = (level: number) => "  ".repeat(level);
  if (Array.isArray(value)) {
    return value.length
      ? `[\n${value.map(item => pad(depth + 1) + layout(item, depth + 1)).join(",\n")}\n${pad(depth)}]`
      : "[]";
  }
  if (value && typeof value === "object") {
    const items = Object.values(value);
    return items.length
      ? `{\n${items.map(item => `${pad(depth + 1)}"": ${layout(item, depth + 1)}`).join(",\n")}\n${pad(depth)}}`
      : "{}";
  }
  return typeof value === "string" ? '""' : typeof value === "number" ? "0" : String(value);
}

/**
 * Whether `text`, which parses as `value`, is laid out as GitHub's REST API sends JSON: indented
 * by two spaces per level, ": " after each key, and nothing before it. A reader that rewrote the
 * response on its way here fails this; one that left GitHub's whitespace alone is likely to have
 * left the strings alone too.
 */
export function githubLayout(text: string, value: unknown): boolean {
  return skeleton(text.trim()) === layout(value, 0);
}

// GitHub's error answers: {"message": ..., "documentation_url": ..., "status": "404"}.
function githubError(value: unknown): number | "limited" | "unknown" | undefined {
  const row = record(value);
  if (
    typeof row?.message !== "string" ||
    typeof row.documentation_url !== "string" ||
    !row.documentation_url.startsWith("https://docs.github.com/")
  )
    return undefined;
  if (/rate limit|abuse detection/i.test(row.message)) return "limited";
  if (typeof row.status === "string" && /^[3-5]\d\d$/.test(row.status)) return Number(row.status);
  return row.message === "Not Found" ? 404 : row.message === "Moved Permanently" ? 301 : "unknown";
}

type Answer = { tool: string; status: number; data: unknown };
type Interpretation = Omit<Answer, "tool"> | typeof TOO_LARGE | { failed: string; altered?: true; unavailable?: true };

// The whole text, the inside of a code fence around it, or what follows a line of introduction.
function interpret(text: string): Interpretation {
  const fence = /^```[a-z]*\n([\s\S]*?)\n*```\s*$/i.exec(text.trim());
  const start = /^[{[]/m.exec(text);
  const candidates = [text, ...(fence ? [fence[1]] : []), ...(start?.index ? [text.slice(start.index)] : [])];
  let altered = false;
  for (const candidate of candidates) {
    let value: unknown;
    try {
      value = JSON.parse(candidate);
    } catch {
      continue;
    }
    if (!value || typeof value !== "object") continue;
    if (!githubLayout(candidate, value)) {
      altered = true;
      continue;
    }
    const error = githubError(value);
    if (error === "limited") return { failed: "GitHub rate-limited the tool's own requests" };
    if (error === "unknown") return { failed: "GitHub refused the tool's request" };
    return { status: error ?? 200, data: value };
  }
  if (altered) {
    return { failed: "it returned GitHub's response reformatted, which can also change its text", altered: true };
  }
  // Such as NanoGPT's "[Content truncated due to size limit]" after the first 100 KiB.
  return /truncated/i.test(text.slice(-200)) ? TOO_LARGE : { failed: "it did not return GitHub's JSON" };
}

// A list page's rows: an array, or a search result's items.
const rows = (data: unknown): unknown[] | undefined =>
  Array.isArray(data) ? data : Array.isArray(record(data)?.items) ? (record(data)!.items as unknown[]) : undefined;

function merge(parts: unknown[]): unknown {
  if (parts.every(Array.isArray)) return parts.flat();
  const results = parts.map(part => record(part) ?? {});
  return {
    ...results[0],
    incomplete_results: results.some(part => part.incomplete_results !== false),
    items: results.flatMap(part => rows(part) ?? []),
  };
}

// The tools cannot pass on GitHub's headers. Paging needs only the link to the next page, and a full
// page may have one: link to it by page number, which GitHub also accepts where it pages by cursor.
function pageHeaders(endpoint: string, data: unknown): Headers {
  const headers = new Headers();
  const url = new URL(endpoint, API);
  const size = Number(url.searchParams.get("per_page"));
  if (Array.isArray(data) && size > 0 && data.length === size) {
    url.searchParams.delete("after");
    url.searchParams.set("page", String(Number(url.searchParams.get("page") ?? "1") + 1));
    headers.set("link", `<${url.href}>; rel="next"`);
  }
  return headers;
}

type Entry = { reader: Reader; failures: number; rest: number; restUntil: number; disabled: boolean; note?: number };
// The tools that failed during one GitHub read, with the last reason each gave.
type Failures = Map<Entry, string>;

function readersOf(tools: readonly WebTool[]): { nano: Reader[]; mcp: Reader[] } {
  return {
    nano: tools.flatMap(tool => nanoScrape(tool) ?? []),
    mcp: tools.flatMap(tool => mcpReader(tool) ?? []).sort((a, b) => a.name.localeCompare(b.name)),
  };
}

/** The names of the web reader tools among `tools`, in the order the automatic choice considers them. */
export function webReaders(tools: readonly WebTool[]): string[] {
  const { nano, mcp } = readersOf(tools);
  return [...nano, ...mcp].map(reader => reader.name);
}

/**
 * The fallback over the web readers among `tools`, or undefined when there are none. By default it uses
 * NanoGPT's scraper if there is one, and MCP readers otherwise or once that scraper can't be used in
 * the run. `reader` names the only tool to use instead.
 */
export function webFallback(
  tools: readonly WebTool[],
  { reader, now = () => performance.now() }: { reader?: string; now?: () => number } = {},
): WebFallback | undefined {
  const { nano, mcp } = readersOf(tools);
  const tiers: Entry[][] = (
    reader === undefined ? [nano, mcp] : [[...nano, ...mcp].filter(found => found.name === reader)]
  )
    .filter(tier => tier.length)
    .map(tier => tier.map(found => ({ reader: found, failures: 0, rest: 0, restUntil: -Infinity, disabled: false })));
  if (!tiers.length) return undefined;
  const readers = tiers.flat();
  const notes: string[] = [];
  // One line per tool, replaced by its latest note.
  const note = (entry: Entry, text: string) => {
    if (entry.note === undefined) {
      entry.note = notes.length;
      notes.push(text);
    } else notes[entry.note] = text;
  };
  // The page size that last fit for each kind of list, so later pages start there.
  const fits = new Map<string, number>();

  // A GitHub read that a tool failed counts once, however many of its parts failed, and one it served
  // ends the count and the lengthening of rests.
  function failed(entry: Entry, last: string) {
    if (++entry.failures < MAX_FAILURES) return;
    entry.failures = 0;
    entry.rest = Math.min(entry.rest ? entry.rest * 2 : FIRST_REST_MS, LONGEST_REST_MS);
    entry.restUntil = now() + entry.rest;
    const minutes = entry.rest / MINUTE_MS;
    note(
      entry,
      `${entry.reader.name} failed ${MAX_FAILURES} reads in a row and rested for ${minutes} minutes (last: ${last}).`,
    );
  }

  // One URL, through the first tool that can read it. Too large for a tool is not that tool's
  // failure: a smaller page may still fit. The tools of a tier stand in only for earlier tiers that
  // can't be used for the rest of the run, not for ones that rest or failed once.
  async function read(
    url: string,
    failures: Failures,
    signal?: AbortSignal,
  ): Promise<Answer | typeof TOO_LARGE | undefined> {
    let large = false;
    for (const tier of tiers) {
      if (tier.every(entry => entry.disabled)) continue;
      for (const entry of tier) {
        if (entry.disabled || now() < entry.restUntil) continue;
        signal?.throwIfAborted();
        let reading: Reading;
        try {
          reading = await entry.reader.read(url, signal);
        } catch (error) {
          signal?.throwIfAborted();
          reading = { failed: reason(errorMessage(error)) };
        }
        signal?.throwIfAborted();
        const answer: Interpretation = "text" in reading ? interpret(reading.text) : reading;
        if ("status" in answer) return { tool: entry.reader.name, ...answer };
        if (tooLarge(answer)) {
          large = true;
          continue;
        }
        if (answer.altered || answer.unavailable) {
          entry.disabled = true;
          note(entry, `${entry.reader.name} was not used for the rest of the run: ${answer.failed}.`);
        } else failures.set(entry, answer.failed);
      }
      if (!tier.every(entry => entry.disabled)) break;
    }
    return large ? TOO_LARGE : undefined;
  }

  // Page `page` of `size` rows starts at row (page - 1) * size. Read it as smaller pages, each of a
  // size that divides both `size` and the rows read so far, so it starts where the last one ended. A
  // cursor names a position for its own page size only, so page numbers replace it.
  async function readParts(
    url: URL,
    size: number,
    page: number,
    part: number,
    fitted: boolean,
    failures: Failures,
    signal?: AbortSignal,
  ): Promise<Answer | undefined> {
    const parts: unknown[] = [];
    let done = 0;
    let requests = 0;
    // Once a part size is known to fit, a few parts are read at once.
    let batch = fitted ? PARALLEL_PARTS : 1;
    while (requests < MAX_PARTS) {
      const count = Math.min(batch, (size - done) / part, MAX_PARTS - requests);
      requests += count;
      const answers = await Promise.all(
        Array.from({ length: count }, (_, i) => {
          const piece = new URL(url);
          piece.searchParams.delete("after");
          piece.searchParams.set("per_page", String(part));
          piece.searchParams.set("page", String(((page - 1) * size + done) / part + i + 1));
          return read(piece.href, failures, signal);
        }),
      );
      for (const answer of answers) {
        if (tooLarge(answer)) {
          // Later answers in the batch started after this part; they are read again, smaller.
          part = divisorBelow(size, part, done);
          if (!part) return undefined;
          batch = 1;
          break;
        }
        if (!answer || answer.status !== 200) return answer;
        const found = rows(answer.data);
        if (!found) return undefined;
        fits.set(listKind(url), part);
        parts.push(answer.data);
        done += part;
        // The page is complete, or the list ended within it.
        if (done >= size || found.length < part) return { tool: answer.tool, status: 200, data: merge(parts) };
        batch = PARALLEL_PARTS;
      }
    }
    return undefined;
  }

  async function attempt(endpoint: string, signal?: AbortSignal): Promise<WebAttempt> {
    const url = new URL(endpoint, API);
    const size = Number(url.searchParams.get("per_page") ?? 0);
    const page = Number(url.searchParams.get("page") ?? 1);
    const paged = Number.isInteger(size) && size > 1 && Number.isInteger(page) && page > 0;
    // A kind of list that needed smaller pages before probably needs them again.
    const fit = paged ? fits.get(listKind(url)) : undefined;
    const split = fit !== undefined && fit < size;
    const failures: Failures = new Map();
    let answer = split ? TOO_LARGE : await read(url.href, failures, signal);
    if (tooLarge(answer)) {
      const part = paged ? divisorBelow(size, split ? fit + 1 : size) : 0;
      answer = part ? await readParts(url, size, page, part, split && part === fit, failures, signal) : undefined;
    }
    const served = answer && !tooLarge(answer) ? answer : undefined;
    for (const entry of readers) {
      if (served?.tool === entry.reader.name) {
        entry.failures = 0;
        entry.rest = 0;
      } else if (failures.has(entry)) failed(entry, failures.get(entry)!);
    }
    if (served) return { answer: { ...served, headers: pageHeaders(endpoint, served.data) } };
    // The tools in use: those of the first tier that has any left. A tool that rests is asked again when
    // its rest ends, and one that just failed after a short pause; one that found the read too large
    // would find it so again.
    const live = tiers.find(tier => !tier.every(entry => entry.disabled))?.filter(entry => !entry.disabled) ?? [];
    const resting = (entry: Entry) => now() < entry.restUntil;
    if (!live.length || (!failures.size && !live.some(resting))) return {};
    const next = Math.min(...live.map(entry => (resting(entry) ? entry.restUntil : now() + RETRY_MS)));
    return { retryIn: Math.max(0, next - now()) };
  }

  return {
    tools: tiers[0].map(entry => entry.reader.name),
    standby: tiers
      .slice(1)
      .flat()
      .map(entry => entry.reader.name),
    notes,
    attempt,
  };
}

// Lists of the same kind, such as any issue's comments, have the same path but for numbers.
const listKind = (url: URL) => url.pathname.replace(/\d+/g, "N");

// The largest page size below `limit` that divides both the page size and the rows already read, or 0.
function divisorBelow(size: number, limit: number, done = 0): number {
  for (let part = Math.min(limit, size) - 1; part > 0; part--) if (size % part === 0 && done % part === 0) return part;
  return 0;
}
