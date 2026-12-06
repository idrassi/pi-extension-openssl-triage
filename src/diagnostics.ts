// Copyright 2026 Mounir IDRASSI
// SPDX-License-Identifier: Apache-2.0

import type { ProviderResponse, StopReason } from "@earendil-works/pi-ai";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { httpStatusInError, isBillingFailure } from "./retry.ts";
import { atomicWrite } from "./storage.ts";
import { compact } from "./util.ts";
import type { RunStats } from "./workflow.ts";

export type ModelFailure = {
  model: string;
  respondingModel?: string;
  request: number;
  issues: number[];
  stopReason?: StopReason;
  lastHttpStatus?: number;
  lastRequestId?: string;
  responseId?: string;
};

export class ModelRequestError extends Error {
  readonly diagnostic: ModelFailure;
  readonly providerExcerpt?: string;
  constructor(message: string, diagnostic: ModelFailure, providerExcerpt?: string) {
    super(message);
    this.name = "ModelRequestError";
    this.diagnostic = diagnostic;
    this.providerExcerpt = providerExcerpt;
  }
}

const MAX_DETAIL = 600;
// A credential-like key, then ":" or "=", then its quoted or bare value.
const SECRET_FIELD = new RegExp(
  String.raw`(["']?(?:authorization|(?:x[-_])?api[-_]?key|(?:access|refresh)[-_]?token|password|secret)["']?\s*[:=]\s*)` +
    String.raw`(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|(?:(?:Bearer|Basic)\s+)?[^\s"',;}]+)`,
  "gi",
);

export function diagnosticText(value: string): string {
  let text = stripTerminalSequences(value)
    .replace(/[\x00-\x1f\x7f-\x9f]+/g, " ")
    .trim();
  // Provider URLs are dropped: query strings and paths sometimes contain credentials.
  text = text
    .replace(/https?:\/\/[^\s<>"']+/gi, "[URL omitted]")
    .replace(SECRET_FIELD, "$1[redacted]")
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=:-]+/gi, "$1 [redacted]")
    .replace(/\b(?:sk-|gh[pousr]_|github_pat_)[\w-]{8,}/gi, "[redacted]");
  for (const [key, secret] of Object.entries(process.env)) {
    // Custom providers may use environment-backed keys with provider-specific names.
    if (secret && secret.length >= 6 && /(?:API_?KEY|TOKEN|SECRET|PASSWORD|CREDENTIALS?|AUTHORIZATION)$/i.test(key)) {
      text = text.replaceAll(secret, "[redacted]");
    }
  }
  return text.length > MAX_DETAIL ? `${text.slice(0, MAX_DETAIL)}…` : text;
}

export function diagnosticId(value: string | undefined): string | undefined {
  if (!value || !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(value)) return undefined;
  return diagnosticText(value) === value ? value : undefined;
}

export function responseDiagnostic(response: ProviderResponse): Pick<ModelFailure, "lastHttpStatus" | "lastRequestId"> {
  const ids = ["x-request-id", "request-id", "x-goog-request-id", "x-amzn-requestid", "x-amz-request-id"];
  const requestId = Object.entries(response.headers).find(([key]) => ids.includes(key.toLowerCase()))?.[1];
  return {
    lastHttpStatus:
      Number.isInteger(response.status) && response.status >= 100 && response.status <= 599
        ? response.status
        : undefined,
    lastRequestId: diagnosticId(requestId),
  };
}

// Keep arbitrary provider prose out of persisted diagnostics and routine UI. A provider may
// echo credentials, request text, or tool calls in its error even after pattern-based redaction.
export function describeProviderFailure(message: string | undefined, lastHttpStatus?: number): string {
  const text = message?.trim() ?? "";
  const statusInMessage = httpStatusInError(text);
  if (lastHttpStatus === 401 || lastHttpStatus === 403) return "Provider authentication or access was rejected.";
  if (lastHttpStatus === 402 || statusInMessage === 402 || isBillingFailure(text)) {
    return "Provider billing or quota limit.";
  }
  if (statusInMessage === 429 || /rate.limit|too many requests|throttl/i.test(text)) {
    return "Provider rate limit or throttling.";
  }
  if (statusInMessage === 408 || statusInMessage === 504 || /timed?\s*out|timeout|ETIMEDOUT/i.test(text)) {
    return "Provider request timed out.";
  }
  if (
    /ECONN(?:RESET|REFUSED)|EAI_AGAIN|ENOTFOUND|connection (?:error|reset|closed)|fetch failed|socket hang up|stream (?:ended|closed|terminated|interrupted|reset)|unexpected end of (?:stream|response)/i.test(
      text,
    )
  ) {
    return "Provider connection or response stream was interrupted.";
  }
  if (/invalid (?:api.?key|credential)|authentication failed|no api key/i.test(text)) {
    return "Provider authentication or access was rejected.";
  }
  if (/model not found|no available (?:providers|endpoints)/i.test(text)) {
    return "Provider endpoint or model was unavailable.";
  }
  if (/invalid request|unsupported parameter/i.test(text)) return "Provider rejected the request parameters or input.";
  // A provider may retry inside one request; use earlier HTTP metadata only as a fallback.
  const status = statusInMessage || lastHttpStatus;
  if (status === 429) return "Provider rate limit or throttling.";
  if (status === 402) return "Provider billing or quota limit.";
  if (status === 401 || status === 403) return "Provider authentication or access was rejected.";
  if (status === 408 || status === 504) return "Provider request timed out.";
  if (status === 404) return "Provider endpoint or model was unavailable.";
  if (status === 400 || status === 422) return "Provider rejected the request parameters or input.";
  if (status && status >= 500) return "Provider or upstream service returned a server error.";
  return text ? "Provider returned an unclassified error." : "No provider error detail was returned.";
}

// Several adapters prefix a JSON error envelope with a status code. Only the envelope's error
// message is kept, never the raw body or an echoed request.
export function providerDetail(message: string | undefined): string | undefined {
  if (!message?.trim()) return undefined;
  const json = message.indexOf("{");
  if (json === -1) return diagnosticText(message) || undefined;
  let detail: unknown;
  try {
    const envelope = JSON.parse(message.slice(json));
    detail = typeof envelope.error === "string" ? envelope.error : (envelope.error?.message ?? envelope.message);
  } catch {}
  const text = typeof detail === "string" && detail.trim() ? detail : message.slice(0, json);
  return diagnosticText(text) || undefined;
}

export type RunOutcome = {
  message: string;
  ok: boolean;
  cancelled?: boolean;
  modelFailure?: ModelFailure;
  /** For on-demand inspection in the live session only. Never serialize this. */
  providerExcerpt?: string;
};

const milliseconds = (duration?: number) => (duration === undefined ? undefined : Math.round(duration));

export async function saveRunDiagnostics(
  path: string,
  scope: { checkout: string; start: number; end?: number },
  stats: RunStats,
  outcome: RunOutcome,
): Promise<void> {
  const { requests, reused, waits, web, webNotes } = stats.github;
  const record = {
    version: 1,
    recordedAt: new Date().toISOString(),
    ...scope,
    outcome: outcome.ok ? "complete" : outcome.cancelled ? "cancelled" : "failed",
    message: diagnosticText(outcome.message),
    activity: stats.status,
    detail: stats.detail,
    durationMs: milliseconds(stats.duration),
    usage: stats.total,
    github: compact({ requests, reused, waits, web, webNotes: webNotes?.length ? webNotes : undefined }),
    // Repair and verification notes were sanitized when recorded; they can quote a few words of a response.
    passes: stats.passes.map(({ pass, index, duration, usage, retries, repairs, verifications }) =>
      compact({
        ...pass,
        index,
        durationMs: milliseconds(duration),
        usage,
        retries,
        repairs,
        verifications: verifications?.length ? verifications : undefined,
      }),
    ),
    modelFailure: outcome.modelFailure,
  };
  await atomicWrite(path, JSON.stringify(record, null, 2) + "\n");
}
