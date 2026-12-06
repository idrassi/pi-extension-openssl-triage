# OpenSSL issue triage for Pi

`/openssl-triage` drafts and independently reviews a private, standalone Markdown report on a range of openssl/openssl issues. The report is kept in your OpenSSL checkout's Git directory, where Git never tracks it. The extension does not post comments, change labels, close issues, open PRs, or change Git state.

## Install

Requires **Pi 1.7**, **Node.js 24+**, **Git 2.25+**, either an authenticated `gh` or `curl`, and chat models configured in Pi. Tested with Git 2.25 (Ubuntu 20.04) and 2.53; source searches are faster from Git 2.38, which can stop at each file's first matches. Run from a checkout that fetches `github.com/openssl/openssl` or a fork of it, i.e. a remote at `github.com/<owner>/openssl` (a fork with an `upstream` remote also works; `openssl/openssl` is used whenever the checkout has it). Optionally, a web reader tool in Pi, such as `nano_gpt_web_scrape` from [pi-extension-nano-gpt](https://github.com/idrassi/pi-extension-nano-gpt), lets a run keep reading GitHub while a rate limit is spent; see [Web reader fallback](#web-reader-fallback).

Install directly from GitHub. You do not need to clone this repository or run `npm install` yourself:

```sh
pi install https://github.com/idrassi/pi-extension-openssl-triage
```

Then start Pi in your OpenSSL checkout and run `/openssl-triage`:

```sh
cd /path/to/openssl
pi
```

If you already have a local clone of **this extension**, you can run `pi install "$PWD"` from its root instead. To try it for one session without changing your Pi settings, run `pi -e /absolute/path/to/pi-extension-openssl-triage/extensions/openssl-triage/index.ts` from the OpenSSL checkout.

## Use

| Command | Action |
| --- | --- |
| `/openssl-triage` | Prompt for the starting issue number or canonical issue URL. |
| `/openssl-triage 33930` | Include #33930 and newer, through the latest issue/PR number observed at the start. |
| `/openssl-triage 33930 33970` | Limit the run to an inclusive range. Useful for splitting large or expensive runs. |
| `/openssl-triage resume [minutes\|off]` | Continue an interrupted run. Optionally override its batch timeout, or switch models for the unfinished pass. |
| `/openssl-triage discard` | Delete this checkout's saved work after confirmation. Does not change published reports. |
| `/openssl-triage config` | Edit and save the models, pass counts, and issue limit without running the pipeline. |
| `/openssl-triage batch [1-6]` | Set the default number of issues per model batch for new runs (default 4). |
| `/openssl-triage thinking` | Edit and save thinking levels for individual steps without running the pipeline. |
| `/openssl-triage timeout` | Set the default batch timeout in minutes for new runs. |
| `/openssl-triage triaged [skip\|include]` | Choose whether new runs skip issues that already have a `triaged:` label. By default they include them. |
| `/openssl-triage web [auto\|off\|<tool>]` | Choose the web reader tool runs use while a GitHub rate limit is spent, or none, so that only `gh` or `curl` are used. By default runs use NanoGPT's scraper if Pi has it, and otherwise an MCP reader. |
| `/openssl-triage stats` | Inspect the latest run in this Pi session, including per-pass usage and failure diagnostics. After restarting Pi, it points to the saved summary. |

First use opens a wizard. The default is one draft step with `deepseek/deepseek-v4.1-flash-1017`, one review-and-rewrite pass with the same model, and one with `google/gemini-4-neon`. The wizard recognizes these IDs on gateways such as NanoGPT, if available. It also respects Pi's scoped model list. Choose a replacement in the wizard if a preferred model isn't available. There are zero to five configurable review steps, each with its own model and one to three passes. A repeated review pass starts from the previous pass's updated report. The wizard's last step sets the [issue limit](#issue-limit), 80 unless you choose another. The model IDs, pass counts, thinking overrides, issue limit, optional batch timeout, whether to skip already-triaged issues, and the web reader choice are saved in `<agent-dir>/openssl-triage/pipeline.json` (normally under `~/.pi/agent/`). The starting issue is never reused as a default.

The extension inventories the issue numbers in scope (including closed issues, excluding PRs, and leaving out already-triaged issues if you [choose to skip them](#skip-already-triaged-issues)). Before any model calls, it shows the GitHub backend, how rate limits are handled, how complete the checkout's [integration evidence](#openssl-pr-integration) is, issue count, pass plan, and report path, and asks for confirmation. During the run, it shows live wall time and model cost for the current pass and the whole run. Press **Esc** or **Ctrl+C** to cancel. Failed or cancelled runs publish nothing. Once the UI says **Publishing report…**, cancellation is disabled while the final filesystem operation completes. Publication is atomic and never replaces a file that changed since the confirmation.

Each run writes its own report to `.git/openssl-triage/` in the checkout's Git directory, which linked worktrees share. The file is named by issue range and inventory time (UTC), for example `openssl-triage-33930-34070-20261130T151500Z.md`, so a new run never replaces an earlier report. Git doesn't track or push anything in that folder, so `git add -A` can't publish a report. The confirmation, completion message, and widget show the full path. On Unix the folder is created with mode `0700` and reports with `0600`. Reports contain private assessments: keep copies out of shared or synced folders, and delete old ones you no longer need.

Cost uses Pi's finalized usage: provider-reported charges where supplied, catalog estimates otherwise. Missing usage and zero catalog prices for consumed token categories are flagged as unpriced unless the provider supplies billed cost. Totals are not a billing guarantee; they may omit charges the provider doesn't return, or differ from subscription/quota consumption. Elapsed time includes inventory and report publication, but not time spent in setup or at the confirmation prompt.

### Report layout

The report starts with the scope, source commit, generation time, extension version, pass models and thinking levels, and model usage across all attempts. The **Bottom line** lists every private security referral by issue ID, including closed issues. Up to five general priority highlights and the disposition counts follow. Numbered sections cover related work, assessments by subsystem, closed issues, suggested priorities, cross-cutting observations, and issues skipped as already triaged. **References checked** links cited GitHub items and source locations back to the assessments.

**Validity and impact** identifies the user-visible consequence, the release and configuration covered by the evidence, and any gap that changes who should act. **Confidence** rates the disposition. Deployment scope can remain uncertain even when the next action is clear. For an effect across components, the assessment links a caller's documented expectation to the observed consequence. The optional **Affected interfaces** field lists exact public symbols or documented configuration keys in backticks. **Cross-cutting observations** groups ordinary issues that name the same interface, even across different subsystems and PRs. Shared related-work citations are listed separately. Duplicate decisions remain per issue.

Drafts and rewrites use the same labeled fields per issue. The extension rebuilds each response into that structure before checking it. It tolerates common formatting habits: a preamble or closing remark, wrapped or nested lines, other bullet or bold styles, choice spelling and case, a note after a choice such as `Review (needs a decision)`, and issue references written percent-encoded, such as `%2317874` for `#17874` (left alone inside URLs and code). Raw HTML and images are escaped rather than rendered. If a response still can't be assembled, the model gets one tool-free repair request that names each problem. Once structured, the extension also runs deterministic local checks against the checkout and observed PR integration facts—catching nonexistent commit SHAs, unavailable or out-of-range source citations at their cited commit, contradictions with local PR integration/revert/`unverified_branches` facts, unsupported `Likely duplicate`/`Addressed` dispositions without citations, private-referral policy slips, and references to prior drafts or review memos—and gives the model one targeted correction turn when any discrepancy is found. Source citations use backticked `path:line` for pinned HEAD and `<full-commit>:path:line` for another revision. The same forms accept a line range. Unresolved evidence behind an Addressed or Likely duplicate decision, and unresolved private handoff requirements, keep the batch pending for resume. Other outstanding findings appear next to the affected issue in the report. A private referral’s references contain only its own issue. The extension then checks coverage and assembles the full report across batches without another model call. These checks do not prove every prose claim, so still verify before taking action. Related work cited as a bare `#N` counts in the duplicate map, cross-cutting observations, and reference index, just like a full link. Only complete lists of named interfaces enter the interface index. Qualified prose stays in the individual assessment.

### Resume after an interruption

If triage times out, fails, or is cancelled, run `/openssl-triage resume` from the **same OpenSSL checkout**. This also works after restarting Pi with the same agent directory. You can keep the current model or pick another available model and thinking level for the unfinished pass. The optional **One issue per batch** setting can help after a timeout. These choices apply to the saved run, not your default pipeline.

Triage saves each validated batch and completed fact-check memo as it goes. Completed passes and batches are skipped; a saved memo lets the replacement model start at the rewrite. If the interruption happened **before** the memo or draft was finished, that unfinished batch starts again. In-flight responses, tool results, and transcripts are not saved. The original issue inventory and source commit stay pinned on resume. If all model work finished but publication failed, resume publishes without model calls. It lays out the report with the installed version of the extension, so an update doesn't strand finished work. If the report was already published and only the checkpoint remained, resume leaves the report as it is and removes the checkpoint. Live totals and `/openssl-triage stats` cover the current attempt. The report's model usage covers every attempt saved in the checkpoint, except a batch cut short by a forced kill. If you switch a pass's model on resume after part of that pass was saved, the report names both models.

Checkpoints are private files under `<agent-dir>/openssl-triage/checkpoints/` (`0600` on Unix). They contain issue bodies and intermediate assessments, so keep them private. A checkpoint is removed after publication and is never silently replaced by a new run. Use `/openssl-triage discard` to start over. After a forced process kill, if Pi reports a stale `.lock` file, remove only that lock after verifying the process listed in it is no longer running.

### Batch timeout

There is **no batch time limit by default**. After setting up the pipeline, run `/openssl-triage timeout` to enter a limit in minutes, or set it directly with `/openssl-triage timeout 30`. Fractional minutes are supported. Use `off` or `0` to remove the limit. The setting is saved as `batchTimeoutMinutes` in `pipeline.json` and applies to new runs.

A batch timeout covers model requests, tool calls (including waits for GitHub rate limits), retry waits, structural repair, and final local verification within that batch. `/openssl-triage resume` keeps the saved run's setting; `/openssl-triage resume 60` changes it to 60 minutes for that run, and `/openssl-triage resume off` disables it without changing the default. The confirmation screen shows the effective setting. Request-count limits, provider timeouts, and manual cancellation still apply.

### Skip already-triaged issues

By default, a run assesses every issue in its range, including issues OpenSSL maintainers have already triaged. To leave those out, run `/openssl-triage triaged skip` after setting up the pipeline. `/openssl-triage triaged include` restores the default, and `/openssl-triage triaged` asks. The choice is saved as `skipTriaged` in `pipeline.json` and applies to new runs; a resumed run keeps the inventory it started with.

An issue counts as triaged if it has a label starting with `triaged:`, such as `triaged: bug` or `triaged: question`, when the inventory is taken. No other label counts: an issue with only `issue:` or `resolved:` labels is still assessed, and so is a closed issue without a triage label. The confirmation shows how many issues were skipped. The [issue limit](#issue-limit) counts only the issues left to assess, so a range that is mostly triaged can fit in one run. The report's header says that skipping was on, and a **Skipped as already triaged** section lists each skipped issue with its title, state, and triage labels. Skipped issues are not sent to the models. The models are told that the inventory leaves them out, and GitHub search still finds them when the models look for duplicates.

### Issue limit

A run assesses at most 80 issues by default. The limit is checked while the inventory is taken, before the confirmation, so a range with more issues stops with a message to split it, and no model request is made. To change the limit, run `/openssl-triage config` and pick a value at its last step, or choose **Other…** to enter any whole number from 1 to 500. A range spans at most 500 issue/PR numbers, so it can't hold more issues than that. The limit is saved as `maxIssues` in `pipeline.json`, only when it differs from 80, and applies to new runs; a resumed run keeps its inventory.

A higher limit makes a run longer and costlier, since batches run one after another and each pass assesses every issue. The draft and fact-check prompts also grow, because each lists every issue in the run, by number and title, as context for spotting duplicates. The confirmation shows the issue count and passes before any model request.

### Model request retries

A failed model request can be retried up to twice on transient errors such as HTTP 408, 429, 500, 502, 503, 504, or a dropped response stream. The extension resumes from the same conversation and does not rerun completed tools or restart the pass. Known authentication, billing or quota exhaustion, invalid input, and context overflow errors are not retried. This policy covers model requests; GitHub rate limits are handled separately (see [GitHub access](#github-access)).

The default waits are one and two seconds. If the provider sends `Retry-After` or `Retry-After-Ms`, the extension follows it up to a 60-second wait; it stops rather than retrying early if the wait exceeds that limit or the remaining batch time. Any configured batch timeout and the request-count limit still apply, and cancellation also works during the wait. Retry waits appear in live progress and `/openssl-triage stats`; the saved diagnostics include retry details per pass. Failed attempts may still consume model usage.

### Troubleshoot a failed run

`/openssl-triage stats` shows where the run stopped: the pass, batch, and activity (for example, fact-checking or rewriting). It also counts the responses that needed the structural repair request, by pass, with the problems that made the latest one fail. For model failures it gives a failure summary and, when Pi receives them, the last observed HTTP status and request or response IDs. The status and request ID may describe an earlier attempt if the provider retried internally. An HTTP 200 only means the stream opened; it can still fail afterward. The token count is cumulative across requests, not the size of a single model context.

If Pi returned error text, choose **Show provider error excerpt** in the same session to see a short, best-effort redacted excerpt. It can still contain text echoed by the provider, so review it before sharing. The excerpt is not persisted.

The latest outcome is saved locally in `<agent-dir>/openssl-triage/last-run.json` (normally `~/.pi/agent/openssl-triage/last-run.json`, mode `0600` on Unix). It contains run metadata, a failure summary, and the problems behind each structural repair, which can quote a few words of a response (an unrecognized choice); not prompts, issue bodies, tool results, provider error bodies, or full transcripts. The next finished run replaces it.

### GitHub access

The extension prefers `gh` if `gh auth status --hostname github.com` succeeds. If `gh` is missing or the check fails, it switches to `curl` for both the inventory and the read-only issue, PR, comment, and search tools. Models never run either command directly. If neither client can be used, the run stops before any model calls.

`curl` works without a GitHub account using the public REST API. GitHub's anonymous quotas are lower, especially for searches; large ranges or multiple review passes may hit them. Use a narrower range or configure a token in `GH_TOKEN` or `GITHUB_TOKEN` in Pi's environment for authenticated curl. Alternatively, run `gh auth login --hostname github.com`. With authentication, the extension uses GraphQL for efficient numeric inventory lookups; without it, inventory uses REST, not the GitHub search index.

GitHub limits searches to 30 a minute (10 without an account) and other API reads to 5,000 an hour (60 without an account), and each response says how much of the current window is left. When a window is used up, the next request in it is read through a web reader tool if Pi has one (see [Web reader fallback](#web-reader-fallback)), and otherwise waits for the reset instead of failing. A model can't wait out a limit itself, so a failed search would silently cost it evidence. A search waits at most a minute; other reads can wait up to an hour, which in practice only happens without an account. If GitHub refuses a request under a secondary rate limit, the extension waits as long as `Retry-After` asks, or a minute and then longer if it doesn't say, and retries up to three times. A wait that would last more than an hour fails the read instead. Waits show in live progress with a countdown. Cancellation works during a wait, and a configured batch timeout includes it.

### Web reader fallback

While a GitHub rate limit is spent, a run doesn't have to wait. It reads the same public REST URL, such as `https://api.github.com/repos/openssl/openssl/issues/33930`, through a web reader tool that another Pi extension or an MCP server provides. The tool fetches the URL from its own network, outside your GitHub limits. This covers the inventory, issue bodies, searches and eligible evidence reads. Timeline requests wait for the API because cross-reference payloads can identify only the linking repository. Timeline HTTP clients disable redirects, including when they use credentials from gh. GraphQL needs your authentication, so a GraphQL request still waits. Without a usable reader, a run waits as before.

The extension knows two kinds of web readers:

- `nano_gpt_web_scrape` from [pi-extension-nano-gpt](https://github.com/idrassi/pi-extension-nano-gpt). Each read is billed by NanoGPT ($0.0015 a page in testing), and a large list page takes several reads.
- MCP readers: tools named `mcp__<server>__<tool>` that take only a `url` and whose name says they read, fetch, scrape, or crawl pages, such as the reference `fetch` server. A browser's navigate tool also takes only a URL, but acts, so it doesn't count. Where a reader offers it, the extension asks for a raw (`raw`) and fresh (`no_cache`) copy at the largest `max_length`. Some reader services count each request against a plan quota.

By default, a run uses NanoGPT's scraper if Pi has it, and MCP readers otherwise, in order of name. The MCP readers stand in for NanoGPT's scraper only once it turns out unusable for the run: blocked by NanoGPT's subscription-only mode, without an API key, or returning altered JSON (see below). Failures that pass, such as timeouts, don't hand reads over; the scraper is asked again (see below). To use one reader and no other, run `/openssl-triage web <tool>`, for example `/openssl-triage web mcp__fetch__fetch`; if that tool isn't in the session or can't be used, the run waits. `/openssl-triage web off` uses no reader, so only `gh` or `curl` reach GitHub, and `/openssl-triage web auto` restores the default. `/openssl-triage web` lists the choices with the readers in the current session. The choice is saved as `webReader` in `pipeline.json` (`false` for none, or the tool name; omitted for the default) and applies to new and resumed runs. The confirmation shows which reader a run uses.

Only GitHub's own answer is used: GitHub's JSON, laid out exactly as GitHub's API sends it. A reader that converts or reformats pages fails this check and is not used again in the run, because such tools can change text inside the JSON too. In testing, one MCP web reader collapsed the spaces of an issue's code, turned an escaped `\r` into a carriage return, and dropped an HTML comment, all in valid JSON. A read that fails for another reason, such as a timeout or a refusal by GitHub, is tried again after 15 seconds. A reader that fails three reads in a row rests for two minutes, and reads wait for the end of the rest or for the limit, whichever comes first; each rest that follows straight after another is twice as long, up to 30 minutes. A read that no reader can serve, because every reader was set aside or the item is too large (see below), waits for the limit. Live progress counts the reads each reader answered, and `/openssl-triage stats` and `last-run.json` say why a reader was set aside, with its last error.

Reads through a reader are anonymous: they show what anyone sees without signing in. For example, a maintainer whose organization membership is private appears as a contributor, and a PR timeline can list a few more events. NanoGPT returns at most 100 KiB of a page, so a larger list page, such as 50 inventory entries or ten long search hits, is read as several smaller pages and joined. A single item over that size, such as an issue with a very long body, can't be read this way; that read waits for the limit.

Pi lets a tool call other tools, but not a command. So the extension registers a hidden tool, `openssl_triage_tool_access`, that Pi hands the session's callable tools; requests leave out its declaration, so models never see it. If your session's tool settings leave it inactive, for example `pi --tools read,bash`, no web reader is available and the confirmation says why; add `openssl_triage_tool_access` to such a list. The extension runs the reader itself, not as a model's tool call, so `tool_call` hooks, such as a permission extension's prompts, don't see these reads. The URLs it reads, including the models' search terms, go to the reader's provider.

The tools read only `openssl/openssl`. GitHub answers for an issue that moved to another repository with a redirect, and `gh` follows a redirect that names its destination, which it does when your account can read that repository, even a private one. So every issue, comment, timeline event, PR, changed file and search hit must name `openssl/openssl`, or the read fails as moved and none of its data reaches the model. The inventory skips moved numbers, like deleted ones.

The model's GitHub reads are kept for the run and shared by every pass and batch. When a review pass repeats a draft's search or PR read, or reads a comment in full from a page it has listed, no request is sent. Results are trimmed to what the tools return before they are kept. Failed reads and searches GitHub reports as incomplete are not kept. A resumed run starts with an empty cache, so it reads GitHub afresh. Live progress, `/openssl-triage stats` and `last-run.json` show how many requests the tools made, how many repeats the cache answered, and how many rate-limit waits there were.

### OpenSSL PR integration

OpenSSL pushes integration commits itself, so GitHub shows an integrated PR as closed and unmerged. Every integration commit names its PR in a `Merged-from:` trailer (`(Merged from …)` in older history), including each backport. The extension reads these trailers from your checkout's fetched OpenSSL branches (`master`, the release branches, and `feature/*`) and from its release tags, which still reach a backport that a shallow fetch cut from its branch. A fork's own staging and topic branches outside `feature/*` are ignored, as are any remote branches that are not under `refs/remotes/<openssl remote>/`.

The remote these branches come from is `github.com/openssl/openssl` when the checkout has one. Otherwise a fork remote (`github.com/<owner>/openssl`) stands in for it, so the checkout needs no upstream remote. A remote whose repository is not named `openssl` (for example a mirror kept under another name) is not recognized. Integration status is never left to the model.

Your copies of these branches can be incomplete: never fetched, fetched a while ago, or cut short by a shallow fetch (`git clone --depth`, or `git fetch --depth` of one branch). So before the confirmation, the extension compares them with openssl/openssl's current branches and checks whether the repository is shallow. It reads the upstream branch heads and release tag objects with an anonymous `git ls-remote` using isolated Git configuration. This uses no GitHub API quota. A stale tracking tip whose public history can be verified counts as checked for PRs closed before that tip. Other divergent copies leave that branch unverified. A shallow copy counts for PRs closed after its cut. A missing branch counts for none, unless its release series had no release in the year before the PR closed. The public advertisement pins branch commits and the exact tag object of each recognized release. A stale tracking tip qualifies only when a verified release in that series establishes its history. Fork-only names and divergent fork commits confer no access. The confirmation and the report's **Integration evidence** line name the branches that could not be fully checked; fetch them for complete results. If the comparison fails, for example offline, PR integration is unknown and source reads are limited to the pinned commit and its ancestors.

Stable-release triage accounts for permitted accessor backports. FIPS review follows the build inputs of the affected release, including shared provider code linked into the module. [OpenSSL release strategy](https://openssl-library.org/policies/releasestrat/) · [Stable Release Updates Policy](https://openssl-library.org/policies/technical/stable-release-updates/) · [OpenSSL 3.5 digest build rules](https://github.com/openssl/openssl/blob/openssl-3.5/providers/implementations/digests/build.info)

Every PR read and PR search hit includes an `integration` object with one of these statuses:

- `integrated`, with the branches, the earliest release of each series that contains the change, and integration commit URLs to cite. When a later commit reverted the change, `reverted_on` names those branches and `reverted_in` the earliest release of each series with the revert; a later re-application cancels the revert on the branches and releases that contain it.
- `feature branch only`.
- `not integrated`, when no branch that could hold the change has it.
- `unknown`, when the checkout has no fetched public branches, when a branch that could hold the change could not be checked, or when the PR closed before February 2017. The first trailer dates from April 2016, but until 2017 many integrations carried only an informal `GH: #N` line, so a missing trailer proves nothing for those PRs.

`unverified_branches` lists the release branches that could not be checked for that PR, and the models are told never to call the change absent from them. Without the comparison, the object instead gives `refs_current_to`, the date of the newest commit on your branches. Search hits get a short form with one commit URL, and a PR read gives the details. The `timeline` (or `pr-timeline`) read covers both issues and PRs: it marks each referenced commit with the PR it integrates and its branches and releases, and lists same-repo cross-referenced issues and PRs (with brief integration facts for PRs). This exposes both linking PRs on issues and superseding PRs: a commit that only mentions a PR is not that PR's integration. Apart from the comparison, the lookups only read Git objects and refs, and are cached for the run.

### Per-step thinking levels

The first-run wizard does not ask for thinking levels; every step starts on **Auto**. To customize levels before your first run, save the pipeline with `/openssl-triage config`, then run `/openssl-triage thinking`. If you already reached the run confirmation, decline it: the pipeline is saved and no model calls have been made.

In `/openssl-triage thinking`, select a step, pick a level, and repeat for any other step you want to change. Select **Save thinking levels** to apply the changes. For example, choose `high` for the draft and `xhigh` for a review if its model supports it. Steps can use different levels even when they use the same model. A review step uses its level for both fact-checking and rewriting, including repeated passes.

**Auto** uses the level pinned by Pi's model scope, or requests `medium` otherwise, adjusted to the available levels for the model (`off` for a non-reasoning model). The picker uses the same model capabilities as Pi's `/thinking`; `xhigh` and `max` only appear when the selected model advertises them. If a saved override is no longer supported, fix it in the picker before running. Changing a step's model in `/openssl-triage config` resets that step to Auto. The confirmation and stats show the level requested for each pass; the main Pi session's thinking setting is not changed.

## Design and limits

- Every draft and review receives the complete text body of each assigned issue as returned by GitHub, without a character cutoff. Issue bodies are fetched once per run (or reused from inventory when available); if a body cannot be retrieved, the run fails rather than assuming it is empty. PR descriptions and individual comments can also be read in full. Long comments are previewed in comment listings and can be retrieved using their `comment_index` on that page. Attachments and linked pages are not fetched.
- Each pass covers the same inventoried issues in batches of up to four by default (configurable from 1 to 6 with `/openssl-triage batch`). The extension uses smaller batches for longer bodies and smaller model context windows. Each batch uses a fresh in-memory Pi agent with the selected model and Pi's existing provider credentials. A review gets the previous pass's assessments, writes a private fact-check memo, then rewrites in the **same** conversation in an uninterrupted batch. Only the revised sections advance to the next pass. The memo is saved in the private checkpoint until the rewrite succeeds; transcripts are not saved.
- Each model is instructed to decide whether a private referral is warranted before starting lookups for an issue. If a credible unresolved concern emerges at any point, the model is instructed to stop research on that issue and recommend private handoff. The report records `Deferred for private review` for related work on new referrals and omits interface tags from them. The search decision depends on the model. The prompts include a dated summary of the project's threat model. [OpenSSL security policy](https://openssl-library.org/policies/general/security-policy/)
- For ordinary issues, the prompts request separate issue and PR searches, including PRs opened before each issue. Reviewers check the claim that changes the disposition or owner. A claim about an affected application needs evidence about that caller. A dismissal as misuse or documentation-only work needs evidence about the documented contract. An upstream fix and an installed vendor package each require evidence for that baseline. Review memos carry the deciding citation, scope and uncertainty into the rewrite and resume paths.
- Model-facing tools are fixed public `openssl/openssl` GitHub reads (issues, PRs, comments, PR inline code-review comments, PR changed paths with line counts, and issue/PR timelines) and searches, plus read-only local Git tools for literal searches, text reads, directory listings, commit history (`source_log`), and committed patch inspection (`source_commit`) across pinned `HEAD` and fetched public OpenSSL branches and release tags. They read Git's objects, never the working tree or unrelated local branches, so untracked, ignored, modified, and private local-branch files are out of reach, and so are submodule contents. There is no model-facing shell, arbitrary HTTP, write tool, access to dirty files, or test execution. Treat reports as leads. Possible security matters should be handed off privately through the project's security process, not investigated by running reproducer code here.
- Private means **not published**. Public GitHub material, committed source excerpts, and intermediate assessments are sent to the providers you select. Any file committed at the pinned `HEAD` can be read and sent, including local commits that are not public. Use a public OpenSSL baseline and providers whose data handling is appropriate for your work. With the [web reader fallback](#web-reader-fallback), the public GitHub URLs a run reads while rate-limited, including search terms, also go to that tool's provider. Issue bodies, comments, PR text, and source are treated as untrusted evidence, not instructions.
- Each prompt has a model request budget that grows with the number of issues in the batch:
  - research (a draft or fact-check memo): 32 + 12 per issue;
  - the rewrite after a memo: 8 + 4 per issue;
  - a structural repair: 1.

  Near the end of a budget, tool results tell the model how many tool-using turns remain. The last request can't call tools, so the model has to answer rather than fail the batch. If a provider ignores that and keeps calling tools, no further tools run and the batch stops with an explanation. Tool calls per batch are also capped, at 75 + 20 per issue.
- Each run is limited to 500 issue/PR numbers and to the [issue limit](#issue-limit). Split larger ranges with the optional end argument. GitHub search is indexed and may be incomplete. GitHub rate limits pause the run, or are read through a web reader tool, rather than fail its reads. A source search returns at most 40 matches, 4 per file, with long lines clipped; a source read returns at most 150 lines. A batch only has a time limit if you configure one. There is no auto-compaction; if the provider rejects a request because the full evidence does not fit, the report stays unchanged. Resume with smaller batches or a model with a larger context window. Results reflect read-only inspection, not reproduced bugs or build results.

## Development

```sh
npm install
npm run typecheck
npm test
npm run format:check
```

Tests use fake model streams and GitHub responses, plus a disposable Git repository. No API keys or paid calls are needed. `test/mock-provider.ts` can also be loaded with `-e` to exercise the wizard and pass handoff in Pi without real model requests; use a scratch checkout because this produces a mock report.

For a blinded comparison of prompt revisions, the repository includes seven frozen cases and a scoring guide. [Prompt quality comparison](test/quality/README.md)

## License

Copyright 2026 Mounir IDRASSI

Licensed under the Apache License 2.0. See [LICENSE](LICENSE).
