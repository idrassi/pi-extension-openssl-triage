// Copyright 2026 Mounir IDRASSI
// SPDX-License-Identifier: Apache-2.0

import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type Model,
  type Usage,
} from "@earendil-works/pi-ai";
import type { Inventory } from "../src/github.ts";
import type { IntegrationLookup } from "../src/integration.ts";
import type { Checkout } from "../src/source.ts";

export const checkout: Checkout = { root: "/unchanged", head: "a".repeat(40) };
export const inventory: Inventory = {
  start: 10,
  end: 18,
  capturedAt: "2026-01-01T00:00:00Z",
  issues: [10, 11, 12, 13, 14, 15, 17, 18].map(number => ({
    number,
    title: `Public issue ${number}`,
    state: number === 13 ? "CLOSED" : "OPEN",
    createdAt: "2025-12-18T00:00:00Z",
  })),
};
// Integration facts for a checkout whose branches match openssl/openssl and hold none of the PRs.
export const integration: IntegrationLookup = {
  prs: async () => new Map(),
  commits: async () => new Map(),
  baseline: async () => ({ fetched: true, compared: true, gaps: [] }),
};
export const issueEvidence = new Map(
  inventory.issues.map(issue => [
    issue.number,
    { number: issue.number, body: `Full body for issue #${issue.number}.` },
  ]),
);
export const model: Model<"openai-completions"> = {
  provider: "test-provider",
  id: "test-model",
  name: "Test model",
  api: "openai-completions",
  baseUrl: "https://example.invalid",
  reasoning: false,
  input: ["text"],
  contextWindow: 128_000,
  maxTokens: 8_192,
  cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
};
export const usage: Usage = {
  input: 10,
  output: 20,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 30,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.01, totalFromProvider: true },
};

export function assessmentMarkdown(
  number: number | string,
  summary: string,
  overrides: Partial<Record<string, string>> = {},
): string {
  const fields = {
    Area: "Other",
    Disposition: "Actionable",
    Priority: "Review",
    Confidence: "Medium",
    Summary: summary,
    "Validity and impact": "Fixture assessment; inspection only.",
    "Related issues and PRs": "No convincing match found in fixture searches.",
    "Next action": "Review the fixture finding.",
    References: "None beyond the issue itself",
    ...overrides,
  };
  return [`## #${number}`, "", ...Object.entries(fields).map(([label, value]) => `- **${label}:** ${value}`)].join(
    "\n",
  );
}

export function fakeStream(
  content: AssistantMessage["content"],
  stopReason: AssistantMessage["stopReason"] = "stop",
  chosen: Model<any> = model,
  errorMessage?: string,
) {
  const stream = createAssistantMessageEventStream();
  const message: AssistantMessage = {
    role: "assistant",
    api: chosen.api,
    provider: chosen.provider,
    model: chosen.id,
    content,
    stopReason,
    errorMessage,
    timestamp: Date.now(),
    usage,
  };
  if (stopReason === "aborted" || stopReason === "error") {
    stream.push({ type: "error", reason: stopReason, error: message });
  } else if (stopReason !== "pending") {
    stream.push({ type: "start", partial: { ...message, stopReason: "pending", content: [] } });
    stream.push({ type: "done", reason: stopReason, message });
  }
  return stream;
}
