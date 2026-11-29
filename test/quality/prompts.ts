// Copyright 2026 Mounir IDRASSI
// SPDX-License-Identifier: Apache-2.0

// Generate frozen inputs locally. The grader's sources and outcomes live in README.md.
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { Issue } from "../../src/github.ts";

const [phase = "draft", promptModule] = process.argv.slice(2);
if ((phase !== "draft" && phase !== "review") || process.argv.length > 4) {
  throw new Error("Usage: node test/quality/prompts.ts [draft|review] [path/to/src/prompts.ts]");
}
const prompts: typeof import("../../src/prompts.ts") = promptModule
  ? await import(pathToFileURL(resolve(promptModule)).href)
  : await import("../../src/prompts.ts");

const cases = [
  {
    number: 1,
    date: "2023-01-12",
    title: "Certificate policy setting differs from the manual",
    body: "The API manual says that adding a certificate policy also enables checking it. An application relying on that promise observes that verification leaves the check disabled.",
    prior: "A documentation edit would close the issue. Application maintainers have nothing to review.",
  },
  {
    number: 2,
    date: "2026-05-28",
    title: "Consumer fails to link using OpenSSL's CMake package",
    body: "A Fedora 44 user reports that the OpenSSL 3.5.5 development package in CMake CONFIG mode supplies only libssl in OPENSSL_LIBRARIES. Their application also needs libcrypto and the link fails. They report that using the two explicit library targets works.",
    prior: "All applications on Fedora 44 that use either OpenSSL shared library are affected at runtime.",
  },
  {
    number: 3,
    date: "2020-01-07",
    title: "Inconsistent CLI option diagnostics",
    body: "Several openssl subcommands reject the same unrecognised option. The wording differs, one diagnostic repeats a word and only some commands print a help hint.",
    prior: "The TLS library should change its error handling because s_client is among the affected commands.",
  },
];

for (const { number, date, title, body, prior } of cases) {
  const issue: Issue = { number, title, state: "OPEN", createdAt: date };
  const inventory = { start: number, end: number, issues: [issue], capturedAt: date };
  const evidence = [{ ...issue, body, comments: 0 }];
  const head = "[unavailable in this replay]";
  const task =
    phase === "draft"
      ? prompts.draftPrompt(inventory, [issue], head, evidence)
      : prompts.reviewPrompt(inventory, [issue], head, evidence, `## #${number}\n\n${prior}`);
  const instructions =
    "This is a frozen evidence replay. Issue numbers are local case IDs. Use only the supplied material. Lookup tools, a source checkout and later outcomes are unavailable.";
  const messages = [
    { role: "system", content: prompts.TRIAGE_POLICY },
    { role: "user", content: instructions + "\n\n" + task },
  ];
  console.log(
    JSON.stringify({ number, messages, ...(phase === "review" ? { rewrite: prompts.revisionPrompt([issue]) } : {}) }),
  );
}
