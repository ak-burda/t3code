import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as FactoryGit from "./factoryGit.ts";

const layer = FactoryGit.layer.pipe(
  Layer.provideMerge(GitVcsDriver.layer),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-factory-git-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

/** A repository with one commit on `main` that ignores `*.log`. */
const makeRepo = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const driver = yield* GitVcsDriver.GitVcsDriver;
  const factoryGit = yield* FactoryGit.FactoryGit;
  const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-factory-git-repo-" });

  const git = (...args: ReadonlyArray<string>) =>
    driver.execute({ operation: "FactoryGit.test", cwd, args, allowNonZeroExit: true });
  const write = Effect.fnUntraced(function* (name: string, contents: string) {
    const file = path.join(cwd, name);
    yield* fileSystem.makeDirectory(path.dirname(file), { recursive: true });
    yield* fileSystem.writeFileString(file, contents);
  });
  const commit = (message: string) => git("commit", "--quiet", "--all", "-m", message);

  yield* git("init", "--quiet", "--initial-branch=main");
  yield* git("config", "user.email", "test@example.com");
  yield* git("config", "user.name", "Test");
  yield* git("config", "commit.gpgsign", "false");
  yield* write(".gitignore", "*.log\n");
  yield* write("app.ts", "one\n");
  yield* write("old name.ts", "a file that is only renamed\n");
  yield* git("add", ".");
  yield* commit("start");
  return { cwd, git, write, commit, factoryGit, state: factoryGit.readState(cwd) };
});

it.layer(layer)("FactoryGit", (it) => {
  it.effect("reads file names, renames, conflicts and commits as they are", () =>
    Effect.gen(function* () {
      const { cwd, git, write, commit, factoryGit, state } = yield* makeRepo;
      const start = yield* state;
      yield* git("checkout", "--quiet", "-b", "other");
      yield* write("app.ts", "theirs\n");
      yield* commit("theirs");
      yield* git("checkout", "--quiet", "main");
      yield* write("app.ts", "ours\n");
      yield* commit("first: ours");
      yield* write("gone.ts", "x\n");
      yield* git("add", "gone.ts");
      yield* commit("second");

      yield* git("merge", "other");
      yield* git("rm", "--quiet", "gone.ts");
      yield* git("mv", "old name.ts", 'new "näme"\n.ts');
      yield* write('spaced "ünt\nracked".ts', "x\n");
      yield* write("folder/inner.ts", "x\n");
      yield* write("ignored.log", "x\n");
      const now = yield* state;

      assert.strictEqual(now.branch, "main");
      assert.deepStrictEqual(now.untracked, ["folder/inner.ts", 'spaced "ünt\nracked".ts']);
      assert.sameDeepMembers(
        [...now.uncommitted],
        [
          { path: "app.ts", change: "conflicted", previousPath: null },
          { path: "gone.ts", change: "deleted", previousPath: null },
          { path: 'new "näme"\n.ts', change: "renamed", previousPath: "old name.ts" },
        ],
      );
      const range = yield* factoryGit.readCommits({ cwd, from: start.head, to: now.head });
      assert.deepStrictEqual(
        range.commits.map((entry) => entry.subject),
        ["first: ours", "second"],
      );
      assert.strictEqual(range.commits.at(-1)?.id, now.head);
    }),
  );

  it.effect("judges a round and a review by what is in the worktree", () =>
    Effect.gen(function* () {
      const { cwd, git, write, commit, factoryGit, state } = yield* makeRepo;
      yield* write("notes/plan.md", "x\n");
      const start = yield* state;
      const untrackedAtApproval = start.untracked;
      const round = Effect.gen(function* () {
        const now = yield* state;
        const startIsAncestor = yield* factoryGit.isAncestor({
          cwd,
          ancestor: start.head,
          descendant: now.head,
        });
        return FactoryGit.judgeRound({ start, now, startIsAncestor, untrackedAtApproval });
      });

      assert.deepStrictEqual(yield* round, [
        `There is no new commit. The worktree is still at ${start.head}.`,
      ]);

      yield* write("app.ts", "two\n");
      yield* commit("work");
      assert.deepStrictEqual(yield* round, []);
      const reviewedHead = (yield* state).head;
      const review = Effect.map(state, (now) =>
        FactoryGit.judgeReview({ reviewedHead, now, untrackedAtApproval }),
      );
      assert.deepStrictEqual(yield* review, []);

      // The new file sits in a folder that was already untracked at approval.
      yield* write("app.ts", "three\n");
      yield* write("notes/left behind.md", "x\n");
      const leftovers = [
        'Uncommitted changes: "app.ts" (modified).',
        'New untracked files: "notes/left behind.md".',
      ];
      assert.deepStrictEqual(yield* round, leftovers);
      assert.deepStrictEqual(yield* review, leftovers);

      yield* git("add", "notes/left behind.md");
      yield* commit("the reviewer's own commit");
      const now = yield* state;
      assert.deepStrictEqual(yield* review, [
        `The worktree is at commit ${now.head}, but the reviewed commit is ${reviewedHead}.`,
      ]);

      yield* git("checkout", "--quiet", "--orphan", "rewritten");
      yield* commit("rewritten start");
      const rewritten = yield* state;
      assert.deepStrictEqual(yield* round, [
        `The history was rewritten. Commit ${start.head}, where this round started, is not part of the current commit ${rewritten.head}.`,
      ]);
    }),
  );

  it.effect("collapses too many untracked files to their folder and still tells what is new", () =>
    Effect.gen(function* () {
      const { git, write, commit, state } = yield* makeRepo;
      yield* write("notes.md", "x\n");
      const few = yield* state;
      yield* Effect.forEach(
        Array.from({ length: 1_001 }, (_, index) => `modules/${index}.js`),
        (name) => write(name, ""),
        { concurrency: 50, discard: true },
      );
      const many = yield* state;
      const judge = (
        now: FactoryGit.FactoryWorktreeState,
        untrackedAtApproval: ReadonlyArray<string>,
      ) => FactoryGit.judgeReview({ reviewedHead: now.head, now, untrackedAtApproval });
      assert.deepStrictEqual(many.untracked, ["modules/", "notes.md"]);
      assert.deepStrictEqual(judge(many, few.untracked), ['New untracked files: "modules/".']);

      // Once some of the folder is committed, the rest is listed file by file again.
      yield* git("add", "modules/0.js", "modules/1.js");
      yield* commit("some modules");
      const fewer = yield* state;
      assert.strictEqual(fewer.untracked.length, 1_000);
      assert.deepStrictEqual(judge(fewer, many.untracked), []);
      assert.deepStrictEqual(judge(fewer, few.untracked), [
        'New untracked files: "modules/10.js", "modules/100.js", "modules/1000.js", "modules/101.js", "modules/102.js", "modules/103.js", "modules/104.js", "modules/105.js", "modules/106.js", "modules/107.js" and 989 more.',
      ]);
    }),
  );

  it.effect("fails with a readable error when Git cannot tell", () =>
    Effect.gen(function* () {
      const { cwd, git, factoryGit, state } = yield* makeRepo;
      const { head } = yield* state;
      const fileSystem = yield* FileSystem.FileSystem;
      const empty = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-factory-git-none-" });
      const errors = yield* Effect.all([
        Effect.flip(factoryGit.readState(empty)),
        Effect.flip(factoryGit.readState(`${empty}/missing`)),
        // An unknown commit must not read as "not an ancestor".
        Effect.flip(factoryGit.isAncestor({ cwd, ancestor: "1".repeat(40), descendant: head })),
        git("checkout", "--quiet", "--orphan", "unborn").pipe(
          Effect.andThen(Effect.flip(factoryGit.readState(cwd))),
        ),
      ]);
      const check = "Check that the folder exists and is a Git worktree.";
      assert.deepStrictEqual(
        errors.map((error) => error.message),
        [
          `Git could not read the state of ${empty}. ${check}`,
          `Git could not read the state of ${empty}/missing. ${check}`,
          `Git could not read the history of ${cwd}. Check that its commits still exist.`,
          `The Git repository at ${cwd} has no commit yet.`,
        ],
      );
    }),
  );
});
