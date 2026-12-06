// Copyright 2026 Mounir IDRASSI
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import {
  inspectCheckout,
  requirePinnedCommit,
  sourceCommit,
  sourceList,
  sourceLog,
  sourceRead,
  sourceSearch,
} from "../src/source.ts";
import { integrationLookup } from "../src/integration.ts";
import { command, OutputLimitError, type Command } from "../src/transport.ts";

const signal = new AbortController().signal;

test("source search gives the same results on Git before 2.38, which has no grep -m", async t => {
  const root = await mkdtemp(join(tmpdir(), "triage-git-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
  git("init", "-q");
  git("remote", "add", "origin", "https://github.com/openssl/openssl.git");
  // Twelve files with six matches each: four per file are kept, and the first 40 shown.
  for (let i = 0; i < 12; i++)
    await writeFile(
      join(root, `f${String(i).padStart(2, "0")}.txt`),
      Array.from({ length: 6 }, (_, n) => `match ${n}\n`).join(""),
    );
  git("add", "-A");
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-qm",
    "Initial",
  );
  const checkout = await inspectCheckout(root, signal);
  const greps: string[][] = [];
  // The installed Git, then the same Git reported as 2.34.1 so grep runs without -m.
  const recording =
    (version?: string): Command =>
    async (bin, args, options) => {
      if (version && args[0] === "--version") return { stdout: `git version ${version}\n`, stderr: "", code: 0 };
      if (args.includes("grep")) greps.push(args);
      return command(bin, args, options);
    };
  const current = await sourceSearch(checkout, "match", undefined, signal, recording());
  const old = await sourceSearch(checkout, "match", undefined, signal, recording("2.34.1"));
  const [major, minor] = /(\d+)\.(\d+)/
    .exec(execFileSync("git", ["--version"]).toString())!
    .slice(1)
    .map(Number);
  assert.deepEqual(
    greps.map(args => args.includes("-m")),
    [major > 2 || (major === 2 && minor >= 38), false],
  );
  assert.equal(old, current);
  const lines = old.split("\n");
  assert.equal(lines.length, 41);
  assert.deepEqual(lines.slice(0, 5), [
    "f00.txt:1:match 0",
    "f00.txt:2:match 1",
    "f00.txt:3:match 2",
    "f00.txt:4:match 3",
    "f01.txt:1:match 0",
  ]);
  assert.equal(lines[40], "[More matches omitted; narrow by path or symbol]");
  // Without -m a very broad search can pass the output limit; the model is told to narrow it.
  const overflowing: Command = async (_bin, args) => {
    if (args[0] === "--version") return { stdout: "git version 2.25.1\n", stderr: "", code: 0 };
    throw new OutputLimitError("git output exceeded its limit");
  };
  await assert.rejects(
    sourceSearch(checkout, "0", undefined, signal, overflowing),
    /^Error: Too many matching lines; search for a more specific string or narrow by path$/,
  );
  // Version strings as Git distributions print them.
  for (const [version, hasMaxCount] of [
    ["2.38.0", true],
    ["2.39.3 (Apple Git-145)", true],
    ["2.47.1.windows.2", true],
    ["3.0.0", true],
    ["2.34.1", false],
    ["2.9.5", false],
    ["unexpected", false],
  ] as const) {
    let args: string[] = [];
    const probe: Command = async (_bin, given) => {
      if (given[0] === "--version") return { stdout: `git version ${version}\n`, stderr: "", code: 0 };
      args = given;
      return { stdout: "", stderr: "", code: 1 };
    };
    assert.equal(await sourceSearch(checkout, "match", undefined, signal, probe), "No matches at pinned HEAD");
    assert.equal(args.includes("-m"), hasMaxCount, version);
  }
});

test("accepts a fork checkout and names it as integration evidence only while it stands in for openssl/openssl", async t => {
  const root = await mkdtemp(join(tmpdir(), "triage-git-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
  git("init", "-q");
  git("remote", "add", "origin", "git@github.com:amcrypto-jp/openssl.git");
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-qm",
    "Initial",
    "--allow-empty",
  );
  assert.equal((await inspectCheckout(root, signal)).integrationFrom, "amcrypto-jp/openssl");
  // openssl/openssl itself is preferred whenever the checkout has it, so the fork stops being the source.
  git("remote", "add", "upstream", "https://github.com/openssl/openssl.git");
  assert.equal((await inspectCheckout(root, signal)).integrationFrom, undefined);
});

test("rejects a checkout with no GitHub repository of this project", async t => {
  const root = await mkdtemp(join(tmpdir(), "triage-git-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
  git("init", "-q");
  git("remote", "add", "origin", "https://github.com/someone/openssl-mirror.git");
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-qm",
    "Initial",
    "--allow-empty",
  );
  await assert.rejects(
    inspectCheckout(root, signal),
    /must have a remote pointing to github\.com\/openssl\/openssl or a fork of it/,
  );
  git("remote", "set-url", "origin", "https://gitlab.com/openssl/openssl.git");
  await assert.rejects(inspectCheckout(root, signal), /must have a remote pointing/);
});

test("reads pinned committed blobs, not dirty files, and rejects paths that are not plain repository paths", async t => {
  const root = await mkdtemp(join(tmpdir(), "triage-git-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
  git("init", "-q");
  git("remote", "add", "upstream", "git@github.com:openssl/openssl.git");
  await mkdir(join(root, "ssl"));
  await writeFile(join(root, "ssl", "example.c"), "line1\ncommitted text\nline3\n");
  git("add", "ssl/example.c");
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-qm",
    "Initial",
  );
  const checkout = await inspectCheckout(join(root, "ssl"), signal);
  await writeFile(join(root, "ssl", "example.c"), "dirty local text\n");
  assert.match(await sourceRead(checkout, "ssl/example.c", 2, 1, signal), /\n2: committed text$/);
  assert.equal(await sourceSearch(checkout, "committed text", "ssl", signal), "ssl/example.c:2:committed text");
  assert.equal(await sourceSearch(checkout, "dirty local text", undefined, signal), "No matches at pinned HEAD");
  git("add", "ssl/example.c");
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-qm",
    "Move HEAD",
  );
  assert.notEqual((await inspectCheckout(root, signal)).head, checkout.head);
  await requirePinnedCommit(checkout, signal);
  assert.match(await sourceRead(checkout, "ssl/example.c", 2, 1, signal), /\n2: committed text$/);
  await assert.rejects(
    requirePinnedCommit({ ...checkout, head: "0".repeat(40) }, signal),
    /unavailable.*Checkpoint retained/,
  );
  for (const path of [
    "ssl/../VERSION.dat",
    "/etc/passwd",
    ":(glob)**",
    "./ssl/example.c",
    "ssl//example.c",
    "ssl/*.c",
    "ssl/",
    "ssl/example.c\n",
  ]) {
    await assert.rejects(sourceRead(checkout, path, 1, 100, signal), /committed path from the repository root/);
    await assert.rejects(sourceSearch(checkout, "committed", path, signal), /committed path from the repository root/);
  }
});

test("source tools reach every committed file, but nothing the pinned commit does not contain", async t => {
  const root = await mkdtemp(join(tmpdir(), "triage-git-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
  git("init", "-q");
  git("remote", "add", "origin", "https://github.com/openssl/openssl.git");
  const files: Record<string, string> = {
    ".github/workflows/ci.yml": "name: CI\nrun: make ossl_marker\n",
    ".gitignore": "ignored.txt\n",
    "NOTES-TEST.md": "Build notes mention ossl_marker.\n",
    "demos/sub.dir-1.0/demo.c": "/* ossl_marker demo */\n",
    "fuzz/target.c": "int ossl_marker(void);\n",
    // A test vector past Git's usual 2 MB output limit, opening with a long line.
    "test/vectors.txt": "x".repeat(1_000) + " ossl_marker\n" + "filler line\n".repeat(250_000) + "last vector line\n",
  };
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text);
  }
  git("add", "-A");
  // A submodule is only a commit ID in the tree; its files are not in this repository.
  git("update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},vendored`);
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-qm",
    "Initial",
  );
  // Untracked and ignored files are in the working tree but not in the commit.
  await writeFile(join(root, "private-notes.md"), "ossl_marker in private notes\n");
  await writeFile(join(root, "ignored.txt"), "ossl_marker in an ignored file\n");
  const checkout = await inspectCheckout(root, signal);

  const found = await sourceSearch(checkout, "ossl_marker", undefined, signal);
  assert.deepEqual(
    found.split("\n").map(line => line.split(":")[0]),
    [".github/workflows/ci.yml", "NOTES-TEST.md", "demos/sub.dir-1.0/demo.c", "fuzz/target.c", "test/vectors.txt"],
  );
  assert.match(found, /^test\/vectors\.txt:1:x{281} \[line clipped\]$/m);
  assert.equal(
    await sourceSearch(checkout, "ossl_marker", ".github", signal),
    ".github/workflows/ci.yml:2:run: make ossl_marker",
  );
  assert.match(await sourceRead(checkout, ".github/workflows/ci.yml", 2, 1, signal), /\n2: run: make ossl_marker$/);
  assert.match(
    await sourceRead(checkout, "demos/sub.dir-1.0/demo.c", 1, 1, signal),
    /\n1: \/\* ossl_marker demo \*\/$/,
  );
  assert.match(await sourceRead(checkout, "test/vectors.txt", 250_002, 1, signal), /\n250002: last vector line$/);
  for (const path of ["private-notes.md", "ignored.txt", "vendored", "fuzz", ".git/config", "README.md"]) {
    await assert.rejects(sourceRead(checkout, path, 1, 10, signal), /not a readable text blob at pinned HEAD/);
  }
  assert.equal(await sourceSearch(checkout, "private notes", undefined, signal), "No matches at pinned HEAD");
  assert.equal(await sourceSearch(checkout, "an ignored file", undefined, signal), "No matches at pinned HEAD");
});

test("a search that matches widely returns its first matches instead of failing", async t => {
  const root = await mkdtemp(join(tmpdir(), "triage-git-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
  git("init", "-q");
  git("remote", "add", "origin", "https://github.com/openssl/openssl.git");
  // More than 2 MB of matching lines in all: 60 files, each matching on four lines of 10 kB.
  await mkdir(join(root, "test"));
  for (let i = 0; i < 60; i++)
    await writeFile(join(root, "test", `v${String(i).padStart(2, "0")}.txt`), `${"0".repeat(10_000)}\n`.repeat(4));
  git("add", "-A");
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-qm",
    "Initial",
  );
  const lines = (await sourceSearch(await inspectCheckout(root, signal), "0", undefined, signal)).split("\n");
  assert.equal(lines.length, 41);
  assert.equal(lines[0], `test/v00.txt:1:${"0".repeat(285)} [line clipped]`);
  assert.equal(lines[40], "[More matches omitted; narrow by path or symbol]");
});

// Helper to create a disposable OpenSSL-like repo with multiple branches, tags, and a private local commit.
async function multiRefRepo(t: { after: (fn: () => Promise<void>) => void }) {
  const root = await mkdtemp(join(tmpdir(), "triage-git-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (args: string[], env: Record<string, string> = {}) =>
    execFileSync("git", args, {
      cwd: root,
      stdio: "pipe",
      encoding: "utf8",
      env: { ...process.env, ...env },
    }).trim();
  git(["init", "-q"]);
  git(["remote", "add", "origin", "https://github.com/openssl/openssl.git"]);
  git(["remote", "add", "fork", "https://github.com/someone/openssl.git"]);
  const commitFiles = async (
    files: Record<string, string>,
    message: string,
    date: string,
    { submodule = false } = {},
  ) => {
    for (const [path, text] of Object.entries(files)) {
      await mkdir(dirname(join(root, path)), { recursive: true });
      await writeFile(join(root, path), text);
    }
    git(["add", ...Object.keys(files)]);
    if (submodule) git(["update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},vendored`]);
    git(
      [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "-qm",
        message,
      ],
      { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
    );
    return git(["rev-parse", "HEAD"]);
  };

  // Base commit (tagged openssl-3.0.13)
  const v3013 = await commitFiles(
    {
      "ssl/statem.c": "int state_check(void) {\n    return OLD_BEHAVIOR;\n}\n",
      "doc/man3/SSL_CTX_new.pod": "SSL_CTX_new documentation\n",
      "doc/man3/X509_verify.pod": "X509_verify documentation\n",
    },
    "Initial 3.0.13 baseline",
    "2025-01-10T00:00:00Z",
    { submodule: true },
  );
  // Annotated release tag, as OpenSSL cuts releases.
  git([
    "-c",
    "user.name=Release",
    "-c",
    "user.email=release@example.invalid",
    "-c",
    "tag.gpgsign=false",
    "tag",
    "-a",
    "-m",
    "OpenSSL 3.0.13",
    "openssl-3.0.13",
    v3013,
  ]);

  // 3.0.14 fix commit on openssl-3.0 branch
  const v3014 = await commitFiles(
    {
      "ssl/statem.c": "int state_check(void) {\n    return FIXED_3014;\n}\n",
      "crypto/x509.c": "int x509_helper(void) { return 1; }\n",
    },
    "Fix handshake regression\n\nReviewed-by: Someone\nMerged-from: https://github.com/openssl/openssl/pull/24100",
    "2025-02-15T00:00:00Z",
  );
  git(["tag", "openssl-3.0.14", v3014]);
  git(["update-ref", "refs/remotes/origin/openssl-3.0", v3014]);

  // Newer master commit (public refs/remotes/origin/master)
  const publicMaster = await commitFiles(
    {
      "ssl/statem.c": "int state_check(void) {\n    return MASTER_BEHAVIOR;\n}\n",
    },
    "Refactor state check on master\n\nMerged-from: https://github.com/openssl/openssl/pull/25000",
    "2025-04-01T00:00:00Z",
  );
  git(["update-ref", "refs/remotes/origin/master", publicMaster]);

  // A fork-only branch must not be used when canonical openssl/openssl remote exists.
  git(["update-ref", "refs/remotes/fork/openssl-3.5", publicMaster]);

  // An unrelated private local branch not reachable from HEAD or public refs.
  git(["checkout", "-qb", "embargoed", v3013]);
  const secretCommit = await commitFiles(
    { "ssl/statem.c": "/* EMBARGOED_SECRET_PATCH */\n" },
    "Embargoed CVE fix",
    "2025-05-01T00:00:00Z",
  );

  // Move HEAD back to a local branch `master` that sits one commit ahead of origin/master.
  git(["checkout", "-qB", "master", publicMaster]);
  const localAhead = await commitFiles(
    { "ssl/statem.c": "int state_check(void) {\n    return LOCAL_HEAD_ONLY;\n}\n" },
    "Local unpushed HEAD work",
    "2025-06-01T00:00:00Z",
  );
  const pinned = await inspectCheckout(root, signal);
  const advertisement = [
    `${publicMaster}\trefs/heads/master`,
    `${v3014}\trefs/heads/openssl-3.0`,
    `${git(["rev-parse", "openssl-3.0.13"])}\trefs/tags/openssl-3.0.13`,
    `${v3014}\trefs/tags/openssl-3.0.14`,
  ].join("\n");
  const github: Command = (bin, args, options) =>
    args[0] === "ls-remote"
      ? Promise.resolve({ stdout: advertisement, stderr: "", code: 0 })
      : command(bin, args, options);
  const lookup = integrationLookup(pinned, github, { upstream: true });
  const checkout = { ...pinned, sourceRefs: lookup.sourceRefs };
  return { root, checkout, lookup, git, v3013, v3014, publicMaster, secretCommit, localAhead };
}

test("source_read and source_search support public OpenSSL refs and ignoreCase while isolating private refs", async t => {
  const { checkout, v3013, v3014, publicMaster, secretCommit } = await multiRefRepo(t);

  // Default reads pinned HEAD; ref="master" reads refs/remotes/origin/master, never local refs/heads/master.
  assert.match(await sourceRead(checkout, "ssl/statem.c", 1, 10, signal), /LOCAL_HEAD_ONLY/);
  const masterRead = await sourceRead(checkout, "ssl/statem.c", 1, 10, signal, command, { ref: "master" });
  assert.match(masterRead, new RegExp(`^ssl/statem\\.c at master \\(${publicMaster}\\)`));
  assert.match(masterRead, /MASTER_BEHAVIOR/);
  assert.doesNotMatch(masterRead, /LOCAL_HEAD_ONLY/);

  // Annotated release tag and release branch work directly.
  const tagRead = await sourceRead(checkout, "ssl/statem.c", 1, 10, signal, command, { ref: "openssl-3.0.13" });
  assert.match(tagRead, new RegExp(`^ssl/statem\\.c at openssl-3\\.0\\.13 \\(${v3013}\\)`));
  assert.match(tagRead, /OLD_BEHAVIOR/);
  const branchRead = await sourceRead(checkout, "ssl/statem.c", 1, 10, signal, command, { ref: "openssl-3.0" });
  assert.match(branchRead, /FIXED_3014/);
  // Public commit SHA also works as a ref.
  assert.match(
    await sourceRead(checkout, "ssl/statem.c", 1, 10, signal, command, { ref: v3014.slice(0, 10) }),
    /FIXED_3014/,
  );
  // Past EOF gives an explicit note.
  assert.match(await sourceRead(checkout, "ssl/statem.c", 50, 10, signal), /requested line 50 is past end of file/);

  // sourceSearch supports ref and case-insensitive fixed-string search.
  assert.equal(
    await sourceSearch(checkout, "old_behavior", undefined, signal, command, { ref: "openssl-3.0.13" }),
    "No matches at openssl-3.0.13",
  );
  const ci = await sourceSearch(checkout, "old_behavior", "ssl", signal, command, {
    ref: "openssl-3.0.13",
    ignoreCase: true,
  });
  assert.equal(ci, `[Ref: openssl-3.0.13 (${v3013})]\n\`${v3013}:ssl/statem.c:2\`:    return OLD_BEHAVIOR;`);

  // Fork branch is ignored when canonical openssl/openssl remote exists; unfetched branch lists fetched ones.
  await assert.rejects(
    sourceRead(checkout, "ssl/statem.c", 1, 5, signal, command, { ref: "openssl-3.5" }),
    /Branch "openssl-3\.5" is not a verified fetched ref \(available branches: master, openssl-3\.0\)/,
  );
  // Private local branch, its unreachable commit SHA, and rev-syntax expressions are strictly rejected.
  await assert.rejects(
    sourceRead(checkout, "ssl/statem.c", 1, 5, signal, command, { ref: secretCommit }),
    /unavailable on pinned HEAD or verified OpenSSL refs/,
  );
  for (const bad of ["embargoed", "refs/heads/embargoed", "HEAD~1", "master..HEAD", "--all", "master@{0}"]) {
    await assert.rejects(sourceRead(checkout, "ssl/statem.c", 1, 5, signal, command, { ref: bad }), /Invalid ref/);
  }
  await assert.rejects(
    sourceRead(checkout, "ssl/statem.c", 1, 5, signal, command, { ref: "openssl-3.9.9" }),
    /Release tag "openssl-3\.9\.9" is not a verified fetched ref/,
  );
});

test("source_list lists committed directories, filters names, and rejects non-directories", async t => {
  const { checkout } = await multiRefRepo(t);
  const rootList = await sourceList(checkout, {}, signal);
  assert.deepEqual(rootList.split("\n").slice(1), ["crypto/", "doc/", "ssl/", "vendored [submodule]"]);
  // At 3.0.13, crypto/ did not exist yet.
  const oldRoot = await sourceList(checkout, { ref: "openssl-3.0.13" }, signal);
  assert.deepEqual(oldRoot.split("\n").slice(1), ["doc/", "ssl/", "vendored [submodule]"]);
  // Subdirectory listing with case-insensitive substring filter.
  const docs = await sourceList(checkout, { path: "doc/man3", filter: "x509" }, signal);
  assert.match(docs, /^doc\/man3\/ at [a-f0-9]{40} \(1 entry matching "x509"\)\nX509_verify\.pod$/);
  assert.match(await sourceList(checkout, { path: "doc/man3", filter: "nope" }, signal), /No entries matching "nope"/);
  // A file path is not a directory.
  await assert.rejects(sourceList(checkout, { path: "ssl/statem.c" }, signal), /not a directory at pinned HEAD/);
});

test("source_commit inspects reachable commits with stat, path filtering, clipping, and isolation", async t => {
  const { checkout, v3014, secretCommit } = await multiRefRepo(t);
  const full = await sourceCommit(checkout, v3014.slice(0, 12).toUpperCase(), {}, signal);
  assert.match(full, new RegExp(`^commit ${v3014}`));
  assert.match(full, /Fix handshake regression/);
  assert.match(full, /Merged-from: https:\/\/github\.com\/openssl\/openssl\/pull\/24100/);
  assert.match(full, /ssl\/statem\.c\s+\|/);
  assert.match(full, /crypto\/x509\.c\s+\|/);
  assert.match(full, /-    return OLD_BEHAVIOR;\n\+    return FIXED_3014;/);

  // statOnly omits the patch.
  const statOnly = await sourceCommit(checkout, v3014, { statOnly: true }, signal);
  assert.match(statOnly, /ssl\/statem\.c\s+\|/);
  assert.doesNotMatch(statOnly, /diff --git/);

  // Path narrowing shows only that file, and reports when a commit didn't touch the path.
  const narrowed = await sourceCommit(checkout, v3014, { path: "ssl/statem.c" }, signal);
  assert.match(narrowed, /ssl\/statem\.c/);
  assert.doesNotMatch(narrowed, /crypto\/x509\.c/);
  const untouched = await sourceCommit(checkout, v3014, { path: "doc/man3" }, signal);
  assert.ok(untouched.startsWith(`commit ${v3014}\nAuthorDate:`));
  assert.match(untouched, /Fix handshake regression/);
  assert.match(untouched, /\(This commit does not modify doc\/man3\)/);
  assert.doesNotMatch(untouched, /diff --git/);

  // Oversized patch failure still preserves commit metadata and diffstat.
  const bigPatch: Command = async (bin, args, options) => {
    if (args.includes("--patch")) throw new OutputLimitError("git output exceeded its limit");
    return command(bin, args, options);
  };
  const fallback = await sourceCommit(checkout, v3014, {}, signal, bigPatch);
  assert.match(fallback, /Fix handshake regression/);
  assert.match(fallback, /ssl\/statem\.c\s+\|/);
  assert.match(fallback, /\[Patch too large to display; pass path to inspect a specific file\]/);

  // Long diff lines and oversized diffs clip cleanly while keeping metadata and diffstat.
  const hugeDiff: Command = async (bin, args, options) => {
    if (args.includes("--patch")) {
      return {
        stdout: `+${"a".repeat(500)}\n` + Array.from({ length: 400 }, (_, i) => `+line ${i} padding text`).join("\n"),
        stderr: "",
        code: 0,
      };
    }
    return command(bin, args, options);
  };
  const clipped = await sourceCommit(checkout, v3014, {}, signal, hugeDiff);
  assert.match(clipped, /\[line clipped\]/);
  assert.match(clipped, /\[Diff clipped; pass path to inspect a specific file\]/);

  // Rejects non-hex SHAs and unreachable private commits.
  await assert.rejects(sourceCommit(checkout, "master", {}, signal), /Enter a commit SHA/);
  await assert.rejects(
    sourceCommit(checkout, secretCommit, {}, signal),
    /unavailable on pinned HEAD or verified OpenSSL refs/,
  );
});

test("source_log inspects history across release ranges, paths, grep, and symbols with PR trailers", async t => {
  const { checkout, v3014, publicMaster } = await multiRefRepo(t);
  // Release range since..ref for regression triage.
  const range = await sourceLog(checkout, { since: "openssl-3.0.13", ref: "openssl-3.0.14" }, signal);
  assert.equal(
    range,
    `Commits at openssl-3.0.14 since openssl-3.0.13 (1 shown)\n${v3014} 2025-02-15 Fix handshake regression [PR #24100]`,
  );
  // Public branch log does not include local unpushed HEAD commits.
  const masterLog = await sourceLog(checkout, { ref: "master" }, signal);
  assert.match(masterLog, new RegExp(`${publicMaster} 2025-04-01 Refactor state check on master \\[PR #25000\\]`));
  assert.doesNotMatch(masterLog, /Local unpushed HEAD work/);

  // grep (case-insensitive fixed-string) and symbol (-S) with path.
  const grepped = await sourceLog(checkout, { ref: "master", grep: "HANDSHAKE" }, signal);
  assert.match(grepped, new RegExp(`^Commits at master \\(1 shown\\)\n${v3014}`));
  const bySymbol = await sourceLog(checkout, { ref: "master", path: "ssl/statem.c", symbol: "FIXED_3014" }, signal);
  assert.match(bySymbol, new RegExp(v3014));
  assert.match(bySymbol, new RegExp(publicMaster));

  // Empty range returns a clear message.
  assert.equal(
    await sourceLog(checkout, { since: "openssl-3.0.14", ref: "openssl-3.0.14" }, signal),
    "No matching commits at openssl-3.0.14 since openssl-3.0.14",
  );
  // Guardrails: symbol requires path or since; limit must be in range.
  await assert.rejects(sourceLog(checkout, { symbol: "FIXED_3014" }, signal), /Provide path or since/);
  await assert.rejects(sourceLog(checkout, { limit: 100 }, signal), /limit must be an integer/);
});

test("source and integration share one immutable upstream advertisement", async t => {
  const { checkout, lookup, git, v3013, v3014, publicMaster, secretCommit } = await multiRefRepo(t);
  // A local release-shaped tag, a non-release tag and a changed upstream tag object confer no access.
  git(["tag", "openssl-99.0.1", secretCommit]);
  git(["tag", "openssl-local", secretCommit]);
  git(["tag", "-f", "openssl-3.0.14", secretCommit]);
  git(["update-ref", "refs/remotes/origin/master", secretCommit]);
  git(["update-ref", "refs/remotes/origin/feature/local", secretCommit]);
  const names = await lookup.sourceRefs!(signal);
  assert.equal(names.get("master"), publicMaster);
  assert.equal(names.get("openssl-3.0.13"), v3013);
  for (const ref of ["openssl-99.0.1", "openssl-local", "openssl-3.0.14", "feature/local"]) {
    assert.equal(names.has(ref), false);
    await assert.rejects(sourceRead(checkout, "ssl/statem.c", 1, 3, signal, command, { ref }));
  }
  await assert.rejects(sourceCommit(checkout, secretCommit, {}, signal), /unavailable/);
  assert.deepEqual((await lookup.commits([secretCommit], signal)).get(secretCommit), {
    in_checkout: true,
    in_scope: false,
  });
  git(["update-ref", "refs/remotes/origin/openssl-3.0", secretCommit]);
  git(["tag", "-f", "openssl-3.0.13", secretCommit]);
  assert.match(
    await sourceRead(checkout, "ssl/statem.c", 1, 3, signal, command, { ref: "openssl-3.0.13" }),
    /OLD_BEHAVIOR/,
  );
  assert.match(await sourceRead(checkout, "ssl/statem.c", 1, 3, signal, command, { ref: "openssl-3.0" }), /FIXED_3014/);
  assert.deepEqual((await lookup.prs([{ number: 24100 }], signal)).get(24100)?.branches, ["master", "openssl-3.0"]);
  assert.equal(names.get("openssl-3.0"), v3014);
});

test("a gitlink patch stays a short object reference with inline submodule diffs configured", async t => {
  const { checkout, git, v3013 } = await multiRefRepo(t);
  git(["config", "diff.submodule", "diff"]);
  git(["config", "submodule.recurse", "true"]);
  const patch = await sourceCommit(checkout, v3013, { path: "vendored" }, signal);
  assert.match(patch, /Subproject commit 1111111/);
  assert.doesNotMatch(patch, /Submodule vendored|diff --git a\/vendored\//);
});
