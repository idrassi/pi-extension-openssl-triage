// Copyright 2026 Mounir IDRASSI
// SPDX-License-Identifier: Apache-2.0

// For a manual Pi smoke test; this provider never opens a connection.
import { getCurrentTools } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { assessmentMarkdown, fakeStream, model } from "./fixtures.ts";

export default function mockProvider(pi: ExtensionAPI) {
  const chat = {
    id: model.id,
    name: model.name,
    reasoning: true,
    input: model.input,
    cost: model.cost,
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
  };
  pi.registerProvider("triage-mock", {
    baseUrl: model.baseUrl,
    api: "openai-completions",
    apiKey: "test-only",
    models: [
      { ...chat, id: "deepseek/deepseek-v4.1-flash-1017" },
      { ...chat, id: "google/gemini-4-neon", thinkingLevelMap: { xhigh: "xhigh" } },
    ],
    streamSimple(selected, context, options) {
      const user = context.messages.at(-1);
      if (user?.role !== "user") throw new Error("Unexpected mock turn");
      const prompt =
        typeof user.content === "string"
          ? user.content
          : user.content.map(block => (block.type === "text" ? block.text : "")).join("");
      const tools = getCurrentTools(context.messages).map(tool => tool.name);
      if (!tools.includes("github_read") || tools.some(tool => ["bash", "read", "edit", "write"].includes(tool))) {
        throw new Error("Mock provider expected isolated read-only triage tools");
      }
      const ids = [...prompt.matchAll(/## #(\d+)/g)].map(match => match[1]);
      const level = options?.reasoning ?? "off";
      const text = ids.length
        ? ids.map(id => assessmentMarkdown(id, `Mock assessment by ${selected.id} (thinking: ${level}).`)).join("\n\n")
        : `Mock review memo (thinking: ${level}).`;
      return fakeStream([{ type: "text", text }], "stop", selected);
    },
  });
}
