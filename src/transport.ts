// Copyright 2026 Mounir IDRASSI
// SPDX-License-Identifier: Apache-2.0

import { execFile } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { compact, MINUTE_MS } from "./util.ts";
import type { WebFallback } from "./web.ts";

const exec = promisify(execFile);
const HOST = "github.com";
const API_BASE = "https://api.github.com/";
const MAX_HTTP_BYTES = 16 * 1024 * 1024;
// A request waits for a spent rate-limit window to reset instead of failing: a model cannot wait out
// a limit itself, so a failed read would silently cost it evidence. No window is over an hour.
export const MAX_GITHUB_WAIT_MS = 61 * MINUTE_MS;
// GitHub's advice when a secondary limit names no wait: at least a minute, then longer.
const SECONDARY_WAIT_MS = MINUTE_MS;
const LIMIT_RETRIES = 3;

export type Command = (
  bin: "gh" | "curl" | "git",
  args: string[],
  options?: { cwd?: string; signal?: AbortSignal; input?: string; maxBuffer?: number; env?: Record<string, string> },
) => Promise<{ stdout: string; stderr: string; code: number }>;

/** The command produced more output than its `maxBuffer` allows. */
export class OutputLimitError extends Error {}

export const command: Command = async (bin, args, options) => {
  const { input, maxBuffer, env, ...opts } = options ?? {};
  opts.signal?.throwIfAborted();
  try {
    const running = exec(bin, args, {
      ...opts,
      encoding: "utf8",
      shell: false,
      timeout: 30_000,
      maxBuffer: maxBuffer ?? (bin === "git" ? 2 * 1024 * 1024 : MAX_HTTP_BYTES),
      env: {
        ...process.env,
        GH_PROMPT_DISABLED: "1",
        GH_NO_UPDATE_NOTIFIER: "1",
        GH_DEBUG: "",
        GIT_OPTIONAL_LOCKS: "0",
        GIT_NO_LAZY_FETCH: "1",
        GIT_NO_REPLACE_OBJECTS: "1",
        GIT_TERMINAL_PROMPT: "0",
        ...env,
      },
    });
    if (input !== undefined) {
      running.child.stdin?.on("error", () => {}); // The child may exit before reading stdin.
      running.child.stdin?.end(input);
    }
    return { ...(await running), code: 0 };
  } catch (error) {
    opts.signal?.throwIfAborted();
    const err = error as NodeJS.ErrnoException & { stdout?: string; stderr?: string };
    if (typeof err.code === "number") return { stdout: err.stdout ?? "", stderr: err.stderr ?? "", code: err.code };
    if (err.code === "ENOENT") throw new Error(`${bin} not found on Pi’s PATH`);
    if (err.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
      throw new OutputLimitError(`${bin} output exceeded its limit`);
    }
    throw new Error(`${bin} request timed out or exceeded its output limit`);
  }
};

export class GithubHttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export type GithubResponse = { status: number; headers: Headers; data: unknown };
export type GithubTransport = {
  readonly label: string;
  get: (endpoint: string, signal?: AbortSignal) => Promise<GithubResponse>;
  // Extension-owned inventory only. Never passed through as a model-facing tool.
  readonly query?: (query: string, signal?: AbortSignal) => Promise<GithubResponse>;
};

type Resource = "core" | "search" | "graphql";
/**
 * A pause for a GitHub rate limit. `until` is on the `now` clock, which defaults to performance.now().
 * `reader` marks a pause until a web reader tool is tried again, before the limit resets.
 */
export type GithubWait = { resource: Resource; until: number; secondary: boolean; reader?: boolean };
export type GithubOptions = {
  /** Called when a request starts waiting for a rate limit, and with undefined when the wait ends. */
  onWait?: (wait: GithubWait | undefined) => void;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  now?: () => number;
  /** Reads a REST GET through a web reader tool when its rate limit is spent, before waiting for it. */
  web?: WebFallback;
  /** Called with the tool's name when the web fallback answered a request. */
  onWeb?: (tool: string) => void;
  /** Direct HTTP for timeline pages, whose cross-references do not identify the target repository. */
  fetch?: typeof fetch;
};

function count(headers: Headers, name: string): number | undefined {
  const value = headers.get(name)?.trim();
  return value && /^\d{1,15}$/.test(value) ? Number(value) : undefined;
}

// Time until a window resets, by GitHub's clock (its Date header) so local clock skew cannot
// shorten it. The Date header is rounded down to the second and the reset second has to pass.
function untilReset(headers: Headers): number | undefined {
  const reset = count(headers, "x-ratelimit-reset");
  if (reset === undefined) return undefined;
  const date = Date.parse(headers.get("date") ?? "");
  return Math.max(0, reset * 1_000 - (Number.isFinite(date) ? date : Date.now())) + 1_000;
}

function rateLimited(status: number, headers: Headers, body: string): boolean {
  if (status === 429) return true;
  if (status !== 403) return false;
  return count(headers, "x-ratelimit-remaining") === 0 || headers.has("retry-after") || /rate limit/i.test(body);
}

// What GitHub asks of a refused request: its Retry-After, or the reset of a spent window, or else a
// minute, doubling on each further refusal. A secondary limit is one that leaves the window unspent.
function limitWait(headers: Headers, refusals: number): { ms: number; secondary: boolean } {
  const secondary = count(headers, "x-ratelimit-remaining") !== 0;
  const after = count(headers, "retry-after");
  const reset = secondary ? undefined : untilReset(headers);
  if (after === undefined && reset === undefined) return { ms: SECONDARY_WAIT_MS * 2 ** refusals, secondary };
  return { ms: Math.max((after ?? 0) * 1_000, reset ?? 0), secondary };
}

const RESOURCE_NAMES: Record<Resource, string> = { core: "API", search: "search", graphql: "GraphQL" };
export const limitName = (resource: Resource) => `${RESOURCE_NAMES[resource]} rate limit`;

function parseResponse(stdout: string): { status: number; headers: Headers; body: string } | undefined {
  // Skip interim HTTP headers, e.g. 100 Continue for a POST.
  let rest = stdout;
  while (true) {
    const separator = /\r?\n\r?\n/.exec(rest);
    if (!separator) return undefined;
    const [statusLine, ...lines] = rest.slice(0, separator.index).split(/\r?\n/);
    const code = /^HTTP\/\S+ (\d{3})(?: |$)/.exec(statusLine)?.[1];
    if (!code) return undefined;
    const status = Number(code);
    rest = rest.slice(separator.index + separator[0].length);
    if (status < 200) continue;
    const headers = new Headers();
    for (const line of lines) {
      const colon = line.indexOf(":");
      if (colon > 0) headers.append(line.slice(0, colon), line.slice(colon + 1).trim());
    }
    return { status, headers, body: rest };
  }
}

function apiError(status: number): Error {
  // GitHub answers a moved issue's URL with a redirect. curl does not follow it, and gh does not
  // when GitHub withholds the destination.
  if (status >= 300 && status < 400) {
    return new GithubHttpError(
      status,
      `GitHub says this item has moved out of openssl/openssl (HTTP ${status}), so it was not read.`,
    );
  }
  if (status === 401) {
    return new GithubHttpError(
      status,
      "GitHub API rejected the credentials (HTTP 401). Check gh auth status or fix or unset GH_TOKEN/GITHUB_TOKEN.",
    );
  }
  return new GithubHttpError(status, `GitHub read failed (HTTP ${status}). Check repository access and connectivity.`);
}

export async function selectGithubTransport(
  signal: AbortSignal,
  onProgress: (message: string) => void,
  cmd: Command = command,
  env: NodeJS.ProcessEnv = process.env,
  options: GithubOptions = {},
): Promise<GithubTransport> {
  const {
    onWait,
    onWeb,
    web,
    sleep = (ms, wait) => delay(ms, undefined, { signal: wait }),
    now = () => performance.now(),
  } = options;
  onProgress(`Checking GitHub CLI authentication for ${HOST}`);
  signal.throwIfAborted();
  let ghReady = false;
  try {
    // Do not log the authentication output or pass it to a model.
    ghReady = (await cmd("gh", ["auth", "status", "--hostname", HOST], { signal })).code === 0;
  } catch {
    signal.throwIfAborted();
  }
  signal.throwIfAborted();

  let token = ghReady ? undefined : env.GH_TOKEN || env.GITHUB_TOKEN || undefined;
  if (!ghReady) {
    onProgress("Authenticated gh unavailable; checking curl fallback");
    try {
      if ((await cmd("curl", ["--disable", "--version"], { signal })).code !== 0) throw new Error("curl did not start");
    } catch {
      signal.throwIfAborted();
      throw new Error(
        "No usable GitHub client. Install curl, or install gh and run `gh auth login --hostname github.com`.",
      );
    }
    if (token && !/^[A-Za-z0-9._-]{1,1024}$/.test(token)) {
      onProgress("Ignoring invalid token format; using anonymous curl");
      token = undefined;
    }
  }
  signal.throwIfAborted();
  const label = () => (ghReady ? "authenticated gh" : token ? "authenticated curl" : "anonymous curl");
  const signIn = () => (ghReady || token ? "" : ", or sign in with gh for higher limits");
  // What is left of each rate-limit window, from the latest response that reported it.
  const windows = new Map<Resource, { remaining: number; resetAt: number; secondary?: boolean }>();

  // gh follows redirects. Some timeline events identify only the linking issue, so
  // their payload cannot establish which repository actually served the page.
  let ghToken: string | undefined;
  async function directTimeline(url: URL, requestSignal: AbortSignal) {
    if (!ghToken) {
      const auth = await cmd("gh", ["auth", "token", "--hostname", HOST], { signal: requestSignal });
      if (auth.code !== 0 || !/^[A-Za-z0-9._-]{1,1024}$/.test(auth.stdout.trim())) {
        throw new Error("Could not obtain GitHub authentication for the timeline read.");
      }
      ghToken = auth.stdout.trim();
    }
    const response = await (options.fetch ?? fetch)(url, {
      signal: AbortSignal.any([requestSignal, AbortSignal.timeout(25_000)]),
      redirect: "manual",
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${ghToken}`,
        "User-Agent": "pi-openssl-triage",
      },
    });
    if (
      (response.status >= 300 && response.status < 400) ||
      response.redirected ||
      (response.url && response.url !== url.href)
    ) {
      await response.body?.cancel();
      throw apiError(response.status >= 300 && response.status < 400 ? response.status : 301);
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    if (response.body) {
      for await (const chunk of response.body) {
        size += chunk.byteLength;
        if (size > MAX_HTTP_BYTES) throw new OutputLimitError("GitHub timeline exceeded its output limit");
        chunks.push(chunk);
      }
    }
    return { status: response.status, headers: response.headers, body: Buffer.concat(chunks).toString("utf8") };
  }

  async function pause(resource: Resource, ms: number, secondary: boolean, waitSignal: AbortSignal, reader = false) {
    if (ms > MAX_GITHUB_WAIT_MS) {
      const until = new Date(Date.now() + ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
      throw new Error(
        `GitHub's ${limitName(resource)} is used up until ${until}, longer than the extension waits. Try again then${signIn()}.`,
      );
    }
    onWait?.(compact({ resource, until: now() + ms, secondary, reader: reader || undefined }));
    try {
      await sleep(ms, waitSignal);
    } finally {
      onWait?.(undefined);
    }
  }

  async function readApi(endpoint: string, url: URL, requestSignal: AbortSignal, query?: string) {
    if (ghReady && url.pathname.endsWith("/timeline")) {
      return { code: 0, response: await directTimeline(url, requestSignal) };
    }
    const method = query === undefined ? "GET" : "POST";
    const result = ghReady
      ? await cmd(
          "gh",
          [
            "api",
            "--hostname",
            HOST,
            "--method",
            method,
            "--include",
            endpoint,
            ...(query === undefined ? [] : ["--raw-field", `query=${query}`]),
          ],
          { signal: requestSignal },
        )
      : await cmd(
          "curl",
          [
            "--disable",
            "--silent",
            "--show-error",
            "--include",
            "--suppress-connect-headers",
            "--globoff",
            "--proto",
            "=https",
            "--connect-timeout",
            "8",
            "--max-time",
            "25",
            "--max-filesize",
            String(MAX_HTTP_BYTES),
            "--request",
            method,
            "--header",
            "Accept: application/vnd.github+json",
            "--header",
            "User-Agent: pi-openssl-triage",
            ...(token ? ["--header", "@-"] : []),
            ...(query === undefined
              ? []
              : ["--header", "Content-Type: application/json", "--data-raw", JSON.stringify({ query })]),
            "--url",
            url.href,
          ],
          { signal: requestSignal, ...(token ? { input: `Authorization: Bearer ${token}\n` } : {}) },
        );
    return { code: result.code, response: parseResponse(result.stdout) };
  }

  async function request(endpoint: string, requestSignal?: AbortSignal, query?: string): Promise<GithubResponse> {
    // Paths and request methods are constructed by the extension. Defend the fixed HTTPS origin
    // before executing curl; don't follow redirects or load user curl config.
    const url = new URL(endpoint, API_BASE);
    const validPath =
      /^(?:repos\/openssl\/openssl\/(?:issues(?:\/\d+(?:\/(?:comments|timeline))?)?|pulls\/\d+(?:\/(?:files|comments))?)|search\/issues)(?:\?|$)/;
    if (url.origin + "/" !== API_BASE || !(query === undefined ? validPath.test(endpoint) : endpoint === "graphql")) {
      throw new Error("Unexpected GitHub API endpoint");
    }
    if (query !== undefined && !ghReady && !token) throw new Error("GitHub GraphQL requires authentication");
    const resource: Resource = query !== undefined ? "graphql" : endpoint.startsWith("search/") ? "search" : "core";
    const timeline = url.pathname.endsWith("/timeline");
    let refusals = 0;
    while (true) {
      // Hold a request while its window is spent, rather than spend a refusal on it. A window
      // too long to wait for stays, so later requests fail without asking GitHub again.
      const window = windows.get(resource);
      if (window && window.remaining <= 0) {
        const ms = window.resetAt - now();
        if (ms > 0) {
          // A web reader tool fetches public GETs from its own network, outside this window.
          // GraphQL needs this client's authentication, so it waits.
          const read =
            query === undefined && !timeline ? await web?.attempt(endpoint, requestSignal ?? signal) : undefined;
          if (read?.answer) {
            const { answer } = read;
            onWeb?.(answer.tool);
            if (answer.status < 200 || answer.status >= 300) throw apiError(answer.status);
            return { status: answer.status, headers: answer.headers, data: answer.data };
          }
          // A reader that failed for a passing reason, or rests, is tried again when it may answer,
          // rather than the request waiting out the whole window.
          if (read?.retryIn !== undefined && read.retryIn < ms) {
            await pause(resource, read.retryIn, window.secondary ?? false, requestSignal ?? signal, true);
            continue;
          }
          await pause(resource, ms, window.secondary ?? false, requestSignal ?? signal);
        }
        if (windows.get(resource) === window) windows.delete(resource);
      }
      const { response, code } = await readApi(endpoint, url, requestSignal ?? signal, query);
      (requestSignal ?? signal).throwIfAborted();
      if (!response) {
        throw new Error(`GitHub request via ${label()} failed. Check network connectivity and GitHub access.`);
      }
      const { status, headers, body } = response;
      const remaining = count(headers, "x-ratelimit-remaining");
      const reset = untilReset(headers);
      if (remaining !== undefined && reset !== undefined) windows.set(resource, { remaining, resetAt: now() + reset });
      if (!ghReady && token && status === 401 && query === undefined) {
        onProgress("GitHub rejected the curl token; retrying anonymously");
        token = undefined;
        windows.clear(); // Anonymous requests have their own, lower limits.
        continue;
      }
      if (rateLimited(status, headers, body)) {
        if (refusals >= LIMIT_RETRIES) {
          throw new GithubHttpError(
            status,
            `GitHub still refused the request on its rate limit after ${LIMIT_RETRIES} waits (HTTP ${status}). Try again later${signIn()}.`,
          );
        }
        const { ms, secondary } = limitWait(headers, refusals);
        refusals++;
        windows.set(resource, { remaining: 0, resetAt: now() + ms, secondary });
        continue;
      }
      if (status < 200 || status >= 300) throw apiError(status);
      // gh returns nonzero on GraphQL errors but can still provide successful lookup results.
      if (code !== 0 && !(ghReady && query !== undefined)) {
        throw new Error(`GitHub response via ${label()} was incomplete.`);
      }
      let data: unknown;
      try {
        data = JSON.parse(body);
      } catch {
        throw new Error("GitHub did not return valid JSON");
      }
      const errors = (data as { errors?: unknown } | null)?.errors;
      if (code !== 0 && !(Array.isArray(errors) && errors.length)) {
        throw new Error("GitHub inventory query failed");
      }
      return { status, headers, data };
    }
  }

  return {
    get label() {
      return label();
    },
    get: (endpoint, requestSignal) => request(endpoint, requestSignal),
    get query() {
      return ghReady || token
        ? (query: string, requestSignal?: AbortSignal) => request("graphql", requestSignal, query)
        : undefined;
    },
  };
}
