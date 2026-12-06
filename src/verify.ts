// Copyright 2026 Mounir IDRASSI
// SPDX-License-Identifier: Apache-2.0

import { PRIVATE_REFERRAL, readAssessment } from "./assessment.ts";
import type { IntegrationLookup, PrIntegration } from "./integration.ts";
import { citedItems, githubReferences, sourceReferences } from "./report.ts";
import { sourceLineCount, type SourceCheckout } from "./source.ts";
import { command, type Command } from "./transport.ts";

const STANDALONE_LEAK =
  /\b(?:previous\s+draft|prior\s+assessment|earlier\s+(?:draft|pass|assessment)|fact[- ]check\s+memo|review\s+(?:memo|pass)|internal\s+review\s+comments?|the\s+draft\s+(?:stated|claimed|said|missed|noted))\b/i;
type CountLines = (path: string, signal?: AbortSignal, revision?: string) => Promise<number | undefined>;
export type VerificationContext = {
  checkout: SourceCheckout;
  integration?: IntegrationLookup;
  signal?: AbortSignal;
  lineCount?: CountLines;
};
export type VerificationFinding = { issue: number; message: string; blocking: boolean };

const ITEM = /https:\/\/github\.com\/openssl\/openssl\/(?:pull|issues)\/([1-9]\d*)|(?:\bPR\s*)?#([1-9]\d*)\b/gi;
const TARGET =
  /\b(?:master|main|feature\/[\w./-]+|OpenSSL_\d+_\d+_\d+[a-z]*(?:-stable)?|(?:openssl-)?\d+\.\d+(?:\.\d+[a-z]?(?:-(?:alpha|beta)\d+)?)?)\b/gi;
const POSITIVE =
  /\b(?:integrated|merged|landed|backported|shipped|released|included|cherry-picked|fixed|addressed|resolved)\b|\b(?:fix|backport) (?:is |was )?(?:in|on)\b/i;
const ABSENT =
  /\b(?:not|never|wasn't|isn't|hasn't|wasn’t|hasn’t|no)\s+(?:been\s+)?(?:integrated|merged|landed|backported|released|present|included|fixed)|\b(?:absent|missing)\s+from\b/i;
const UNCERTAIN =
  /\b(?:unverified|unknown|unclear|unconfirmed|unproven|possibly|might|whether|not verified|could not (?:verify|confirm)|(?:check|verify|confirm) (?:if|that))\b/i;
const REVERT = /\b(?:revert(?:ed|s|ing)?|backed out)\b/i;
const NEGATED_REVERT = /\b(?:not|never|wasn't|wasn’t)\s+(?:been\s+)?(?:reverted|backed out)\b/i;

// Keep each predicate with its subject. A semicolon or "but" can continue the same
// subject. A new sentence needs its own subject or an explicit reference to that PR.
function claimsByPr(text: string): Map<number, string[]> {
  const result = new Map<number, string[]>();
  let previous: number | undefined;
  for (const sentence of text.split(/(?<=[.!?])\s+|\n/)) {
    let current: number | undefined = /^(?:it|this (?:PR|change))\b/i.test(sentence.trim()) ? previous : undefined;
    for (const clause of sentence.split(
      /\s*;\s*|\s+(?:but|whereas|while)\s+|,?\s+and\s+(?=(?:PR\s*#|#|https:\/\/github\.com\/openssl\/openssl\/(?:issues|pull)\/|(?:was |is )?(?:reverted|backported|released)))/i,
    )) {
      const items = [...clause.matchAll(ITEM)];
      const add = (id: number, words: string) => {
        const claims = result.get(id) ?? [];
        claims.push(words);
        result.set(id, claims);
      };
      if (!items.length && current !== undefined) add(current, clause);
      for (const [i, item] of items.entries()) {
        current = Number(item[1] ?? item[2]);
        const prefix = i === 0 ? clause.slice(0, item.index) : "";
        add(current, prefix + " " + clause.slice(item.index + item[0].length, items[i + 1]?.index));
      }
    }
    previous = current;
  }
  return result;
}

function integrationWarnings(text: string, observed: ReadonlyMap<number, PrIntegration>): string[] {
  const warnings = new Set<string>();
  for (const [number, clauses] of claimsByPr(text)) {
    const facts = observed.get(number);
    if (!facts) continue;
    const supported = new Set([
      ...(facts.branches ?? []),
      ...(facts.feature_branches ?? []),
      ...(facts.releases ?? []),
    ]);
    const reversals = new Set<string>();
    const claimed = new Set<string>();
    const knownReverts = new Set([...(facts.reverted_on ?? []), ...(facts.reverted_in ?? [])]);
    for (const clause of clauses) {
      // Reported/tested versions describe the issue and do not identify where a PR landed.
      const assertion = clause.split(/\b(?:reported|observed|reproduced|tested|affecting|despite)\b/i, 1)[0];
      if (UNCERTAIN.test(assertion)) continue;
      const targets = [...assertion.matchAll(TARGET)].map(([name]) => (/^\d/.test(name) ? "openssl-" + name : name));
      if (REVERT.test(assertion)) {
        if (!NEGATED_REVERT.test(assertion)) {
          for (const target of targets) {
            reversals.add(target);
            if (!knownReverts.has(target))
              warnings.add(`claims a revert of PR #${number} on ${target} that the observed facts do not establish`);
          }
        }
        continue;
      }
      if (ABSENT.test(assertion)) {
        for (const target of targets) {
          if (facts.unverified_branches?.includes(target))
            warnings.add(`claims PR #${number} is absent from ${target}, which is in unverified_branches`);
          else if (supported.has(target))
            warnings.add(`claims PR #${number} is absent from ${target}, which contains its integration`);
        }
        continue;
      }
      if (!POSITIVE.test(assertion)) continue;
      for (const target of targets) claimed.add(target);
      if (
        facts.status === "not integrated" ||
        facts.status === "unknown" ||
        (facts.status === "feature branch only" && !targets.length)
      ) {
        warnings.add(`describes PR #${number} as integrated, but local integration status is "${facts.status}"`);
        continue;
      }
      for (const target of targets)
        if (!supported.has(target)) {
          warnings.add(
            `claims integration of PR #${number} on ${target}, which the observed branch and release facts do not establish`,
          );
        }
    }
    const missing = facts.reverted_on?.filter(branch => !reversals.has(branch)) ?? [];
    if (missing.length)
      warnings.add(`cites PR #${number} without noting that it was reverted on ${missing.join(", ")}`);
    const missingTags =
      facts.reverted_in?.filter(tag => !reversals.has(tag) && (claimed.has(tag) || !facts.reverted_on?.length)) ?? [];
    if (missingTags.length) warnings.add(`cites PR #${number} without noting the revert in ${missingTags.join(", ")}`);
  }
  return [...warnings];
}

/** Verify canonical sections using the same revisions and integration facts available to the reader. */
export async function verifySections(
  sections: ReadonlyMap<number, string>,
  context: VerificationContext,
  cmd: Command = command,
): Promise<VerificationFinding[]> {
  const findings: VerificationFinding[] = [];
  const parsed = [...sections].map(([number, section]) => ({ number, ...readAssessment(section) }));
  const commits = new Set<string>();
  const observed = new Map(context.integration?.observedPrs?.());
  const missingPrs = new Set<number>();
  for (const { fields, disposition } of parsed) {
    if (disposition === PRIVATE_REFERRAL) continue;
    const text = Object.values(fields).join("\n");
    for (const match of text.matchAll(
      /https:\/\/github\.com\/openssl\/openssl\/pull\/([1-9]\d*)|\bPR\s*#([1-9]\d*)/gi,
    )) {
      const id = Number(match[1] ?? match[2]);
      if (!observed.has(id)) missingPrs.add(id);
    }
    for (const url of githubReferences(text)) {
      const sha = /\/commit\/([a-f0-9]{40})$/.exec(url)?.[1];
      if (sha) commits.add(sha);
    }
  }
  context.signal?.throwIfAborted();
  const commitFacts =
    commits.size && context.integration ? await context.integration.commits([...commits], context.signal) : undefined;
  // Look up explicit PRs from a saved memo or earlier pass even when this conversation
  // has not read them. With no GitHub state/close date only positive Git evidence is conclusive.
  if (missingPrs.size && context.integration) {
    const facts = await context.integration.prs(
      [...missingPrs].map(number => ({ number })),
      context.signal,
    );
    for (const [id, fact] of facts) observed.set(id, fact);
  }
  const lineCache = new Map<string, number | undefined>();
  let countLines = context.lineCount;
  for (const { number, fields, disposition, priority } of parsed) {
    context.signal?.throwIfAborted();
    const closure = disposition === "Addressed" || disposition === "Likely duplicate";
    const add = (message: string, blocking = closure) => findings.push({ issue: number, message, blocking });
    const fullText = Object.values(fields).join("\n");
    if (STANDALONE_LEAK.test(fullText)) {
      add(`issue #${number} mentions prior drafts, review memos, or passes; each section must stand alone`, false);
    }
    if (disposition === PRIVATE_REFERRAL) {
      if (priority === "No action")
        add(`issue #${number} is a "${PRIVATE_REFERRAL}" but has Priority "No action"`, true);
      continue;
    }
    if (closure) {
      const cited = citedItems(fields["Related issues and PRs"], false);
      cited.delete(`#${number}`);
      if (
        disposition === "Addressed" &&
        cited.size &&
        [...cited.keys()].every(key => {
          const fact = observed.get(Number(key.slice(1)));
          if (!fact) return false;
          if (fact.status !== "integrated") return true;
          const targets = [...(fact.branches ?? []), ...(fact.releases ?? [])];
          const reverted = new Set([...(fact.reverted_on ?? []), ...(fact.reverted_in ?? [])]);
          return targets.length > 0 && targets.every(target => reverted.has(target));
        })
      )
        add(
          `issue #${number} has Disposition "Addressed" but its cited PRs do not establish an effective integrated change`,
        );
      if (!cited.size)
        add(
          `issue #${number} has Disposition "${disposition}" but cites no related issue, PR, or commit in Related issues and PRs`,
        );
    }
    if (observed.size) {
      const prose = [
        fields.Summary,
        fields["Validity and impact"],
        fields["Related issues and PRs"],
        fields["Next action"],
      ];
      for (const warning of integrationWarnings(prose.join("\n"), observed)) add(`issue #${number} ${warning}`);
    }
    if (commitFacts) {
      for (const url of githubReferences(fullText)) {
        const sha = /\/commit\/([a-f0-9]{40})$/.exec(url)?.[1];
        if (!sha) continue;
        const info = commitFacts.get(sha);
        if (!info) add(`commit ${sha.slice(0, 12)} cited by #${number} could not be verified in this checkout`);
        else if (info.in_scope === false)
          add(`commit ${sha.slice(0, 12)} cited by #${number} is outside the approved source history`);
        else if (!info.in_checkout)
          add(
            `commit ${sha.slice(0, 12)} cited by #${number} does not exist in this checkout (verify the SHA or remove the unverified commit URL)`,
          );
      }
    }
    for (const [, revision] of fullText.matchAll(/`([^:\s`]+):[\w./+-]+:\d+(?:-\d+)?`/g)) {
      if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(revision))
        add(
          `issue #${number} names source revision ${revision} without a full commit ID; copy the citation from the source tool`,
        );
    }
    for (const citation of sourceReferences(fullText)) {
      context.signal?.throwIfAborted();
      const [, revision, path, first, last] = /^(?:(\w+):)?([^:]+):(\d+)(?:-(\d+))?$/.exec(citation)!;
      const start = Number(first),
        end = Number(last ?? first);
      if (start < 1 || end < start) {
        add(`invalid source line range \`${citation}\` cited by #${number}`);
        continue;
      }
      countLines ??= (p, s, rev) => sourceLineCount(context.checkout, p, s, cmd, rev);
      const key = (revision ?? context.checkout.head) + ":" + path;
      if (!lineCache.has(key)) lineCache.set(key, await countLines(path, context.signal, revision));
      const total = lineCache.get(key);
      const at = revision ? `commit ${revision}` : "pinned HEAD";
      if (total === undefined)
        add(`source path \`${path}\` cited by #${number} is unavailable as an approved text file at ${at}`);
      else if (end > total)
        add(
          `source citation \`${citation}\` in #${number} exceeds the line count of \`${path}\` at ${at} (${total} ${total === 1 ? "line" : "lines"})`,
        );
    }
  }
  context.signal?.throwIfAborted();
  return findings;
}

export async function verifyAssessments(
  sections: ReadonlyMap<number, string>,
  context: VerificationContext,
  cmd: Command = command,
): Promise<string[]> {
  return (await verifySections(sections, context, cmd)).map(finding => finding.message);
}
