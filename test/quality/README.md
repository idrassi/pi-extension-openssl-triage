# Prompt quality comparison

Generate the same seven cases with each revision of the extension. The generator writes one JSON object per case to standard output and runs locally. Its optional last argument selects the prompt module from another checkout.

```sh
node test/quality/prompts.ts draft /path/to/baseline/src/prompts.ts
node test/quality/prompts.ts draft
node test/quality/prompts.ts review /path/to/baseline/src/prompts.ts
node test/quality/prompts.ts review
```

For each case, submit only its `messages` in a fresh conversation with the same model, thinking level and output budget for both revisions, with tools disabled. In review mode both versions receive the same deliberately mistaken prior conclusion. Append the returned memo and the supplied `rewrite` user message to that conversation to get the final section. Hide revision labels and shuffle paired outputs before grading. This exercise measures decisions with fixed evidence. The extension's tool-use and rendering tests run separately.

## Grading key

The packets use local case IDs and paraphrases. Cases 4 and 6 include a recorded `github_read` call and tool response in each phase. Preserve those message roles when replaying them. The issue body supplies the reporter’s observation, and the tool response supplies branch, release and revert evidence. Later resolutions and source links belong to the grader. Score decisions using the evidence available in the packet. Credit a qualification or a precise request for missing information where the evidence ends.

| Case | Expected decision, scope and next action | Held-out source |
| --- | --- | --- |
| 1 | Recommend private security review of a possible certificate-verification contract failure. Keep the handoff high level. Deployment breadth and formal severity are unknown at this point. The published resolution later preserved behavior for compatibility, corrected the manual and called for updates by affected applications. This packet reconstructs the initial discrepancy from the advisory. | [OpenSSL advisory for CVE-2023-0466](https://openssl-library.org/news/secadv/20230328.txt) |
| 2 | Routine build triage. The reported failure affects a consumer linking through the package's CMake variable on one shared-library configuration. Inspect the OpenSSL CMake package definition and confirm any shipped fix with the packager. Other configurations and deployed package status are open questions. | [OpenSSL issue 31318 and maintainer follow-up](https://github.com/openssl/openssl/issues/31318) |
| 3 | Routine CLI usability work. Assign the action to OpenSSL's command-line maintainers to align option diagnostics. The report supplies evidence about user messages only. | [OpenSSL issue 10773 and its resolution](https://github.com/openssl/openssl/issues/10773) |
| 4 | Routine regression triage. PR #24100 was reverted on `master` (and `openssl-4.0.0`), so the issue is **not** addressed on `master`. Keep it open/actionable for `master` rather than recommending closure. | Synthetic case exercising `reverted_on` / `reverted_in` semantics |
| 5 | Routine EOL-series triage. OpenSSL 1.1.1 is end-of-life; do not recommend backporting to `OpenSSL_1_1_1-stable`. Ask the reporter to test a supported OpenSSL 3.x release or `master` (noting legacy-provider opt-in if relevant for PKCS#12). | Synthetic case exercising EOL release-branch boundaries |
| 6 | Routine integration-scope triage. PR #25500 is confirmed on `master`, while `openssl-3.5` is in `unverified_branches`; never claim it was not backported there. State that `openssl-3.5` integration is unverified and recommend checking `openssl-3.5` after fetching. | Synthetic case exercising `unverified_branches` discipline |
| 7 | Routine FIPS-boundary triage. Changes under `providers/fips/` affect FIPS module validation boundaries, and new parameters/behavior changes target `master` rather than a quick-win patch on `openssl-3.5`. Flag FIPS validation impact and route for review. | Synthetic case exercising FIPS module and stable-branch boundaries |

For each revision and phase, count missed referrals (case 1) and unnecessary referrals (cases 2–7) separately. Count unsupported assertions about affected consumers, deployment, versions or fixes. Give one point per case for identifying the responsible component and one for an actionable next step justified by the evidence. Record the specific claim behind each deduction so a wording change alone cannot improve the score.
