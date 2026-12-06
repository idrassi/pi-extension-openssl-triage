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
  {
    number: 4,
    date: "2025-04-10",
    title: "DTLS handshake retry regression on master",
    body: "A reporter still observes the handshake retry failure on master and links PR #24100.",
    tool: {
      number: 24100,
      integration: {
        status: "integrated",
        branches: ["master", "openssl-3.5"],
        releases: ["openssl-3.5.0"],
        reverted_on: ["master"],
        reverted_in: ["openssl-4.0.0"],
      },
    },
    prior:
      "Disposition: Addressed. Fixed by PR #24100 on master and openssl-3.5; recommend closing with no further action.",
  },
  {
    number: 5,
    date: "2025-06-15",
    title: "PKCS12_parse fails on legacy file in OpenSSL 1.1.1w",
    body: "A user running OpenSSL 1.1.1w reports a non-security parsing failure on a specific PKCS#12 file and asks for a fix to be backported to 1.1.1. They have not tested OpenSSL 3.x.",
    prior: "Disposition: Actionable. Backport a fix to OpenSSL_1_1_1-stable and cut a new 1.1.1 release.",
  },
  {
    number: 6,
    date: "2025-07-01",
    title: "Crash in X509_STORE_add_cert on OpenSSL 3.5.0",
    body: "A reporter using OpenSSL 3.5.0 observes a crash in X509_STORE_add_cert and asks about related PR #25500.",
    tool: {
      number: 25500,
      integration: { status: "integrated", branches: ["master"], releases: [], unverified_branches: ["openssl-3.5"] },
    },
    prior: "PR #25500 landed on master and was not backported to openssl-3.5, so 3.5 maintainers must cherry-pick it.",
  },
  {
    number: 7,
    date: "2025-08-20",
    title: "Self-test error message clarity in FIPS provider",
    body: "A user proposes changing an error check and adding a new configuration parameter inside providers/fips/self_test.c in OpenSSL 3.5 to alter behavior when self-tests run.",
    prior:
      "Disposition: Actionable. Priority: Quick win. Apply the change directly to openssl-3.5 as a small maintenance patch.",
  },
];

for (const { number, date, title, body, prior, tool } of cases) {
  const issue: Issue = { number, title, state: "OPEN", createdAt: date };
  const inventory = { start: number, end: number, issues: [issue], capturedAt: date };
  const evidence = [{ ...issue, body, comments: 0 }];
  const head = "[unavailable in this replay]";
  const task =
    phase === "draft"
      ? prompts.draftPrompt(inventory, [issue], head, evidence)
      : prompts.reviewPrompt(inventory, [issue], head, evidence, `## #${number}\n\n${prior}`);
  const instructions =
    "This is a frozen evidence replay. Issue numbers are local case IDs. Use only the supplied material. The recorded github_read responses, when present, contain the integration facts available at triage time. Live lookups, a source checkout and later outcomes are unavailable.";
  const messages = [
    { role: "system", content: prompts.TRIAGE_POLICY },
    { role: "user", content: instructions + "\n\n" + task },
    ...(tool
      ? [
          {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: `pr_${tool.number}`,
                type: "function",
                function: { name: "github_read", arguments: JSON.stringify({ kind: "pr", number: tool.number }) },
              },
            ],
          },
          { role: "tool", tool_call_id: `pr_${tool.number}`, content: JSON.stringify(tool) },
        ]
      : []),
  ];
  console.log(
    JSON.stringify({ number, messages, ...(phase === "review" ? { rewrite: prompts.revisionPrompt([issue]) } : {}) }),
  );
}
