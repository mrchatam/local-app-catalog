#!/usr/bin/env node
/**
 * Prepare the single rolling nightly branch before a nightly tool runs.
 *
 * The nightly workflows used to open a new date-named branch every night.
 * When nobody merged those PRs, they piled up for months and every night
 * re-discovered the same candidates against stale main. Now each nightly
 * kind owns one rolling branch (nightly/data-update, nightly/recheck) and
 * one PR. That only works if tonight's tool starts from the unmerged
 * branch's tree - otherwise entries/demotions from a night whose auto-merge
 * failed would silently drop out of the PR - with the latest base merged in,
 * so human changes to main are not reverted either.
 *
 * No branch yet is the normal first-night case: stay on the base checkout.
 * A merge conflict fails the job and leaves the rolling PR open for a human;
 * it must never be resolved by discarding either side.
 *
 * Exit codes
 *   0  rolling branch prepared, or no rolling branch exists yet
 *   1  git failed (including a merge conflict with the base)
 *   3  usage error
 */

import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { UsageError, need, usageGuard } from "../lib/args.mjs";

const USAGE = `usage: node tools/recheck/prepare-branch.mjs --branch <name> --base <ref> [--quiet]

Check out the rolling nightly --branch if it exists on origin, merging the
latest --base into it first, so tonight's nightly tool builds on any
unmerged work already in the rolling PR. Without a remote branch, leave the
base checkout untouched.

Exit codes: 0 prepared or nothing to prepare, 1 git failed, 3 usage error.`;

/** Branches this tool must never check out as a rolling branch. */
const PROTECTED = new Set(["main", "master", "HEAD"]);

function parseArgs(argv) {
  const opts = { branch: null, base: null, quiet: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case "--branch":
        opts.branch = need(arg, argv[++i]);
        break;
      case "--base":
        opts.base = need(arg, argv[++i]);
        break;
      case "--quiet":
        opts.quiet = true;
        break;
      case "-h":
      case "--help":
        console.log(USAGE);
        process.exit(0);
        break;
      default:
        throw new UsageError(`unknown argument: ${arg}`);
    }
  }
  if (!opts.branch) throw new UsageError("--branch is required");
  if (!opts.base) throw new UsageError("--base is required");
  if (PROTECTED.has(opts.branch) || opts.branch === opts.base) {
    throw new UsageError(
      `--branch ${opts.branch} is the base branch; the rolling branch must be dedicated`,
    );
  }
  return opts;
}

function git(args) {
  const result = spawnSync("git", args, { encoding: "utf8" });
  if (result.error) throw new Error(`git could not be started: ${result.error.message}`);
  if (result.status !== 0) {
    throw new Error(
      `git ${args.join(" ")} failed (${result.status}): ${(result.stderr || result.stdout).trim()}`,
    );
  }
  return (result.stdout ?? "").trim();
}

function main() {
  const opts = usageGuard(USAGE, 3, () => parseArgs(process.argv.slice(2)));
  const branchRef = `refs/heads/${opts.branch}`;
  const baseRemoteRef = `refs/remotes/origin/${opts.base}`;
  const branchRemoteRef = `refs/remotes/origin/${opts.branch}`;

  git(["fetch", "--quiet", "origin", `refs/heads/${opts.base}:${baseRemoteRef}`]);
  const remoteSha = git(["ls-remote", "origin", branchRef]).split(/\s+/)[0] ?? "";
  if (!remoteSha) {
    if (!opts.quiet) console.log(`no rolling branch ${opts.branch} yet; starting from ${opts.base}`);
    return;
  }

  git(["fetch", "--quiet", "origin", `${branchRef}:${branchRemoteRef}`]);
  git(["config", "user.name", "local-app-catalog bot"]);
  git(["config", "user.email", "bot@users.noreply.github.com"]);
  git(["checkout", "-B", opts.branch, branchRemoteRef]);
  // Fast-forward when the branch is simply behind main, a merge commit when
  // both moved, and a loud failure on conflict: either way tonight's tool
  // sees unmerged rolling work plus everything humans merged since.
  git(["merge", "--no-edit", baseRemoteRef]);
  if (!opts.quiet) {
    console.log(`prepared rolling branch ${opts.branch} (was ${remoteSha.slice(0, 12)})`);
  }
}

const isEntryPoint = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isEntryPoint) {
  try {
    main();
  } catch (err) {
    console.error(`prepare-branch failed: ${err.message}`);
    process.exit(1);
  }
}
