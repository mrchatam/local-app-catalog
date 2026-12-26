#!/usr/bin/env node
/**
 * Publish the nightly bot writes: commit what the nightly tool just wrote into
 * data/, push it to the rolling branch, open or update its PR, and (with
 * --auto-merge) merge that PR once the in-job tests/validation have passed.
 * The PR is the audit record; a failed merge leaves it open and the next
 * night updates the same PR instead of opening another one.
 *
 * Two kinds share this script:
 *   recheck (default)  demotions from tools/recheck - report carries `demotions`
 *   update             additions from tools/nightly - report carries `insertions`
 *
 * This used to be inline `run:` shell in `.github/workflows/recheck.yml`, and
 * the part that broke was the push. `git push --force-with-lease` with no
 * expected value consults the local *remote-tracking* ref, and a fresh checkout
 * of the default branch has none for `nightly/<date>` - so re-running on a day
 * that already had a branch was rejected with "stale info" instead of updating
 * the PR. Logic that has already regressed once belongs somewhere with a test,
 * so it lives here and `tests/recheck-pr.test.mjs` drives it against a real
 * bare remote.
 *
 * Exit codes
 *   0  PR opened or updated - or there was nothing to publish
 *   1  git or gh failed
 *   3  usage error
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { UsageError, need, usageGuard } from "../lib/args.mjs";

const USAGE = `usage: node tools/recheck/open-pr.mjs --branch <name> --base <ref> --report <file>
       [--kind recheck|update] [--auto-merge] [--publish-workflow <file>] [--quiet]

Commit the entries the nightly tool just wrote into data/, push them to
--branch, and open or update the PR against --base. The PR title quotes the
count from --report - the same file the nightly tool ran from - so the title
can never disagree with the diff. With --auto-merge the PR is squash-merged
(and its branch deleted) after publishing; a merge failure only warns, so
the rolling PR stays open for the next night. --publish-workflow dispatches
that workflow after a successful merge, because a merge made with
GITHUB_TOKEN does not trigger push workflows such as publish-daily.

Exit codes
  0  PR opened or updated, or there was nothing to publish
  1  git or gh failed
  3  usage error`;

const MESSAGES = {
  recheck: {
    commit: `Nightly recheck: demote entries no longer available

Entries whose country-scoped store returned a definite not-available answer
move from verified to legacy. legacy rows are kept for history and excluded
from consumer defaults.

Generated with Codebuff
Co-Authored-By: Codebuff <noreply@codebuff.com>`,
    body: `Daily automated re-verification of \`verified\` entries.

Each demotion below is backed by a definite "not available" answer from the
country-scoped store that originally vouched for the entry. Rows move
\`verified\` -> \`legacy\`; they are not deleted.`,
    title: (n) => `Nightly recheck: demote ${n} entries`,
    countKey: "demotions",
  },
  update: {
    commit: `Nightly update: add entries confirmed by store availability

Candidates nominated by fetch/discover.py, each backed by a definite
"available" answer from the country-scoped store that vouches for its
country (verified) or by Google Play (community). Inserted through
tools/curate so schema, ordering and duplicate rules match CI.

Generated with Codebuff
Co-Authored-By: Codebuff <noreply@codebuff.com>`,
    body: `Daily automated discovery: store nominations that a store answered for.

Each insertion is backed by a definite "available" answer recorded in the
update report. Nominations with no definite answer were not inserted; they
are retried on the next nightly run.`,
    title: (n) => `Nightly update: add ${n} entries`,
    countKey: "insertions",
  },
};

/** Branches this tool must never commit onto, whatever the caller passes. */
const PROTECTED = new Set(["main", "master", "HEAD"]);

function parseArgs(argv) {
  const opts = {
    branch: null,
    base: null,
    report: null,
    kind: "recheck",
    autoMerge: false,
    publishWorkflow: null,
    quiet: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case "--branch":
        opts.branch = need(arg, argv[++i]);
        break;
      case "--base":
        opts.base = need(arg, argv[++i]);
        break;
      case "--report":
        opts.report = need(arg, argv[++i]);
        break;
      case "--kind":
        opts.kind = need(arg, argv[++i]);
        break;
      case "--auto-merge":
        opts.autoMerge = true;
        break;
      case "--publish-workflow":
        opts.publishWorkflow = need(arg, argv[++i]);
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
  if (!opts.report) throw new UsageError("--report is required");
  if (!(opts.kind in MESSAGES)) {
    throw new UsageError(`--kind must be one of ${Object.keys(MESSAGES).join(", ")}, got "${opts.kind}"`);
  }
  if (opts.publishWorkflow && !opts.autoMerge) {
    throw new UsageError("--publish-workflow only makes sense with --auto-merge");
  }
  // The push is forced, so a mistyped --branch that lands on the trunk would
  // rewrite the trunk. Refuse before touching the remote.
  if (PROTECTED.has(opts.branch) || opts.branch === opts.base) {
    throw new UsageError(
      `--branch ${opts.branch} is the base branch; this tool only publishes to a dedicated branch`,
    );
  }
  return opts;
}

function run(command, args, { cwd = process.cwd() } = {}) {
  const result = spawnSync(command, args, { cwd, encoding: "utf8" });
  if (result.error) throw new Error(`${command} could not be started: ${result.error.message}`);
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function git(args) {
  const result = run("git", args);
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed (${result.status}): ${(result.stderr || result.stdout).trim()}`);
  }
  return result.stdout.trim();
}

/**
 * The count in the PR title comes from the report the nightly tool ran from:
 * `demotions` for a recheck report, `insertions` for an update report. Failing
 * loudly here is the point: the old workflow fell back to the string "some",
 * which turned a broken report into a PR titled "demote some entries" that a
 * reviewer had no way to check against anything.
 */
export function readReportCount(file, countKey) {
  let doc;
  try {
    doc = JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    throw new Error(`--report ${file}: ${err.message}`);
  }
  if (!Array.isArray(doc?.[countKey])) {
    throw new Error(`--report ${file} has no ${countKey} array; it is not a nightly ${countKey === "demotions" ? "recheck" : "update"} report`);
  }
  return doc[countKey].length;
}

/**
 * Push to a branch that may already exist on the remote, without ever
 * overwriting a commit we did not see: the lease is pinned to the SHA the
 * remote reports right now, rather than to a remote-tracking ref this clone may
 * not have. Exported so the test can pin the outcome without a shell.
 */
export function pushArgs({ branch, remoteSha }) {
  const ref = `refs/heads/${branch}`;
  return remoteSha
    ? ["push", `--force-with-lease=${ref}:${remoteSha}`, "origin", ref]
    : ["push", "origin", ref];
}

/**
 * Entries in the rolling PR as a whole, counted from its diff against the
 * base: added `"package"` lines for insertions, added `"confidence":
 * "legacy"` lines for demotions. Tonight's report only counts tonight, so a
 * PR that survived a failed merge would otherwise keep a title that
 * understates it. Returns 0 when the base ref is unavailable locally; the
 * caller falls back to the report count.
 */
function cumulativeCount({ kind, base }) {
  const pattern =
    kind === "update" ? /^\+\s*"package":/ : /^\+\s*"confidence":\s*"legacy"/;
  for (const ref of [`refs/remotes/origin/${base}`, base]) {
    const result = run("git", ["diff", "--unified=0", `${ref}...HEAD`, "--", "data"]);
    if (result.status === 0) {
      return result.stdout.split("\n").filter((line) => pattern.test(line)).length;
    }
  }
  return 0;
}

function prBody(message, { autoMerge }) {
  const closing = autoMerge
    ? [
        "This PR is the audit record for tonight's run. The nightly job already",
        "ran the unit tests and catalog validation on this exact tree, so it is",
        "merged automatically; spot-check after the fact and revert anything",
        "surprising. If the merge fails, this PR stays open and the next night",
        "updates it instead of opening another one.",
      ]
    : [
        "Please review the diff. A maintainer should spot-check anything surprising",
        "before merging.",
      ];
  return `${message.body}\n\n${closing.join("\n")}\n\nGenerated with Codebuff.\n`;
}

/**
 * Squash-merge the rolling PR and delete its branch. Failure is a warning,
 * never a job failure: the PR stays open, prepare-branch.mjs checks it out
 * again tomorrow night, and tonight's entries are preserved in it. A
 * successful merge optionally dispatches the publish workflow, because a
 * merge made with GITHUB_TOKEN does not trigger push workflows.
 */
function tryAutoMerge(opts) {
  if (!opts.autoMerge) return false;
  const view = run("gh", ["pr", "view", opts.branch, "--json", "state"]);
  let state = null;
  try {
    state = JSON.parse(view.stdout)?.state ?? null;
  } catch {
    state = null;
  }
  if (view.status !== 0 || state !== "OPEN") {
    if (!opts.quiet) console.log(`no open PR for ${opts.branch}; nothing to auto-merge`);
    return false;
  }
  // Detach so `gh pr merge --delete-branch` can delete the local rolling
  // branch too; it cannot delete the branch that is checked out.
  git(["checkout", "--quiet", "--detach", "HEAD"]);
  const merge = run("gh", ["pr", "merge", opts.branch, "--squash", "--delete-branch"]);
  if (merge.status !== 0) {
    const detail = `${merge.stdout}\n${merge.stderr}`.trim();
    console.log(
      `::warning::auto-merge of the ${opts.branch} PR failed (${merge.status}): ${detail}\n` +
        "The PR stays open and the next nightly run will update it.",
    );
    return false;
  }
  if (!opts.quiet) console.log(`auto-merged PR for ${opts.branch}`);
  if (opts.publishWorkflow) {
    const dispatch = run("gh", [
      "workflow",
      "run",
      opts.publishWorkflow,
      "--ref",
      opts.base,
    ]);
    if (dispatch.status !== 0) {
      const detail = `${dispatch.stdout}\n${dispatch.stderr}`.trim();
      console.log(
        `::warning::merged, but dispatching ${opts.publishWorkflow} failed (${dispatch.status}): ${detail}\n` +
          "The release branch will refresh on the next data push to the base branch.",
      );
    } else if (!opts.quiet) {
      console.log(`dispatched ${opts.publishWorkflow} on ${opts.base}`);
    }
  }
  return true;
}

/**
 * Push the rolling branch when prepare-branch.mjs merged the base into it
 * locally but tonight's tool then changed nothing. Without this, the merge
 * commit that makes the rolling PR mergeable again would die with the
 * runner and every following night would retry the same unmergeable head.
 */
function pushRollingHeadIfAhead(opts) {
  if (git(["rev-parse", "--abbrev-ref", "HEAD"]) !== opts.branch) return;
  const ref = `refs/heads/${opts.branch}`;
  const remoteSha = git(["ls-remote", "origin", ref]).split(/\s+/)[0] ?? "";
  if (!remoteSha || remoteSha === git(["rev-parse", "HEAD"])) return;
  git(pushArgs({ branch: opts.branch, remoteSha }));
  if (!opts.quiet) console.log(`pushed prepared ${opts.branch} (was ${remoteSha.slice(0, 12)})`);
}

async function main() {
  const opts = usageGuard(USAGE, 3, () => parseArgs(process.argv.slice(2)));

  // A tree with nothing modified means the replay demoted nothing - every
  // finding had already been applied by hand or by an earlier PR. Not a failure.
  const dirty = git(["status", "--porcelain", "--untracked-files=no"]);
  if (!dirty) {
    if (!opts.quiet) console.log("no changes after --apply; nothing to publish");
    // Nothing new tonight, but a rolling PR whose merge failed on an earlier
    // night may still be waiting; retry it instead of leaving it stranded.
    if (opts.autoMerge) pushRollingHeadIfAhead(opts);
    tryAutoMerge(opts);
    return;
  }

  const count = readReportCount(opts.report, MESSAGES[opts.kind].countKey);
  const message = MESSAGES[opts.kind];

  git(["config", "user.name", "local-app-catalog bot"]);
  git(["config", "user.email", "bot@users.noreply.github.com"]);

  // -B, not -b: re-running on the same day must reuse the branch instead of
  // failing on an existing local ref.
  const ref = `refs/heads/${opts.branch}`;
  const remoteSha = git(["ls-remote", "origin", ref]).split(/\s+/)[0] ?? "";
  git(["checkout", "-B", opts.branch]);
  if (remoteSha) {
    // Base the new commit on the branch's existing tip, not on the default
    // branch's HEAD. Without this the commit is a sibling of yesterday's one
    // and the forced push below *discards* it. A soft reset moves only the
    // branch ref - tonight's changes are still sitting unstaged in the
    // working tree - so there is nothing to conflict with, and the push
    // becomes a genuine fast-forward. This preserves history, not content:
    // the workflows run prepare-branch.mjs first so tonight's tree already
    // contains any unmerged rolling work.
    git(["fetch", "--quiet", "origin", ref]);
    git(["reset", "--soft", "FETCH_HEAD"]);
  }

  const scratch = mkdtempSync(path.join(tmpdir(), "lac-open-pr-"));
  try {
    const messageFile = path.join(scratch, "commit-msg.txt");
    const bodyFile = path.join(scratch, "pr-body.md");
    writeFileSync(messageFile, `${message.commit}\n`);
    writeFileSync(bodyFile, prBody(message, opts));

    // Only data/ is staged: recheck.json is scratch and must not ship.
    git(["add", "data"]);
    // A same-day re-run can reproduce the demotions that are already on the
    // branch; then there is a diff against the default branch but nothing new
    // to publish.
    if (!git(["diff", "--cached", "--name-only"])) {
      if (!opts.quiet) {
        console.log(`no changes beyond ${opts.branch}; nothing to publish`);
      }
      tryAutoMerge(opts);
      return;
    }
    git(["commit", "-F", messageFile]);
    // A rolling PR that survived a failed merge contains earlier nights too;
    // its title must count the whole diff, not just tonight's report.
    const titleCount = Math.max(count, cumulativeCount(opts));

    git(pushArgs({ branch: opts.branch, remoteSha }));
    if (!opts.quiet) {
      console.log(
        remoteSha
          ? `updated ${opts.branch} (was ${remoteSha.slice(0, 12)})`
          : `created ${opts.branch}`,
      );
    }

    const pr = run("gh", [
      "pr",
      "create",
      "--title",
      message.title(titleCount),
      "--body-file",
      bodyFile,
      "--base",
      opts.base,
      "--head",
      opts.branch,
    ]);
    if (pr.status !== 0) {
      const detail = `${pr.stdout}\n${pr.stderr}`.trim();
      // An already-open PR is the normal outcome of a second run on the same
      // day: the push above already updated its branch. Anything else (auth,
      // network, bad base) must fail the job instead of printing a reassurance.
      if (!/already exists/i.test(detail)) {
        throw new Error(`gh pr create failed (${pr.status}): ${detail}`);
      }
      if (!opts.quiet) console.log(`PR for ${opts.branch} is already open; the push updated it`);
      // Refresh title/body so a rolling PR describes its whole diff, not the
      // night that happened to open it. Best effort: the merge below is the
      // part that matters, and it reports its own failure.
      const edit = run("gh", [
        "pr",
        "edit",
        opts.branch,
        "--title",
        message.title(titleCount),
        "--body-file",
        bodyFile,
      ]);
      if (edit.status !== 0 && !opts.quiet) {
        console.log(
          `::warning::could not refresh the ${opts.branch} PR title/body: ${`${edit.stdout}\n${edit.stderr}`.trim()}`,
        );
      }
      tryAutoMerge(opts);
      return;
    }
    if (!opts.quiet) console.log(`opened PR: ${pr.stdout.trim()}`);
    tryAutoMerge(opts);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

const isEntryPoint = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isEntryPoint) {
  main().catch((err) => {
    console.error(`open-pr failed: ${err.message}`);
    process.exit(1);
  });
}
