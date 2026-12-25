import type { GitCommandError } from "@t3tools/contracts/git";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";

/** Files and commits a result holds at most, because the workflow journals every result. */
const MAX_LISTED = 1_000;
const MAX_NAMED = 10;
const FILE_LISTING_MAX_BYTES = 1_000_000;
const FOLDER_LISTING_MAX_BYTES = 16 * 1024 * 1024;

export const FactoryUncommittedFile = Schema.Struct({
  path: Schema.String,
  change: Schema.Literals(["added", "modified", "deleted", "renamed", "conflicted"]),
  previousPath: Schema.NullOr(Schema.String),
});
export type FactoryUncommittedFile = typeof FactoryUncommittedFile.Type;

export const FactoryWorktreeState = Schema.Struct({
  head: Schema.String,
  /** Null when HEAD is detached. */
  branch: Schema.NullOr(Schema.String),
  /** Single files. A trailing slash is a nested repository, or a folder when there are too many. */
  untracked: Schema.Array(Schema.String),
  untrackedTotal: Schema.Number,
  /** Staged and unstaged changes to tracked files, conflicts included. */
  uncommitted: Schema.Array(FactoryUncommittedFile),
  uncommittedTotal: Schema.Number,
});
export type FactoryWorktreeState = typeof FactoryWorktreeState.Type;

export const FactoryCommitRange = Schema.Struct({
  /** Oldest first. */
  commits: Schema.Array(Schema.Struct({ id: Schema.String, subject: Schema.String })),
  /** Whether older commits of the range were left out. */
  truncated: Schema.Boolean,
});
export type FactoryCommitRange = typeof FactoryCommitRange.Type;

export class FactoryGitReadError extends Schema.TaggedError<FactoryGitReadError>()(
  "FactoryGitReadError",
  {
    cwd: Schema.String,
    target: Schema.Literals(["state", "history"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return this.target === "state"
      ? `Git could not read the state of ${this.cwd}. Check that the folder exists and is a Git worktree.`
      : `Git could not read the history of ${this.cwd}. Check that its commits still exist.`;
  }
}

export class FactoryGitNoCommitError extends Schema.TaggedError<FactoryGitNoCommitError>()(
  "FactoryGitNoCommitError",
  { cwd: Schema.String },
) {
  override get message(): string {
    return `The Git repository at ${this.cwd} has no commit yet.`;
  }
}

export type FactoryGitError = FactoryGitReadError | FactoryGitNoCommitError;

/** Reads what a factory's agents left in a worktree. Never changes it. */
export class FactoryGit extends Context.Service<
  FactoryGit,
  {
    readonly readState: (cwd: string) => Effect.Effect<FactoryWorktreeState, FactoryGitError>;
    /** Whether `descendant` still contains `ancestor`. A commit contains itself. */
    readonly isAncestor: (input: {
      readonly cwd: string;
      readonly ancestor: string;
      readonly descendant: string;
    }) => Effect.Effect<boolean, FactoryGitError>;
    /** The commits after `from`, up to and including `to`. */
    readonly readCommits: (input: {
      readonly cwd: string;
      readonly from: string;
      readonly to: string;
    }) => Effect.Effect<FactoryCommitRange, FactoryGitError>;
  }
>()("t3/factory/factoryGit") {}

/** What is wrong after an implementer's turn, in plain words. Empty when the round is clean. */
export function judgeRound(input: {
  readonly start: Pick<FactoryWorktreeState, "head">;
  readonly now: FactoryWorktreeState;
  /** `isAncestor` from the start's head to the current one. */
  readonly startIsAncestor: boolean;
  readonly untrackedAtApproval: ReadonlyArray<string>;
}): ReadonlyArray<string> {
  const problems = uncommittedProblems(input.now, input.untrackedAtApproval);
  if (input.now.head === input.start.head) {
    return [`There is no new commit. The worktree is still at ${input.start.head}.`, ...problems];
  }
  if (!input.startIsAncestor) {
    return [
      `The history was rewritten. Commit ${input.start.head}, where this round started, is not part of the current commit ${input.now.head}.`,
      ...problems,
    ];
  }
  return problems;
}

/** What is wrong after a review, in plain words. Empty when the reviewed commit is untouched. */
export function judgeReview(input: {
  readonly reviewedHead: string;
  readonly now: FactoryWorktreeState;
  readonly untrackedAtApproval: ReadonlyArray<string>;
}): ReadonlyArray<string> {
  const problems = uncommittedProblems(input.now, input.untrackedAtApproval);
  return input.now.head === input.reviewedHead
    ? problems
    : [
        `The worktree is at commit ${input.now.head}, but the reviewed commit is ${input.reviewedHead}.`,
        ...problems,
      ];
}

function uncommittedProblems(
  now: FactoryWorktreeState,
  untrackedAtApproval: ReadonlyArray<string>,
): ReadonlyArray<string> {
  const problems: Array<string> = [];
  if (now.uncommittedTotal > 0) {
    const names = now.uncommitted.map((file) =>
      file.previousPath === null
        ? `${JSON.stringify(file.path)} (${file.change})`
        : `${JSON.stringify(file.path)} (${file.change} from ${JSON.stringify(file.previousPath)})`,
    );
    problems.push(`Uncommitted changes: ${nameSome(names, now.uncommittedTotal)}.`);
  }
  const known = new Set(untrackedAtApproval);
  const knownFolders = untrackedAtApproval.filter((path) => path.endsWith("/"));
  const added = now.untracked.filter(
    (path) => !known.has(path) && !knownFolders.some((folder) => path.startsWith(folder)),
  );
  const unlisted = now.untrackedTotal - now.untracked.length;
  if (added.length > 0) {
    const names = added.map((path) => JSON.stringify(path));
    problems.push(`New untracked files: ${nameSome(names, added.length + unlisted)}.`);
  } else if (unlisted > 0) {
    problems.push(
      `There are ${now.untrackedTotal} untracked files, too many to tell which are new.`,
    );
  }
  return problems;
}

function nameSome(names: ReadonlyArray<string>, total: number): string {
  const named = names.slice(0, MAX_NAMED);
  const more = total - named.length;
  return named.join(", ") + (more > 0 ? ` and ${more} more` : "");
}

const make = Effect.gen(function* () {
  const git = yield* GitVcsDriver.GitVcsDriver;

  // `execute` sets GIT_OPTIONAL_LOCKS=0, so a status never takes the index lock.
  const readStatus = (cwd: string, untrackedFiles: "all" | "normal") =>
    git.execute({
      operation: "FactoryGit.readState",
      cwd,
      args: [
        "-c",
        "core.fsmonitor=false",
        "status",
        "--porcelain=v2",
        "--branch",
        "--no-ahead-behind",
        "-z",
        "--find-renames",
        "--ignore-submodules=none",
        `--untracked-files=${untrackedFiles}`,
      ],
      ...(untrackedFiles === "all"
        ? {
            maxOutputBytes: FILE_LISTING_MAX_BYTES,
            appendTruncationMarker: true,
            stopAtOutputLimit: true,
          }
        : { maxOutputBytes: FOLDER_LISTING_MAX_BYTES }),
    });

  const readState = Effect.fn("FactoryGit.readState")(function* (cwd: string) {
    const status = yield* Effect.gen(function* () {
      const files = yield* readStatus(cwd, "all");
      if (!files.stdoutTruncated) {
        const listed = parseStatus(files.stdout);
        if (listed.untracked.length <= MAX_LISTED) return listed;
      }
      // Too many to list, such as an unignored node_modules, so folders stand for their files.
      // Listing files is preferred: it shows a new one in a folder that was untracked before.
      return parseStatus((yield* readStatus(cwd, "normal")).stdout);
    }).pipe(Effect.mapError((cause) => new FactoryGitReadError({ cwd, target: "state", cause })));
    if (status.head === null) return yield* new FactoryGitNoCommitError({ cwd });
    return {
      head: status.head,
      branch: status.branch,
      untracked: status.untracked.slice(0, MAX_LISTED),
      untrackedTotal: status.untracked.length,
      uncommitted: status.uncommitted.slice(0, MAX_LISTED),
      uncommittedTotal: status.uncommitted.length,
    };
  });

  const historyError = (cwd: string) => (cause: GitCommandError) =>
    new FactoryGitReadError({ cwd, target: "history", cause });

  const isAncestor: FactoryGit["Service"]["isAncestor"] = Effect.fn("FactoryGit.isAncestor")(
    function* ({ cwd, ancestor, descendant }) {
      return yield* git
        .execute({
          operation: "FactoryGit.isAncestor",
          cwd,
          args: ["merge-base", "--is-ancestor", ancestor, descendant],
        })
        .pipe(
          Effect.as(true),
          // Exit code 1 is Git's "no"; any other failure means it could not tell.
          Effect.catch((error) =>
            error.exitCode === 1 ? Effect.succeed(false) : Effect.fail(historyError(cwd)(error)),
          ),
        );
    },
  );

  const readCommits: FactoryGit["Service"]["readCommits"] = Effect.fn("FactoryGit.readCommits")(
    function* ({ cwd, from, to }) {
      const { stdout } = yield* git
        .execute({
          operation: "FactoryGit.readCommits",
          cwd,
          args: [
            "log",
            "-z",
            "--topo-order",
            "--no-show-signature",
            `--max-count=${MAX_LISTED + 1}`,
            "--format=%H %s",
            `${from}..${to}`,
            "--",
          ],
        })
        .pipe(Effect.mapError(historyError(cwd)));
      const commits = stdout
        .split("\0")
        .filter((record) => record !== "")
        .map((record) => {
          const space = record.indexOf(" ");
          return { id: record.slice(0, space), subject: record.slice(space + 1) };
        });
      return {
        commits: commits.slice(0, MAX_LISTED).toReversed(),
        truncated: commits.length > MAX_LISTED,
      };
    },
  );

  return FactoryGit.of({ readState, isAncestor, readCommits });
});

export const layer = Layer.effect(FactoryGit, make);

/** Parses `git status --porcelain=v2 --branch -z`. */
function parseStatus(stdout: string) {
  let head: string | null = null;
  let branch: string | null = null;
  const untracked: Array<string> = [];
  const uncommitted: Array<FactoryUncommittedFile> = [];
  const records = stdout.split("\0");
  for (let index = 0; index < records.length; index++) {
    const record = records[index]!;
    // The path comes last and may hold spaces, so it is everything after the fixed fields.
    const pathAfter = (fields: number) => record.split(" ").slice(fields).join(" ");
    if (record.startsWith("# branch.oid ")) {
      const oid = record.slice("# branch.oid ".length);
      head = oid === "(initial)" ? null : oid;
    } else if (record.startsWith("# branch.head ")) {
      const name = record.slice("# branch.head ".length);
      branch = name === "(detached)" ? null : name;
    } else if (record.startsWith("? ")) {
      untracked.push(pathAfter(1));
    } else if (record.startsWith("u ")) {
      uncommitted.push({ path: pathAfter(10), change: "conflicted", previousPath: null });
    } else if (record.startsWith("2 ")) {
      // A rename's old path is a record of its own, without a type in front.
      index += 1;
      uncommitted.push({
        path: pathAfter(9),
        change: "renamed",
        previousPath: records[index] ?? null,
      });
    } else if (record.startsWith("1 ")) {
      const states = record.slice(2, 4);
      uncommitted.push({
        path: pathAfter(8),
        change: states.includes("D") ? "deleted" : states.includes("A") ? "added" : "modified",
        previousPath: null,
      });
    }
  }
  return { head, branch, untracked, uncommitted };
}
