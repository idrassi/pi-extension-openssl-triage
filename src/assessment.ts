// Copyright 2026 Mounir IDRASSI
// SPDX-License-Identifier: Apache-2.0

import type { Issue } from "./github.ts";

export const MAX_BATCH_MARKDOWN = 28_000;
const MAX_SECTION_MARKDOWN = 8_000;
const MAX_PROBLEMS = 8;

export const AREAS = [
  "TLS / DTLS",
  "ECH",
  "QUIC",
  "Certificates / PKI",
  "Crypto / providers",
  "Build / docs / tools",
  "Other",
] as const;
export const PRIVATE_REFERRAL = "Private security referral";
export const DEFERRED = "Deferred for private review";
export const DISPOSITIONS = [
  "Actionable",
  "Likely duplicate",
  "Addressed",
  "Expected behavior",
  "Needs information",
  PRIVATE_REFERRAL,
] as const;
export const PRIORITIES = ["Immediate", "Quick win", "Review", "Low", "No action"] as const;
export const CONFIDENCES = ["High", "Medium", "Low"] as const;
export const INTERFACES_FIELD = "Affected interfaces";
const FIELDS = [
  "Area",
  "Disposition",
  "Priority",
  "Confidence",
  "Summary",
  "Validity and impact",
  INTERFACES_FIELD,
  "Related issues and PRs",
  "Next action",
  "References",
] as const;
const CHOICES = { Area: AREAS, Disposition: DISPOSITIONS, Priority: PRIORITIES, Confidence: CONFIDENCES } as const;
type Field = (typeof FIELDS)[number];
type ChoiceField = keyof typeof CHOICES;
export type Fields = Record<Exclude<Field, typeof INTERFACES_FIELD>, string> & { [INTERFACES_FIELD]?: string };
export type Assessment = {
  fields: Fields;
  area: (typeof AREAS)[number];
  disposition: (typeof DISPOSITIONS)[number];
  priority: (typeof PRIORITIES)[number];
  /** The section without its heading. */
  body: string;
};

// A choice field holds its value, optionally followed by " — " and a short note.
function choiceOf<T extends string>(choices: readonly T[], value: string): T {
  const choice = choices.find(choice => value === choice || value.startsWith(`${choice} — `));
  if (!choice) throw new Error(`Unrecognized choice "${value}"`);
  return choice;
}

/** Reads a section produced by parseAssessments. */
export function readAssessment(section: string): Assessment {
  const found: Partial<Record<Field, string>> = {};
  for (const line of section.split("\n")) {
    const match = /^- \*\*([^*]+):\*\*\s+(.+)$/.exec(line);
    if (!match) continue;
    const field = FIELDS.find(field => field === match[1]);
    if (field) found[field] = match[2].trim();
  }
  const missing = FIELDS.filter(field => field !== INTERFACES_FIELD && !found[field]);
  if (missing.length) throw new Error(`Assessment is missing fields: ${missing.join(", ")}`);
  const fields = found as Fields;
  return {
    fields,
    area: choiceOf(AREAS, fields.Area),
    disposition: choiceOf(DISPOSITIONS, fields.Disposition),
    priority: choiceOf(PRIORITIES, fields.Priority),
    body: section.slice(section.indexOf("\n") + 1).trim(),
  };
}

// Code spans are left verbatim; backslash escapes are kept as pairs.
function closingRun(line: string, from: number, size: number): number {
  for (let i = from; i < line.length;) {
    if (line[i] !== "`") {
      i++;
      continue;
    }
    let run = 1;
    while (line[i + run] === "`") run++;
    if (run === size) return i;
    i += run;
  }
  return -1;
}

function mapOutsideCode(line: string, map: (text: string) => string): string {
  let out = "";
  let text = "";
  for (let i = 0; i < line.length;) {
    if (line[i] === "\\" && i + 1 < line.length) {
      text += line.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (line[i] !== "`") {
      text += line[i++];
      continue;
    }
    let run = 1;
    while (line[i + run] === "`") run++;
    const end = closingRun(line, i + run, run);
    if (end < 0) {
      text += line.slice(i, i + run);
      i += run;
      continue;
    }
    out += map(text) + line.slice(i, end + run);
    text = "";
    i = end + run;
  }
  return out + map(text);
}

// Models sometimes write "%2317874" for "#17874". Outside a URL or another token, "%23" before a
// number can only be such a reference.
const restoreIssueReferences = (text: string) => text.replace(/(?<![\w%/?=&.:+~#-])%23(?=[1-9]\d{0,9}(?![\w%]))/g, "#");

// Raw HTML, autolinks, and images could load remote content or hide text when a report is rendered.
// Escaping them keeps sound prose such as `n < size`.
function escapeInline(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\\" && i + 1 < text.length) out += text[i] + text[++i];
    else if (text[i] === "<") out += "\\<";
    else if (text[i] === "!" && text[i + 1] === "[") {
      out += "!\\[";
      i++;
    } else out += text[i];
  }
  return out;
}

const fieldKey = (label: string) =>
  label
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z]+/g, " ")
    .trim();
const FIELD_BY_KEY = new Map<string, Field>(FIELDS.map(field => [fieldKey(field), field]));
const ISSUE_HEADING = /^ {0,3}(#{1,6})[ \t]+(?:issue[ \t]*#?|#)(\d{1,10})(?!\d)/i;
const ANY_HEADING = /^ {0,3}(#{1,6})(?:[ \t]|$)/;
const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const RULE = /^ {0,3}(?:(?:[-*_][ \t]*){3,}|=+[ \t]*)$/;
const ITEM = /^[ \t]*(?:[-*+]|\d{1,3}[.)])[ \t]+/;
// Groups: indent, bullet, bold marker, label, value. Accepts "- **Area:** x", "- **Area**: x", "* Area: x", and "**Area:** x".
const LABELED =
  /^( *)([-*+][ \t]+)?(\*\*|__)?[ \t]*([A-Za-z][A-Za-z &/-]{0,40}?)[ \t]*(?:\3[ \t]*:|:[ \t]*\3)[ \t]*(.*)$/;
// "- **Area: TLS / DTLS**", with the value inside the bold run.
const BOLD_VALUE = /^( *)([-*+][ \t]+)?(\*\*|__)([A-Za-z][A-Za-z &/-]{0,40}?)[ \t]*:[ \t]*(.+?)[ \t]*\3[ \t]*$/;

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const choicePattern = (choice: string) =>
  new RegExp(`^${escapeRegExp(choice).replace(/ \/ /g, "\\s*/\\s*").replace(/ +/g, "\\s+")}(?![A-Za-z0-9])`, "i");

// Accepts a choice regardless of case, spacing around "/", surrounding emphasis, or a trailing
// period, and keeps a note given after a separator ("Review (needs a decision)").
function canonicalChoice(field: ChoiceField, raw: string): string | undefined {
  let value = raw.replace(/^[*_`\s]+/, "");
  if (field === "Disposition") value = value.replace(/^expected\s+behaviour/i, "Expected behavior");
  for (const choice of [...CHOICES[field]].sort((a, b) => b.length - a.length)) {
    const match = choicePattern(choice).exec(value);
    if (!match) continue;
    let rest = value
      .slice(match[0].length)
      .replace(/^[*_`]+/, "")
      .trim();
    if (field === "Priority" || field === "Confidence") {
      rest = rest.replace(new RegExp(`^${field}(?![A-Za-z])`, "i"), "").trim();
    }
    rest = rest.replace(/(?:\*\*|__)$/, "").trim();
    if (!rest || /^[.;:,!]+$/.test(rest)) return choice;
    if (!/^(?:[—–:;,(]|-\s)/.test(rest)) return undefined;
    const note = rest.startsWith("(") && rest.endsWith(")") ? rest.slice(1, -1) : rest.replace(/^[—–:;,-]\s*/, "");
    return note.trim() ? `${choice} — ${note.trim()}` : choice;
  }
  return undefined;
}

type Part = { text: string; item: boolean };

class SectionDraft {
  readonly fields = new Map<Field, Part[]>();
  readonly repeated = new Set<Field>();
  private current?: Field;
  private blank = false;
  private closed = false;

  add(part: Part) {
    if (this.current && !this.closed) this.fields.get(this.current)!.push(part);
  }

  line(raw: string) {
    if (!raw.trim() || RULE.test(raw)) {
      this.blank = true;
      return;
    }
    if (this.closed) return;
    const match = LABELED.exec(raw) ?? BOLD_VALUE.exec(raw);
    const field =
      match && (match[2] || match[3]) && match[1].length <= 4 ? FIELD_BY_KEY.get(fieldKey(match[4])) : undefined;
    if (match && field) {
      if (this.fields.has(field)) this.repeated.add(field);
      else this.fields.set(field, [{ text: match[5], item: false }]);
      this.current = field;
      this.blank = false;
      return;
    }
    // Text before the first field, such as a restated title, is not part of the assessment.
    if (!this.current) return;
    const item = ITEM.test(raw);
    // A paragraph after the last field is a closing remark.
    if (this.current === "References" && this.blank && !item && !/^\s/.test(raw)) {
      this.closed = true;
      return;
    }
    this.add({ text: raw.replace(ITEM, "").trim(), item });
    this.blank = false;
  }
}

function joinParts(parts: Part[]): string {
  let value = "";
  for (const { text, item } of parts) {
    if (!text.trim()) continue;
    if (value) value += item && !value.endsWith(":") ? "; " : " ";
    value += text;
  }
  return value.replace(/\s+/g, " ").trim();
}

// Placeholder values models sometimes emit for the optional Affected interfaces field.
const EMPTY_INTERFACES =
  /^[*_`\s]*(?:none|n\/a|not\s+applicable|unknown|unverified|unspecified|omitted|—|–|-)[*_`\s.]*$/i;

// Code spans and unambiguous bare symbols such as SSL_CTX_new_ex or SHA256(). A qualified list,
// such as "possibly `X`", gives no names.
export function interfaceNames(value = ""): string[] {
  const names = new Set<string>();
  for (const part of value.split(/[,;]/)) {
    const match = /^(`?)([A-Za-z_][\w.:-]*)(\(\))?\1$/.exec(part.trim().replace(/\.$/, ""));
    if (!match) return [];
    const [, ticks, name, call] = match;
    if (!ticks && !call && !/[_.:-]/.test(name)) return [];
    if (/^(?:none|unknown|unverified|unspecified)$/i.test(name)) return [];
    names.add(name);
  }
  return [...names];
}

// Wraps inline code in a backtick delimiter strictly longer than any run inside it.
function inlineCode(code: string): string {
  const longest = [...code.matchAll(/`+/g)].reduce((max, match) => Math.max(max, match[0].length), 0);
  const ticks = "`".repeat(Math.max(2, longest + 1));
  return `${ticks} ${code} ${ticks}`;
}

// Splits a response into one draft per issue heading, skipping fenced code's structure.
function draftSections(text: string, assigned: Set<number>, problems: string[]): Map<number, SectionDraft> {
  const drafts = new Map<number, SectionDraft>();
  let section: SectionDraft | undefined;
  let level = 0;
  let fence: { marker: string; lines: string[] } | undefined;
  const flushFence = (open: { lines: string[] }) => {
    const code = open.lines
      .map(line => line.trim())
      .filter(Boolean)
      .join(" ");
    if (code) section?.add({ text: inlineCode(code), item: false });
    fence = undefined;
  };
  for (const line of text.split("\n")) {
    if (fence) {
      const close = FENCE.exec(line);
      const closes =
        close &&
        close[1][0] === fence.marker[0] &&
        close[1].length >= fence.marker.length &&
        !line.slice(close[0].length).trim();
      if (closes) flushFence(fence);
      else fence.lines.push(line);
      continue;
    }
    const open = FENCE.exec(line);
    if (open) {
      fence = { marker: open[1], lines: [] };
      continue;
    }
    const heading = ISSUE_HEADING.exec(line);
    if (heading) {
      const number = Number(heading[2]);
      section = undefined;
      level = heading[1].length;
      if (!assigned.has(number)) problems.push(`unexpected section for #${number}`);
      else if (drafts.has(number)) problems.push(`issue #${number} has more than one section`);
      else drafts.set(number, (section = new SectionDraft()));
      continue;
    }
    // A deeper heading is a subsection of the assessment; one at the same or a higher level
    // (a global summary) ends it.
    const other = ANY_HEADING.exec(line);
    if (other) {
      if (other[1].length <= level) section = undefined;
      continue;
    }
    section?.line(line);
  }
  if (fence) flushFence(fence);
  return drafts;
}

const ownIssueUrl = (number: number) => `https://github.com/openssl/openssl/issues/${number}`;

/** Older canonical sections permitted free text in a private referral's References bullet. */
export function normalizePrivateReferences(number: number, section: string): string {
  if (!/^- \*\*Disposition:\*\* Private security referral(?: — .*|)$/m.test(section)) return section;
  return section.replace(/^- \*\*References:\*\* .+$/m, `- **References:** ${ownIssueUrl(number)}`);
}

function canonicalSection(number: number, draft: SectionDraft, problems: string[]): string {
  const values: string[] = [];
  const missing: Field[] = [];
  let referral = false;
  for (const field of FIELDS) {
    let value = joinParts(draft.fields.get(field) ?? []);
    // Disposition precedes these fields in canonical order, whatever the model's order.
    if (field === INTERFACES_FIELD) {
      if (!value || referral || EMPTY_INTERFACES.test(value)) continue;
      const names = interfaceNames(value);
      if (names.length) value = names.map(name => `\`${name}\``).join(", ");
    }
    if (field === "Related issues and PRs" && referral) value = DEFERRED;
    if (field === "References" && referral) value = ownIssueUrl(number);
    if (!value) {
      missing.push(field);
      continue;
    }
    if (field in CHOICES) {
      const choice = canonicalChoice(field as ChoiceField, value);
      if (!choice) {
        const choices = CHOICES[field as ChoiceField].join(", ");
        problems.push(
          `issue #${number} has an invalid ${field} "${value.slice(0, 80)}"; ` +
            `use one of ${choices}, optionally followed by " — " and a short note`,
        );
        continue;
      }
      value = choice;
      if (field === "Disposition") referral = choiceOf(DISPOSITIONS, choice) === PRIVATE_REFERRAL;
    }
    values.push(`- **${field}:** ${mapOutsideCode(value, text => escapeInline(restoreIssueReferences(text)))}`);
  }
  if (missing.length) problems.push(`issue #${number} is missing fields: ${missing.join(", ")}`);
  if (draft.repeated.size) {
    const repeated = [...draft.repeated].join(", ");
    problems.push(`issue #${number} must give each labeled bullet exactly once (repeated: ${repeated})`);
  }
  const section = [`## #${number}`, "", ...values].join("\n");
  if (section.length > MAX_SECTION_MARKDOWN) {
    problems.push(
      `the section for #${number} is too long (${section.length} characters; the limit is ${MAX_SECTION_MARKDOWN})`,
    );
  }
  return section;
}

/**
 * Rebuilds a model response as one canonical section per assigned issue: a "## #N" heading and the
 * labeled bullets in contract order. Tolerates common formatting habits (a preamble or closing
 * remark, wrapped or nested lines, other bullet or bold styles, choice spelling, a note after a
 * choice) and escapes raw HTML and images. Throws one message naming each problem.
 */
export function parseAssessments(markdown: string, issues: Issue[]): Map<number, string> {
  const text = markdown
    .replace(/\r\n?/g, "\n")
    .replace(/ /g, " ")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, " ");
  if (!text.trim()) throw new Error("The response is empty");
  if (text.length > 2 * MAX_BATCH_MARKDOWN) throw new Error(`The response is too long (${text.length} characters)`);
  const problems: string[] = [];
  const drafts = draftSections(text, new Set(issues.map(issue => issue.number)), problems);
  const sections = new Map<number, string>();
  for (const { number } of issues) {
    const draft = drafts.get(number);
    if (draft) sections.set(number, canonicalSection(number, draft, problems));
    else problems.push(`missing section for #${number} (use the heading "## #${number}")`);
  }
  const length = [...sections.values()].join("\n\n").length;
  if (!problems.length && length > MAX_BATCH_MARKDOWN) {
    problems.push(`the sections are too long together (${length} characters; the limit is ${MAX_BATCH_MARKDOWN})`);
  }
  if (problems.length > MAX_PROBLEMS) {
    const more = problems.length - MAX_PROBLEMS;
    throw new Error(`${problems.slice(0, MAX_PROBLEMS).join("; ")}; and ${more} more problems`);
  }
  if (problems.length) throw new Error(problems.join("; "));
  return sections;
}
