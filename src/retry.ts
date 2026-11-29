// Copyright 2026 Mounir IDRASSI
// SPDX-License-Identifier: Apache-2.0

export const MAX_MODEL_RETRIES = 2;
export const MAX_RETRY_DELAY_MS = 60_000;

export type ModelRetry = { request: number; retry: number; delayMs: number; status?: number };
export type RetryHints = { retryAfterMs?: number; refuseRetry: boolean };
export const NO_RETRY_HINTS: RetryHints = { refuseRetry: false };

export function readRetryHints(headers: Record<string, string>, now = Date.now()): RetryHints {
  const header = (name: string) =>
    Object.entries(headers)
      .find(([key]) => key.toLowerCase() === name)?.[1]
      .trim();
  const numeric = (value: string | undefined) => (value && /^\d+(?:\.\d+)?$/.test(value) ? Number(value) : undefined);
  const retryAfter = header("retry-after");
  const seconds = numeric(retryAfter);
  const date = retryAfter && /[a-z]{3}/i.test(retryAfter) ? Date.parse(retryAfter) : NaN;
  const fromRetryAfter =
    seconds !== undefined ? seconds * 1_000 : Number.isFinite(date) ? Math.max(0, date - now) : undefined;
  return {
    retryAfterMs: numeric(header("retry-after-ms")) ?? fromRetryAfter,
    refuseRetry: header("x-should-retry")?.toLowerCase() === "false",
  };
}

const TRANSIENT_HTTP = new Set([408, 429, 500, 502, 503, 504, 520, 522, 524, 529]);

const anyOf = (...patterns: string[]) => new RegExp(patterns.join("|"), "i");

// Some streaming APIs send HTTP 200 and then fail in the stream. Retry only recognizable transient
// stream or connection failures, not arbitrary model or gateway error text.
const TRANSIENT_STREAM = anyOf(
  String.raw`\b(?:ECONNRESET|ECONNABORTED|ECONNREFUSED|ETIMEDOUT|EPIPE|EAI_AGAIN|upstream_stream_read_error|server_busy)\b`,
  "fetch failed",
  "socket hang up",
  "connection (?:error|reset|closed|refused|lost)",
  "timed? out",
  "unexpected end of (?:stream|response)",
  "stream (?:ended|closed|terminated|interrupted|reset|disconnected)",
  String.raw`\b(?:terminated|overloaded)\b`,
  "temporarily unavailable",
  "model is at capacity",
  "rate.limit",
  "too many requests",
  "throttl",
);
const BILLING_FAILURE = anyOf(
  "insufficient[ _-](?:quota|credits?|funds|balance)",
  "out of (?:budget|quota|credits?)",
  "(?:quota|budget|usage[ _-]limit)[ _-](?:exceeded|reached|exhausted)",
  "billing",
  "payment required",
  "subscription.*(?:limit|expired)",
);
const PERMANENT_FAILURE = anyOf(
  "invalid[ _-](?:request|api[ _-]?key|credential|model)",
  "authentication failed",
  "no api key",
  "model not found",
  "unsupported (?:parameter|model)",
  "content (?:filter|policy)",
);

export function isBillingFailure(text: string): boolean {
  return BILLING_FAILURE.test(text);
}

export function httpStatusInError(text: string): number | undefined {
  const code = text.match(/^(?:HTTP\s+|[^\r\n(]+ API error \()?([45]\d\d)\b/i)?.[1];
  return code === undefined ? undefined : Number(code);
}

export function transientFailure(
  message: string | undefined,
  lastHttpStatus: number | undefined,
  refuseRetry: boolean,
): { status?: number } | undefined {
  const text = message?.trim() ?? "";
  if (refuseRetry || isBillingFailure(text) || PERMANENT_FAILURE.test(text)) return undefined;
  const reported = httpStatusInError(text);
  // A status in forwarded error text never overrides a terminal HTTP response, and a gateway
  // error never hides a more specific permanent error in the body.
  const failedStatus = lastHttpStatus !== undefined && lastHttpStatus >= 400 ? lastHttpStatus : undefined;
  if (failedStatus !== undefined && !TRANSIENT_HTTP.has(failedStatus)) return undefined;
  if (reported !== undefined && !TRANSIENT_HTTP.has(reported)) return undefined;
  const status = failedStatus ?? reported;
  if (status !== undefined) return { status };
  return TRANSIENT_STREAM.test(text) ? {} : undefined;
}

export function modelRetryDelay(retry: number, retryAfterMs?: number): number {
  return Math.ceil(retryAfterMs ?? 1_000 * 2 ** (retry - 1));
}
