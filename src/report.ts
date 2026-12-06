// Copyright 2026 Mounir IDRASSI
// SPDX-License-Identifier: Apache-2.0

import {
  AREAS,
  DISPOSITIONS,
  INTERFACES_FIELD,
  PRIORITIES,
  PRIVATE_REFERRAL,
  interfaceNames,
  normalizePrivateReferences,
  readAssessment,
  type Assessment,
} from "./assessment.ts";
import type { ResolvedPass } from "./config.ts";
import type { Inventory, Issue } from "./github.ts";
import type { Checkout } from "./source.ts";
import { plural } from "./util.ts";

const GITHUB = "https://github.com/openssl/openssl";
const HIGHLIGHTS = 5;

type Entry = Assessment & { issue: Issue; warnings?: readonly string[] };

const detailLink = (number: number) => `[#${number}](#triage-issue-${number})`;

export function githubReferences(text: string): string[] {
  const urls = text.match(
    /https:\/\/github\.com\/openssl\/openssl\/(?:(?:issues|pull)\/[1-9]\d*(?:#(?:issuecomment|discussion_r|pullrequestreview)-?\d+)?|commit\/[a-f0-9]{40})(?=$|[\s>)\]`,;:.!\\])/g,
  );
  return [...new Set(urls ?? [])];
}

// A backticked path:line or path:first-last citation. Folder names may contain dots, as in
// .github or Text-Template-1.56, but a "." or ".." folder is not a committed path.
export function sourceReferences(text: string): string[] {
  const matches = text.matchAll(
    /`((?:(?:[a-f0-9]{40}|[a-f0-9]{64}):)?(?:(?!\.\.?\/)[\w.+-]+\/)*[\w.+-]+:\d+(?:-\d+)?)`/g,
  );
  return [...new Set([...matches].map(match => match[1]))];
}

function githubId(url: string): string {
  const commit = /\/commit\/([a-f0-9]{40})$/.exec(url)?.[1];
  if (commit) return `Commit ${commit.slice(0, 12)}`;
  const [, kind, number, fragment] = /\/(issues|pull)\/(\d+)(#.+)?$/.exec(url)!;
  if (fragment) return `${kind === "pull" ? "PR " : ""}#${number} comment`;
  return `${kind === "pull" ? "PR " : "Issue "}#${number}`;
}

type Cited = { url: string; label: string };
// Models usually cite related work as "#30312" rather than a link. GitHub redirects /issues/N to
// the PR page when N is a PR.
const BARE_REFERENCE = /(?<![\w&/#])(?:openssl\/openssl)?#([1-9]\d{0,9})(?!\w)/g;

// Cited GitHub items keyed by identity: an issue or PR by number, whether linked or bare. Comment
// links are separate citations when withComments is set, and otherwise count as their item.
export function citedItems(text: string, withComments: boolean): Map<string, Cited> {
  const cited = new Map<string, Cited>();
  for (const url of githubReferences(text)) {
    const item = /\/(?:issues|pull)\/(\d+)(#.+)?$/.exec(url);
    if (!item || (item[2] && withComments)) {
      cited.set(url, { url, label: githubId(url) });
      continue;
    }
    const base = url.split("#")[0];
    if (!item[2] || !cited.has(`#${item[1]}`)) cited.set(`#${item[1]}`, { url: base, label: githubId(base) });
  }
  for (const [, number] of text.matchAll(BARE_REFERENCE)) {
    if (!cited.has(`#${number}`)) cited.set(`#${number}`, { url: `${GITHUB}/issues/${number}`, label: `#${number}` });
  }
  return cited;
}

type Citation = Cited & { ids: number[] };

function addCitations(target: Map<string, Citation>, cited: Map<string, Cited>, id: number) {
  for (const [key, item] of cited) {
    const entry = target.get(key);
    if (!entry) {
      target.set(key, { ...item, ids: [id] });
      continue;
    }
    // An explicit link's URL and label win over a bare #N.
    if (entry.label.startsWith("#") && !item.label.startsWith("#")) Object.assign(entry, item);
    if (!entry.ids.includes(id)) entry.ids.push(id);
  }
}

function escapeTitle(title: string): string {
  return title
    .replace(/[\x00-\x1f\x7f]/g, " ")
    .replace(/[\\`*_{}\[\]()#!~|]/g, "\\$&")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function detail({ issue, body, warnings }: Entry): string {
  const { number, title, state, createdAt } = issue;
  const line = `**${escapeTitle(title)}** · [GitHub issue](${GITHUB}/issues/${number}) · ${state.toLowerCase()} at inventory · filed ${createdAt}`;
  const notes = warnings?.length
    ? "\n\n> **Unresolved verification**\n" + warnings.map(w => `> - ${escapeTitle(w)}`).join("\n")
    : "";
  return `<a name="triage-issue-${number}"></a>\n\n### Issue #${number}\n\n${line}\n\n${body}${notes}`;
}

/** How the report was produced. `integration` is the evidence's completeness, as baselineText words it. */
export type Provenance = {
  generatedAt: string;
  extension?: string;
  passes: readonly ResolvedPass[];
  usage: string;
  integration?: string;
  verification?: ReadonlyMap<number, readonly string[]>;
};

function passText({ step, repeat, kind, model, thinkingLevel, earlier }: ResolvedPass): string {
  const text = `${step}.${repeat} ${kind}: ${escapeTitle(model)} · thinking ${thinkingLevel}`;
  if (!earlier?.length) return text;
  const replaced = earlier.map(e => `${escapeTitle(e.model)} · thinking ${e.thinkingLevel}`).join(", ");
  return `${text} (earlier batches: ${replaced})`;
}

function coverage({ issues, skipped }: Inventory): string {
  const closed = issues.filter(issue => issue.state === "CLOSED").length;
  const assessed = issues.length
    ? `${plural(issues.length, "issue")} (${issues.length - closed} open, ${closed} closed at inventory time).`
    : skipped?.length
      ? "No issues left to assess."
      : "No issues in this range (PRs are not triage entries).";
  if (!skipped || (!issues.length && !skipped.length)) return assessed;
  if (!skipped.length) return `${assessed} None had a \`triaged:\` label, so none were skipped.`;
  const had =
    skipped.length === 1
      ? "issue that already had a `triaged:` label was"
      : "issues that already had a `triaged:` label were";
  return `${assessed} ${skipped.length} ${had} skipped; see **Skipped as already triaged**.`;
}

function header(inventory: Inventory, checkout: Checkout, provenance?: Provenance): string {
  const { start, end, capturedAt, issues, skipped } = inventory;
  const lines = [
    `- **Repository:** [openssl/openssl](${GITHUB})`,
    `- **Scope:** #${start}–#${end}, inclusive (issues only, all states${skipped ? ", except issues already labeled `triaged:`" : ""})`,
    `- **Inventory observed at:** ${capturedAt}`,
    `- **Coverage:** ${coverage(inventory)}`,
    `- **Source baseline:** committed checkout HEAD \`${checkout.head}\` (no build or reproduction performed)`,
  ];
  if (checkout.integrationFrom || provenance?.integration) {
    const source = checkout.integrationFrom
      ? `the fork \`${escapeTitle(checkout.integrationFrom)}\``
      : `[openssl/openssl](${GITHUB})`;
    const state = provenance?.integration
      ? `; ${escapeTitle(provenance.integration)}`
      : `, which can lag [openssl/openssl](${GITHUB})`;
    lines.push(`- **Integration evidence:** fetched branches and release tags of ${source}${state}`);
  }
  if (provenance) {
    const by = provenance.extension ? ` by ${escapeTitle(provenance.extension)}` : "";
    lines.push(
      `- **Generated:** ${provenance.generatedAt}${by}`,
      `- **Passes:** ${issues.length ? provenance.passes.map(passText).join("; ") : "none needed"}`,
      `- **Model usage:** ${provenance.usage}`,
    );
  }
  lines.push(
    "- **Limits:** GitHub search is indexed and may be incomplete; an unlocated fix or duplicate is not proof of absence.",
  );
  return lines.join("\n");
}

function bottomLine(entries: Entry[], inventory: Inventory): string[] {
  const referrals = entries.filter(a => a.disposition === PRIVATE_REFERRAL);
  const ordinary = entries.filter(a => a.disposition !== PRIVATE_REFERRAL);
  const result: string[] = [];
  if (referrals.length) {
    result.push(`**Private security referrals** ${referrals.map(a => detailLink(a.issue.number)).join(", ")}`);
  }
  const highlights = PRIORITIES.slice(0, 3)
    .flatMap(priority => ordinary.filter(a => a.priority === priority))
    .slice(0, HIGHLIGHTS);
  if (highlights.length) {
    result.push(
      highlights
        .map(({ issue, fields, priority }) => `- ${detailLink(issue.number)} · **${priority}:** ${fields.Summary}`)
        .join("\n"),
    );
  } else if (!referrals.length) {
    result.push(
      entries.length
        ? "No immediate, quick-win, or review priorities were recorded. See the issue assessments and suggested prioritization below."
        : coverage(inventory),
    );
  }
  if (entries.length) {
    const rows = DISPOSITIONS.map(label => `| ${label} | ${entries.filter(a => a.disposition === label).length} |`);
    result.push("### Disposition counts", ["| Disposition | Count |", "| --- | ---: |", ...rows].join("\n"));
  }
  return result;
}

function crossCutting(ordinary: Entry[], shared: Map<string, Citation>): string[] {
  const overlap = [...shared.values()].filter(({ ids }) => ids.length > 1);
  const byInterface = new Map<string, number[]>();
  for (const { issue, fields } of ordinary) {
    for (const name of interfaceNames(fields[INTERFACES_FIELD])) {
      byInterface.set(name, [...(byInterface.get(name) ?? []), issue.number]);
    }
  }
  const interfaces = [...byInterface].filter(([, ids]) => ids.length > 1);
  const result: string[] = [];
  if (interfaces.length) {
    result.push(
      "### Shared affected interfaces",
      "These assessments identify the same interface. Check their individual evidence before recommending joint work.",
      interfaces.map(([name, ids]) => `- \`${name}\` — ${ids.map(detailLink).join(", ")}`).join("\n"),
    );
  }
  if (overlap.length) {
    result.push(
      "### Shared related work",
      "These issues cite the same related work. Shared citations do not establish that the issues are duplicates.",
      overlap
        .map(({ url, label, ids }) => `- [${label}](${url}) is cited by ${ids.map(detailLink).join(", ")}.`)
        .join("\n"),
    );
  }
  return result;
}

function referencesChecked(entries: Entry[]): string[] {
  const result: string[] = [];
  if (entries.length) {
    result.push(
      "Issue pages and sources cited in the assessments. The index does not independently verify those citations.",
    );
  }
  // Only the References field: links merely mentioned in findings or reported by others are not indexed.
  const github = new Map<string, Citation>();
  const source = new Map<string, number[]>();
  for (const { issue, fields } of entries) {
    const self = { url: `${GITHUB}/issues/${issue.number}`, label: `Issue #${issue.number}` };
    addCitations(github, new Map([[`#${issue.number}`, self]]), issue.number);
    addCitations(github, citedItems(fields.References, true), issue.number);
    for (const ref of sourceReferences(fields.References)) source.set(ref, [...(source.get(ref) ?? []), issue.number]);
  }
  const line = (label: string, ids: number[]) => `- ${label} — ${ids.map(detailLink).join(", ")}`;
  if (github.size) {
    result.push(
      "### GitHub",
      [...github.values()].map(({ url, label, ids }) => line(`[${label}](${url})`, ids)).join("\n"),
    );
  }
  for (const qualified of [false, true]) {
    const rows = [...source].filter(([ref]) => ref.split(":").length === (qualified ? 3 : 2));
    if (rows.length)
      result.push(
        qualified ? "### Source and documentation by commit" : "### Pinned source and documentation",
        rows.map(([ref, ids]) => line(`\`${ref}\``, ids)).join("\n"),
      );
  }
  if (!github.size && !source.size) result.push("No issue references in this range.");
  return result;
}

export function formatReport(
  inventory: Inventory,
  checkout: Checkout,
  sections: ReadonlyMap<number, string>,
  provenance?: Provenance,
): string {
  const { start, end, issues, skipped } = inventory;
  const entries = issues.map((issue): Entry => {
    const section = sections.get(issue.number);
    if (!section) throw new Error(`Missing completed assessment for #${issue.number}`);
    return {
      issue,
      ...readAssessment(normalizePrivateReferences(issue.number, section)),
      warnings: provenance?.verification?.get(issue.number),
    };
  });
  const referrals = entries.filter(a => a.disposition === PRIVATE_REFERRAL);
  const ordinary = entries.filter(a => a.disposition !== PRIVATE_REFERRAL);
  const result = [
    `# OpenSSL issue triage — #${start} through #${end}`,
    "Private maintainer assessment — verify before taking action. No GitHub changes were made.",
    header(inventory, checkout, provenance),
    "## Bottom line",
    ...bottomLine(entries, inventory),
  ];
  const flagged = entries.filter(entry => entry.warnings?.length);
  if (flagged.length)
    result.push(
      `**Unresolved verification** — see ${flagged.map(entry => detailLink(entry.issue.number)).join(", ")} before acting on these assessments.`,
    );
  let number = 0;
  const heading = (title: string) => result.push(`## ${++number}. ${title}`);

  // Related work comes from the relationships field: explicit links and bare #N references.
  const shared = new Map<string, Citation>();
  const linked = ordinary.filter(a => {
    const cited = citedItems(a.fields["Related issues and PRs"], false);
    cited.delete(`#${a.issue.number}`);
    addCitations(shared, cited, a.issue.number);
    return cited.size > 0 || a.disposition === "Likely duplicate" || a.disposition === "Addressed";
  });
  heading("Duplicate and existing-PR map");
  if (linked.length) {
    result.push(
      linked
        .map(({ issue, fields }) => `- ${detailLink(issue.number)} — ${fields["Related issues and PRs"]}`)
        .join("\n"),
    );
  } else if (referrals.length && !ordinary.length) {
    result.push("Related-work checks were deferred for private review.");
  } else {
    result.push(
      "No duplicate, fixing PR, or related-work links were recorded in the assessments. See per-issue search notes for coverage and uncertainty.",
    );
  }

  const open = entries.filter(a => a.issue.state === "OPEN");
  for (const area of AREAS) {
    const group = open.filter(a => a.area === area);
    if (!group.length) continue;
    heading(area);
    result.push(...group.map(detail));
  }
  const closed = entries.filter(a => a.issue.state === "CLOSED");
  if (closed.length) {
    heading("Closed issues in range");
    result.push(...closed.map(detail));
  }

  heading("Suggested prioritization");
  for (const priority of PRIORITIES) {
    const group = entries.filter(a => a.priority === priority);
    if (!group.length) continue;
    const actions = group.map(({ issue, fields }) => `- ${detailLink(issue.number)} — ${fields["Next action"]}`);
    result.push(`### ${priority}`, actions.join("\n"));
  }
  if (!entries.length) result.push("No issue actions in this range.");

  const observations = crossCutting(ordinary, shared);
  if (observations.length) {
    heading("Cross-cutting observations");
    result.push(...observations);
  }
  if (skipped?.length) {
    heading("Skipped as already triaged");
    const list = skipped.map(
      ({ number, title, state, labels }) =>
        `- [#${number}](${GITHUB}/issues/${number}) **${escapeTitle(title)}** · ${state.toLowerCase()} at inventory · ${labels.map(escapeTitle).join(", ")}`,
    );
    result.push(
      "These issues had a `triaged:` label when the inventory was taken, so this run did not assess them.",
      list.join("\n"),
    );
  }
  heading("References checked");
  result.push(...referencesChecked(entries));
  return result.join("\n\n") + "\n";
}
