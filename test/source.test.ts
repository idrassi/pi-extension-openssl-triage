// Copyright 2026 Mounir IDRASSI
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { inspectCheckout, requirePinnedCommit, sourceRead, sourceSearch } from "../src/source.ts";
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
