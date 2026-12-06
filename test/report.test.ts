// Copyright 2026 Mounir IDRASSI
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { parseAssessments } from "../src/assessment.ts";
import {
  draftPrompt,
  repairPrompt,
  resumeRevisionPrompt,
  reviewPrompt,
  revisionPrompt,
  TRIAGE_POLICY,
} from "../src/prompts.ts";
import { formatReport } from "../src/report.ts";
import { assessmentMarkdown, checkout, inventory } from "./fixtures.ts";

const scope = { ...inventory, end: 13, issues: inventory.issues.slice(0, 4) };
const repository = "https://github.com/openssl/openssl";
const pr = `${repository}/pull/8`;
const comment = `${repository}/issues/7#issuecomment-123`;
const commit = `${repository}/commit/${"a".repeat(40)}`;
const related = `[PR #8](${pr}) covers part of the documented behavior.`;

test("validates the briefing fields", () => {
  const issue = scope.issues.slice(0, 1);
  const good = assessmentMarkdown(10, "A concise summary.");
  assert.equal(parseAssessments(good, issue).get(10), good);
  assert.throws(() => parseAssessments("## #10\n\nAn unstructured assessment.", issue), /missing fields/);
  assert.throws(
    () => parseAssessments(assessmentMarkdown(10, "A summary.", { Priority: "Critical" }), issue),
    /invalid Priority/,
  );
  assert.throws(() => parseAssessments(`${good}\n- **Priority:** Low`, issue), /exactly once/);
});

test("renders a topic-grouped briefing with aggregate counts and an evidence index", () => {
  const markdown = [
    assessmentMarkdown(10, "Review the interface contract.", {
      Area: "TLS / DTLS",
      "Related issues and PRs": related,
      References: `${pr}; ${comment}; ${commit}; \`doc/man3/example.pod:60-63\``,
      "Validity and impact": `A reporter also linked ${repository}/pull/9; it was not checked.`,
    }),
    assessmentMarkdown(11, "Resolve the time-sensitive documentation mismatch.", {
      Area: "QUIC",
      Priority: "Immediate",
      Disposition: "Likely duplicate",
      "Related issues and PRs": related,
      References: `${pr}; \`doc/man3/example.pod:60-63\``,
    }),
    assessmentMarkdown(12, "Tighten the wording in the manual.", {
      Area: "Build / docs / tools",
      Priority: "Quick win",
      "Next action": "Update the documentation.",
    }),
    assessmentMarkdown(13, "Closed with no follow-up.", {
      Area: "Crypto / providers",
      Disposition: "Expected behavior",
      Priority: "No action",
    }),
  ].join("\n\n");
  const report = formatReport(scope, checkout, parseAssessments(markdown, scope.issues));
  assert.match(report, /^# OpenSSL issue triage — #10 through #13\n/);
  assert.match(report, /4 issues \(3 open, 1 closed at inventory time\)/);
  const bottom = report.split("## Bottom line")[1].split("## 1.")[0];
  assert.ok(bottom.indexOf("[#11]") < bottom.indexOf("[#12]"));
  assert.ok(bottom.indexOf("[#12]") < bottom.indexOf("[#10]"));
  assert.doesNotMatch(bottom, /Closed with no follow-up/);
  assert.match(bottom, /\| Actionable \| 2 \|/);
  assert.match(bottom, /\| Likely duplicate \| 1 \|/);
  assert.match(bottom, /\| Expected behavior \| 1 \|/);
  assert.match(report, /## 1\. Duplicate and existing-PR map\n\n- \[#10\].*PR #8/);
  assert.match(report, /## \d+\. TLS \/ DTLS\n[\s\S]*?### Issue #10/);
  assert.match(report, /## \d+\. QUIC\n[\s\S]*?### Issue #11/);
  assert.match(
    report,
    /## \d+\. Closed issues in range\n[\s\S]*?### Issue #13[\s\S]*?\*\*Area:\*\* Crypto \/ providers/,
  );
  assert.match(report, /### Quick win\n\n- \[#12\]\(#triage-issue-12\) — Update the documentation\./);
  assert.match(report, /Cross-cutting observations[\s\S]*?Shared citations do not establish/);
  const references = report.split("References checked")[1];
  assert.equal(references.split(pr).length - 1, 1);
  assert.equal(references.split("doc/man3/example.pod:60-63").length - 1, 1);
  assert.ok(references.includes(comment));
  assert.ok(references.includes(`[Commit aaaaaaaaaaaa](${commit})`));
  assert.doesNotMatch(references, /\/pull\/9/);
  for (const { number } of scope.issues) {
    assert.equal(report.split(`<a name="triage-issue-${number}"></a>`).length - 1, 1);
    assert.equal(report.split(`### Issue #${number}\n`).length - 1, 1);
  }
});

test("lists every private referral by ID before five quick wins, independently of priority and issue state", () => {
  const issues = inventory.issues.slice(0, 7);
  const quickWins = issues.filter(issue => issue.number !== 13 && issue.number !== 17);
  const responses = issues.map(({ number }) => {
    if (number !== 13 && number !== 17) {
      return assessmentMarkdown(number, "Quick documentation change.", { Priority: "Quick win" });
    }
    return assessmentMarkdown(number, "Private assessment summary.", {
      Disposition: "Private security referral (scope uncertain)",
      Priority: number === 13 ? "Immediate" : "Review",
      "Affected interfaces": "`SSL_CTX_new_ex`",
      "Related issues and PRs": "#999 possible relationship",
    });
  });
  const sections = new Map([
    ...parseAssessments(responses.slice(0, 6).join("\n\n"), issues.slice(0, 6)),
    ...parseAssessments(responses[6], issues.slice(6)),
  ]);
  const report = formatReport({ ...inventory, issues }, checkout, sections);
  const bottom = report.split("## Bottom line\n\n")[1].split("### Disposition counts")[0].trim();
  const [referrals, highlights] = bottom.split("\n\n");
  assert.equal(referrals, "**Private security referrals** [#13](#triage-issue-13), [#17](#triage-issue-17)");
  assert.deepEqual(
    [...highlights.matchAll(/\[#(\d+)\]/g)].map(match => Number(match[1])),
    quickWins.map(issue => issue.number),
  );
  assert.doesNotMatch(bottom, /Private assessment summary/);
  assert.match(report, /\| Private security referral \| 2 \|/);
  for (const number of [13, 17]) {
    assert.match(sections.get(number)!, /^- \*\*Related issues and PRs:\*\* Deferred for private review$/m);
    assert.doesNotMatch(sections.get(number)!, /Affected interfaces|#999/);
  }
  const onlyReferrals = formatReport(
    { ...inventory, issues: issues.filter(issue => issue.number === 13 || issue.number === 17) },
    checkout,
    sections,
  );
  assert.match(onlyReferrals, /Related-work checks were deferred for private review/);
  assert.doesNotMatch(onlyReferrals, /No immediate, quick-win, or review/);
});

test("groups exact shared interfaces across different related PRs without inferring duplicates", () => {
  const issues = inventory.issues.slice(0, 6);
  const responses = [
    assessmentMarkdown(10, "A library caller observes the result.", {
      Area: "TLS / DTLS",
      "Affected interfaces": "`SSL_CTX_new_ex`, `OSSL_PROVIDER_load`, `SSL_CTX_new_ex()`",
      "Related issues and PRs": "#81",
    }),
    assessmentMarkdown(11, "A provider selection affects the caller.", {
      Area: "Crypto / providers",
      "Affected interfaces": "SSL_CTX_new_ex().",
      "Related issues and PRs": "#82",
    }),
    assessmentMarkdown(12, "Consumer scope unknown.", { "Affected interfaces": "Possibly `SSL_CTX_new_ex`" }),
    assessmentMarkdown(13, "Case is significant.", { "Affected interfaces": "`ssl_ctx_new_ex`" }),
    assessmentMarkdown(14, "Only the primary area is established."),
    assessmentMarkdown(15, "Unknown.", { "Affected interfaces": "`unknown`" }),
  ];
  const sections = parseAssessments(responses.join("\n\n"), issues);
  assert.match(sections.get(10)!, /^- \*\*Affected interfaces:\*\* `SSL_CTX_new_ex`, `OSSL_PROVIDER_load`$/m);
  assert.match(sections.get(11)!, /^- \*\*Affected interfaces:\*\* `SSL_CTX_new_ex`$/m);
  assert.doesNotMatch(sections.get(14)!, /Affected interfaces/);
  // A referral's interfaces never join the index, even when a section names them.
  const saved = inventory.issues[6];
  sections.set(
    saved.number,
    assessmentMarkdown(saved.number, "Private.", {
      Disposition: "Private security referral",
      "Affected interfaces": "`SSL_CTX_new_ex`",
      "Related issues and PRs": "#81",
    }),
  );
  const report = formatReport({ ...inventory, issues: [...issues, saved] }, checkout, sections);
  const cross = report.split("Cross-cutting observations\n\n")[1].split("\n## ")[0];
  assert.deepEqual(
    cross.split("\n").filter(line => line.startsWith("- ")),
    ["- `SSL_CTX_new_ex` — [#10](#triage-issue-10), [#11](#triage-issue-11)"],
  );
  assert.doesNotMatch(cross, /Shared related work/);
  const map = report.split("Duplicate and existing-PR map")[1].split("\n## ")[0];
  assert.doesNotMatch(map, /SSL_CTX_new_ex|#17/);
  assert.match(report, /\| Likely duplicate \| 0 \|/);
});

test("the draft, review and saved-memo paths carry the security decision and evidence standard", () => {
  const issues = scope.issues.slice(0, 1);
  const evidence = [{ number: 10, body: "One application reports a configuration difference." }];
  const draft = draftPrompt(scope, issues, checkout.head, evidence);
  const review = reviewPrompt(scope, issues, checkout.head, evidence, "Prior");
  const resumed = resumeRevisionPrompt(scope, issues, checkout.head, evidence, "Prior", "Memo");
  assert.match(TRIAGE_POLICY, /before any lookup for each issue/);
  assert.match(TRIAGE_POLICY, /denial of service confined to the openssl CLI/);
  assert.match(TRIAGE_POLICY, /never recommend backporting to an EOL series/);
  assert.match(TRIAGE_POLICY, /providers\/fips\//);
  for (const task of [draft, review]) {
    assert.match(task, /remaining research steps apply only to ordinary triage/);
    assert.match(task, /caller, the interface promise/);
    assert.match(task, /installed vendor or bundled build/);
  }
  assert.match(review, /dismissal as caller misuse, expected behavior, or documentation only/);
  assert.match(review, /source_commit to verify what a cited commit actually changed/);
  assert.match(resumed, /before any lookup/);
  for (const task of [draft, revisionPrompt(issues), resumed, repairPrompt(issues, "missing field")]) {
    assert.match(task, /Affected interfaces is optional/);
    assert.match(task, /for private referrals write "Deferred for private review"/);
  }
});

test("accepts common formatting habits and rebuilds the canonical section", () => {
  const issue = scope.issues.slice(0, 1);
  const canonical = assessmentMarkdown(10, "A summary.");
  const lines = canonical.split("\n");
  const variants: Record<string, string> = {
    preamble: `Here are the revised sections:\n\n${canonical}`,
    "closing remark": `${canonical}\n\nLet me know if you need more detail.`,
    "global heading after the sections": `${canonical}\n\n## Overall notes\n\nNothing else to add.`,
    "subheading inside the section": canonical.replace("## #10\n", "## #10\n\n### Assessment\n"),
    "CRLF line endings": canonical.replace(/\n/g, "\r\n"),
    "heading with a title": canonical.replace("## #10", "## #10 — Public issue 10"),
    "issue-word heading": canonical.replace("## #10", "### Issue #10"),
    "'* ' bullets": canonical.replaceAll("- **", "* **"),
    "colon after the bold label": canonical.replace("- **Area:** Other", "- **Area**: Other"),
    "unbolded label": canonical.replace("- **Area:** Other", "- Area: Other"),
    "value inside the bold run": canonical.replace("- **Area:** Other", "- **Area: Other**"),
    "wrapped line": canonical.replace(
      "Fixture assessment; inspection only.",
      "Fixture assessment;\n  inspection only.",
    ),
    "lazy continuation": canonical.replace(
      "Fixture assessment; inspection only.",
      "Fixture assessment;\ninspection only.",
    ),
    "trailing period on a choice": canonical.replace("- **Confidence:** Medium", "- **Confidence:** Medium."),
    "choice case and emphasis": canonical.replace("- **Disposition:** Actionable", "- **Disposition:** **actionable**"),
    "fields out of order": [lines[0], lines[1], lines[3], lines[2], ...lines.slice(4)].join("\n"),
    "thematic break between fields": canonical.replace("\n- **Summary:**", "\n---\n- **Summary:**"),
  };
  for (const [name, text] of Object.entries(variants)) {
    assert.equal(parseAssessments(text, issue).get(10), canonical, name);
  }
  const noted = parseAssessments(
    assessmentMarkdown(10, "A summary.", {
      Area: "tls/dtls",
      Priority: "Review (needs a maintainer decision)",
      Confidence: "Low confidence",
      References: "\n  - https://github.com/openssl/openssl/issues/10\n  - `ssl/ssl_lib.c:10`",
    }),
    issue,
  ).get(10)!;
  assert.match(noted, /^- \*\*Area:\*\* TLS \/ DTLS$/m);
  assert.match(noted, /^- \*\*Priority:\*\* Review — needs a maintainer decision$/m);
  assert.match(noted, /^- \*\*Confidence:\*\* Low$/m);
  assert.match(
    noted,
    /^- \*\*References:\*\* https:\/\/github\.com\/openssl\/openssl\/issues\/10; `ssl\/ssl_lib\.c:10`$/m,
  );
});

test("escapes raw HTML and images outside code spans instead of rejecting the response", () => {
  const issue = scope.issues.slice(0, 1);
  const prose =
    "Header `<openssl/evp.h>` declares it; it fails when n < size or len<blocksize. <img src=x> ![t](https://example.invalid/t.png) <!-- hidden -->";
  const section = parseAssessments(assessmentMarkdown(10, "A summary.", { "Validity and impact": prose }), issue).get(
    10,
  )!;
  assert.match(
    section,
    /Header `<openssl\/evp\.h>` declares it; it fails when n \\< size or len\\<blocksize\. \\<img src=x> !\\\[t\]\(https:\/\/example\.invalid\/t\.png\) \\<!-- hidden -->/,
  );
  // Checkpoints keep canonical sections, which a second pass leaves as they are.
  assert.equal(parseAssessments(section, issue).get(10), section);
  const report = formatReport({ ...scope, issues: issue }, checkout, new Map([[10, section]]));
  assert.doesNotMatch(report, /(?<!\\)<img|(?<!\\)!\[t\]/);
});

test("names each problem when a response cannot be rebuilt", () => {
  const issues = scope.issues.slice(0, 2);
  const ten = assessmentMarkdown(10, "A summary.");
  const problem = (text: string) => {
    try {
      parseAssessments(text, issues);
    } catch (error) {
      return (error as Error).message;
    }
    return assert.fail("accepted");
  };
  assert.match(
    problem(`${ten}\n\n${assessmentMarkdown(12, "Wrong issue.")}`),
    /unexpected section for #12; missing section for #11 \(use the heading "## #11"\)/,
  );
  assert.match(
    problem(`${ten}\n\n${ten.replace("#10", "#11").replace("- **Priority:** Review", "- **Priority:** Critical")}`),
    /issue #11 has an invalid Priority "Critical"; use one of Immediate, Quick win, Review, Low, No action/,
  );
  assert.match(
    problem(`${ten}\n\n${assessmentMarkdown(11, "S.", { Disposition: "Likely duplicate of #123" })}`),
    /issue #11 has an invalid Disposition "Likely duplicate of #123"/,
  );
  assert.match(
    problem(`${ten}\n- **Priority:** Low\n\n${assessmentMarkdown(11, "S.")}`),
    /issue #10 must give each labeled bullet exactly once \(repeated: Priority\)/,
  );
  assert.match(
    problem(`${ten}\n\n## #11\n\nAn unstructured paragraph.`),
    /issue #11 is missing fields: Area, Disposition/,
  );
  assert.match(problem(`${ten}\n\n${ten}`), /issue #10 has more than one section/);
});

test("groups by the choice when a note follows it and maps bare #N references", () => {
  const issues = scope.issues.slice(0, 3);
  const markdown = [
    assessmentMarkdown(10, "Decide the API contract.", {
      Priority: "Review — needs a maintainer decision",
      "Related issues and PRs":
        "Same root cause as #30312 and openssl/openssl#30313; see also [PR #8](https://github.com/openssl/openssl/pull/8).",
      References: "#30312; `ssl/ssl_lib.c:10`",
    }),
    assessmentMarkdown(11, "Shares a fix.", {
      "Related issues and PRs": "Fixed by #30312 (integrated on master); also #8.",
    }),
    assessmentMarkdown(12, "Nothing related.", {
      "Related issues and PRs": "Searched for #12's symptoms; none found.",
    }),
  ].join("\n\n");
  const report = formatReport({ ...scope, issues }, checkout, parseAssessments(markdown, issues));
  assert.match(report, /^- \[#10\]\(#triage-issue-10\) · \*\*Review:\*\* Decide the API contract\.$/m);
  assert.match(report, /### Review\n\n- \[#10\]/);
  const map = report.split("Duplicate and existing-PR map")[1].split("\n## ")[0];
  assert.match(map, /\[#10\]\(#triage-issue-10\) — Same root cause as #30312/);
  assert.match(map, /\[#11\]\(#triage-issue-11\) — Fixed by #30312/);
  assert.doesNotMatch(map, /\[#12\]|No duplicate, fixing PR/);
  const shared = report.split("Cross-cutting observations")[1].split("\n## ")[0];
  assert.match(
    shared,
    /- \[#30312\]\(https:\/\/github\.com\/openssl\/openssl\/issues\/30312\) is cited by \[#10\]\(#triage-issue-10\), \[#11\]\(#triage-issue-11\)\./,
  );
  // An explicit link's label wins over a bare reference to the same PR.
  assert.match(
    shared,
    /- \[PR #8\]\(https:\/\/github\.com\/openssl\/openssl\/pull\/8\) is cited by \[#10\]\(#triage-issue-10\), \[#11\]\(#triage-issue-11\)\./,
  );
  assert.doesNotMatch(shared, /#30313\]/);
  const references = report.split("References checked")[1];
  assert.match(
    references,
    /- \[#30312\]\(https:\/\/github\.com\/openssl\/openssl\/issues\/30312\) — \[#10\]\(#triage-issue-10\)/,
  );
});

test("indexes source citations anywhere in the committed tree, including dotted folders", () => {
  const issues = scope.issues.slice(0, 1);
  const cited = [
    "`.github/workflows/ci.yml:12`",
    "`external/perl/Text-Template-1.56/lib/Text/Template.pm:40-42`",
    "`NOTES-UNIX.md:5`",
    "`fuzz/x509.c:30`",
  ];
  const report = formatReport(
    { ...scope, issues },
    checkout,
    parseAssessments(
      assessmentMarkdown(10, "A summary.", {
        References: [...cited, "`../outside.c:1`", "`./ssl/ssl_lib.c:2`"].join("; "),
      }),
      issues,
    ),
  );
  const index = report.split("### Pinned source and documentation\n\n")[1].trimEnd().split("\n");
  assert.deepEqual(
    index,
    cited.map(ref => `- ${ref} — [#10](#triage-issue-10)`),
  );
});

test("records how the report was produced in its header, escaping model names", () => {
  const issue = scope.issues.slice(0, 1);
  const report = formatReport(
    { ...scope, issues: issue },
    checkout,
    new Map([[10, assessmentMarkdown(10, "A summary.")]]),
    {
      generatedAt: "2026-11-30T15:15:00Z",
      extension: "pi-openssl-triage 1.2.3",
      passes: [{ kind: "draft", step: 1, repeat: 1, model: "gw/<img src=x>*bold*", thinkingLevel: "high" }],
      usage: "3 model responses · 90 tokens · $0.0300 reported",
    },
  );
  assert.match(
    report,
    /^- \*\*Source baseline:\*\* .*\n- \*\*Generated:\*\* 2026-11-30T15:15:00Z by pi-openssl-triage 1\.2\.3\n- \*\*Passes:\*\* 1\.1 draft: gw\/&lt;img src=x&gt;\\\*bold\\\* · thinking high\n- \*\*Model usage:\*\* 3 model responses · 90 tokens · \$0\.0300 reported\n- \*\*Limits:\*\*/m,
  );
});

test("names a fork as the integration evidence, and omits the line when the checkout has openssl/openssl", () => {
  const issue = scope.issues.slice(0, 1);
  const sections = new Map([[10, assessmentMarkdown(10, "A summary.")]]);
  const fork = formatReport(
    { ...scope, issues: issue },
    { ...checkout, integrationFrom: "amcrypto-jp/openssl" },
    sections,
  );
  assert.match(
    fork,
    /^- \*\*Integration evidence:\*\* fetched branches and release tags of the fork `amcrypto-jp\/openssl`, which can lag \[openssl\/openssl\]\(https:\/\/github\.com\/openssl\/openssl\)$/m,
  );
  assert.doesNotMatch(formatReport({ ...scope, issues: issue }, checkout, sections), /Integration evidence/);
  // Once the branches were compared with openssl/openssl, the line says how complete they were.
  const provenance = {
    generatedAt: "2026-11-30T15:15:00Z",
    passes: [],
    usage: "no model requests",
    integration: "openssl-4.1 not fetched; OpenSSL_1_1_1-stable behind openssl/openssl (fetch them)",
  };
  assert.match(
    formatReport({ ...scope, issues: issue }, checkout, sections, provenance),
    /^- \*\*Integration evidence:\*\* fetched branches and release tags of \[openssl\/openssl\]\(https:\/\/github\.com\/openssl\/openssl\); openssl-4\.1 not fetched; OpenSSL\\_1\\_1\\_1-stable behind openssl\/openssl \\\(fetch them\\\)$/m,
  );
  assert.match(
    formatReport(
      { ...scope, issues: issue },
      { ...checkout, integrationFrom: "amcrypto-jp/openssl" },
      sections,
      provenance,
    ),
    /^- \*\*Integration evidence:\*\* fetched branches and release tags of the fork `amcrypto-jp\/openssl`; openssl-4\.1 not fetched;/m,
  );
});

test("restores issue references a response wrote percent-encoded, but not inside URLs or code", () => {
  const issue = scope.issues.slice(0, 1);
  const section = parseAssessments(
    assessmentMarkdown(10, "Matches %2317874 (open).", {
      "Related issues and PRs":
        "%239009 (open since 2019) and PR #34077; see https://github.com/openssl/openssl/issues?q=%2399 and `%2312`; 100%23 and a%2345 stay.",
    }),
    issue,
  ).get(10)!;
  assert.match(section, /^- \*\*Summary:\*\* Matches #17874 \(open\)\.$/m);
  assert.match(
    section,
    /^- \*\*Related issues and PRs:\*\* #9009 \(open since 2019\) and PR #34077; see https:\/\/github\.com\/openssl\/openssl\/issues\?q=%2399 and `%2312`; 100%23 and a%2345 stay\.$/m,
  );
  // The restored references count as related work like any other bare reference.
  const report = formatReport({ ...scope, issues: issue }, checkout, new Map([[10, section]]));
  assert.match(report, /^- \[#10\]\(#triage-issue-10\) — #9009 \(open since 2019\)/m);
});

test("a run that skipped already-triaged issues says so, lists them, and tells the model they exist", () => {
  const issues = scope.issues.slice(0, 2);
  const sections = new Map(issues.map(({ number }) => [number, assessmentMarkdown(number, "A summary.")]));
  const skipped = [
    {
      number: 12,
      title: "Crash in *X* <b>",
      state: "CLOSED" as const,
      createdAt: "2025-12-18T00:00:00Z",
      labels: ["triaged: bug"],
    },
    {
      number: 13,
      title: "Question",
      state: "OPEN" as const,
      createdAt: "2025-12-18T00:00:00Z",
      labels: ["triaged: question", "triaged: documentation"],
    },
  ];
  const report = formatReport({ ...scope, issues, skipped }, checkout, sections);
  assert.match(
    report,
    /^- \*\*Scope:\*\* #10–#13, inclusive \(issues only, all states, except issues already labeled `triaged:`\)$/m,
  );
  assert.match(
    report,
    /^- \*\*Coverage:\*\* 2 issues \(2 open, 0 closed at inventory time\)\. 2 issues that already had a `triaged:` label were skipped; see \*\*Skipped as already triaged\*\*\.$/m,
  );
  assert.match(
    report,
    /\n## \d+\. Skipped as already triaged\n\nThese issues had a `triaged:` label when the inventory was taken, so this run did not assess them\.\n\n- \[#12\]\(https:\/\/github\.com\/openssl\/openssl\/issues\/12\) \*\*Crash in \\\*X\\\* &lt;b&gt;\*\* · closed at inventory · triaged: bug\n- \[#13\]\(https:\/\/github\.com\/openssl\/openssl\/issues\/13\) \*\*Question\*\* · open at inventory · triaged: question, triaged: documentation\n\n## \d+\. References checked\n/,
  );
  // Skipped issues are not assessments or citations.
  assert.doesNotMatch(report, /triage-issue-1[23]|### Issue #1[23]/);

  // Skipping found nothing to skip, or left nothing to assess.
  const none = formatReport({ ...scope, issues, skipped: [] }, checkout, sections);
  assert.match(
    none,
    /^- \*\*Coverage:\*\* 2 issues \(2 open, 0 closed at inventory time\)\. None had a `triaged:` label, so none were skipped\.$/m,
  );
  assert.doesNotMatch(none, /Skipped as already triaged/);
  const all = formatReport({ ...scope, issues: [], skipped: skipped.slice(0, 1) }, checkout, new Map());
  assert.match(
    all,
    /^- \*\*Coverage:\*\* No issues left to assess\. 1 issue that already had a `triaged:` label was skipped; see \*\*Skipped as already triaged\*\*\.$/m,
  );
  assert.match(all, /## Bottom line\n\nNo issues left to assess\. 1 issue that/);
  assert.match(all, /## \d+\. Skipped as already triaged\n/);
  const empty = formatReport({ ...scope, issues: [], skipped: [] }, checkout, new Map());
  assert.match(empty, /^- \*\*Coverage:\*\* No issues in this range \(PRs are not triage entries\)\.$/m);

  // The models are told the inventory leaves already-triaged issues out, only when it does.
  const note =
    /\(already-triaged issues, those with a "triaged:" label, are left out of the inventory; github_search still finds them\)/;
  const evidence = issues.map(({ number }) => ({ number, body: "Body." }));
  assert.match(draftPrompt({ ...scope, issues, skipped }, issues, checkout.head, evidence), note);
  assert.match(reviewPrompt({ ...scope, issues, skipped }, issues, checkout.head, evidence, "Prior."), note);
  for (const inventory of [
    { ...scope, issues },
    { ...scope, issues, skipped: [] },
  ]) {
    assert.doesNotMatch(draftPrompt(inventory, issues, checkout.head, evidence), /triaged:/);
  }
});

test("escapes markup in issue titles", () => {
  const scoped = {
    ...scope,
    issues: [{ ...scope.issues[0], title: "![image](https://example.invalid)\n## <extra heading>" }],
  };
  const report = formatReport(scoped, checkout, new Map([[10, assessmentMarkdown(10, "A summary.")]]));
  assert.doesNotMatch(report, /undefined|!\[image|^## <extra heading>/m);
  assert.match(report, /&lt;extra heading&gt;/);
});

test("indexes GitHub URLs followed by a colon, omits empty interface placeholders, and safely wraps fenced code", () => {
  const issues = scope.issues.slice(0, 2);
  const markdown = [
    assessmentMarkdown(10, "Colon-delimited URL and placeholder interface.", {
      "Affected interfaces": "N/A",
      "Related issues and PRs": `${pr}: addresses the reported state mismatch.`,
      References: `${pr}: fix PR; ${commit}: integration commit`,
    }),
    assessmentMarkdown(11, "Fenced code with nested double backticks.", {
      "Affected interfaces": "None.",
      "Validity and impact": "Observed:\n```\n``nested`` code\n```",
    }),
  ].join("\n\n");
  const sections = parseAssessments(markdown, issues);
  assert.doesNotMatch(sections.get(10)!, /Affected interfaces/);
  assert.doesNotMatch(sections.get(11)!, /Affected interfaces/);
  assert.match(sections.get(11)!, /``` ``nested`` code ```/);
  // Re-parsing canonical output is idempotent.
  assert.equal(parseAssessments(sections.get(11)!, [issues[1]]).get(11), sections.get(11));

  const report = formatReport({ ...scope, issues }, checkout, sections);
  const map = report.split("Duplicate and existing-PR map")[1].split("\n## ")[0];
  assert.match(map, /\[#10\]\(#triage-issue-10\)/);
  const refs = report.split("References checked")[1];
  assert.ok(refs.includes(`[PR #8](${pr})`));
  assert.ok(refs.includes(`[Commit aaaaaaaaaaaa](${commit})`));
});
