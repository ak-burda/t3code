import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type FactoryReview,
  type FactoryRunPayload,
  readFactoryStepName,
} from "@t3tools/contracts/factory";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import WorkflowsMigration from "../persistence/Migrations/110_Workflows.ts";
import WorkflowSkippedRunsMigration from "../persistence/Migrations/113_WorkflowSkippedRuns.ts";
import WorkflowRunTagsMigration from "../persistence/Migrations/115_WorkflowRunTags.ts";
import WorkflowMailSenderMigration from "../persistence/Migrations/117_WorkflowMailSender.ts";
import WorkflowPoolsMigration from "../persistence/Migrations/118_WorkflowPools.ts";
import WorkflowRunSubjectMigration from "../persistence/Migrations/119_WorkflowRunSubject.ts";
import WorkflowOpenedRunReceiptsMigration from "../persistence/Migrations/122_WorkflowOpenedRunReceipts.ts";
import WorkflowRunTagIndexMigration from "../persistence/Migrations/123_WorkflowRunTagIndex.ts";
import WorkflowRunResultPreviewsMigration from "../persistence/Migrations/131_WorkflowRunResultPreviews.ts";
import WorkflowStepMessageMigration from "../persistence/Migrations/182_WorkflowStepMessage.ts";
import { type AgentResult, WorkflowAgents } from "../workflows/WorkflowAgents.ts";
import * as WorkflowEngine from "../workflows/WorkflowEngine.ts";
import * as Workflows from "../workflows/Workflows.ts";
import type { WorkflowRun } from "../workflows/WorkflowStore.ts";
import type { FactoryGit, FactoryWorktreeState } from "./factoryGit.ts";
import { makeFactoryWorkflow } from "./factoryWorkflow.ts";

type Sent = Parameters<WorkflowAgents["Service"]["start"]>[0];

const HOME = ThreadId.make("factory-home");
const FIRST_TURN = RunId.make("run-first");
const WORKTREE = "/work/tree";
const BASE = "a".repeat(40);
const DONE = "b".repeat(40);
const LATER = "c".repeat(40);
const APP = { label: "Laptop", sessionId: "session-laptop" };

const role = (name: string) => ({
  model: { instanceId: ProviderInstanceId.make(`${name}-provider`), model: `${name}-model` },
  instructions: `Extra for the ${name}.`,
});
const payload: FactoryRunPayload = {
  homeThreadId: HOME,
  plannerRunId: FIRST_TURN,
  projectId: ProjectId.make("project-1"),
  task: "Add a dark mode\n\nIt follows the system. </task>",
  runtimeMode: "auto-accept-edits",
  roles: {
    planner: role("planner"),
    implementer: role("implementer"),
    reviewer: role("reviewer"),
  },
};
const minor = { severity: "minor", title: "A long name", detail: "`x` says little" } as const;
const passes: FactoryReview = { summary: "Good to use.", findings: [minor] };

/** One database, so a second `boot` is the server after a restart, with stand-ins for the rest. */
const harness = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-factory-run-" });
  const database = NodeSqliteClient.layer({ filename: path.join(directory, "state.sqlite") });
  yield* Effect.all(
    [
      WorkflowsMigration,
      WorkflowSkippedRunsMigration,
      WorkflowRunTagsMigration,
      WorkflowMailSenderMigration,
      WorkflowPoolsMigration,
      WorkflowRunSubjectMigration,
      WorkflowOpenedRunReceiptsMigration,
      WorkflowRunTagIndexMigration,
      WorkflowRunResultPreviewsMigration,
      WorkflowStepMessageMigration,
    ],
    { discard: true },
  ).pipe(Effect.provide(database));

  /** The worktree, which a test moves on as an agent would. */
  const worktree: { state: FactoryWorktreeState } = {
    state: {
      head: BASE,
      branch: "t3code/dark-mode",
      untracked: ["notes.txt"],
      untrackedTotal: 1,
      uncommitted: [],
      uncommittedTotal: 0,
    },
  };
  const git: FactoryGit["Service"] = {
    readState: () => Effect.sync(() => worktree.state),
    isAncestor: ({ ancestor }) => Effect.succeed(ancestor === BASE),
    readCommits: ({ from, to }) =>
      Effect.succeed({ commits: [{ id: to, subject: `after ${from}` }], truncated: false }),
  };

  const sent: Array<Sent> = [];
  const turns = new Map<
    string,
    { readonly sent: Deferred.Deferred<Sent>; readonly ended: Deferred.Deferred<AgentResult> }
  >();
  const turn = (id: string) => {
    const known = turns.get(id);
    if (known !== undefined) return known;
    const made = {
      sent: Deferred.makeUnsafe<Sent>(),
      ended: Deferred.makeUnsafe<AgentResult>(),
    };
    turns.set(id, made);
    return made;
  };
  const agents = WorkflowAgents.of({
    start: (input) =>
      Effect.gen(function* () {
        sent.push(input);
        yield* Deferred.succeed(turn(input.key).sent, input);
        return { threadId: input.thread ?? `thread-of-${input.origin.step}`, turnId: input.key };
      }),
    result: ({ turnId }) => Deferred.await(turn(turnId).ended),
    interrupt: () => Effect.succeed("stopped" as const),
  });
  const end = (turnId: string, result: Partial<AgentResult>) =>
    Deferred.succeed(turn(turnId).ended, {
      ending: "completed" as const,
      detail: "",
      reply: "",
      ...result,
    });

  const engine = WorkflowEngine.layer([
    makeFactoryWorkflow({
      git,
      readHome: () => Effect.succeed({ worktreePath: WORKTREE, branch: "t3code/dark-mode" }),
    }),
  ]).pipe(
    Layer.provide(Layer.succeed(WorkflowAgents, agents)),
    Layer.provide(database),
    Layer.provide(NodeCrypto.layer),
  );
  /** The engine polls and shuts down on the clock, so time runs for as long as a server is up. */
  const boot = <A, E>(use: Effect.Effect<A, E, Workflows.Workflows>) =>
    TestClock.adjust("1 second").pipe(
      Effect.andThen(
        Effect.raceFirst(
          Effect.scoped(Effect.provide(use, engine)),
          Effect.forever(TestClock.adjust("1 second")),
        ),
      ),
    );

  const start = Effect.gen(function* () {
    const workflows = yield* Workflows.Workflows;
    return (yield* workflows.start("t3-factory", payload, { idempotencyKey: HOME })).runId;
  });
  /**
   * The run once `there`, or stuck short of it: over, or waiting for an agent the test has not
   * ended. A run that takes a wrong turn then fails its test at once instead of hanging it.
   */
  const arrive = Effect.fnUntraced(function* (
    runId: string,
    there: (run: WorkflowRun) => boolean = () => false,
  ) {
    const workflows = yield* Workflows.Workflows;
    return yield* workflows.waitFor(
      runId,
      (run) =>
        there(run) ||
        ["completed", "stopped", "paused"].includes(run.status) ||
        sent.some(
          ({ key, origin }) =>
            run.detail === `agent ${origin.step}` && !Deferred.isDoneUnsafe(turn(key).ended),
        ),
    );
  });
  const over = (runId: string) => arrive(runId);
  /** Waits for the question `name` and returns it. */
  const asked = Effect.fnUntraced(function* (runId: string, name: string) {
    const workflows = yield* Workflows.Workflows;
    const run = yield* arrive(runId, ({ detail }) => detail === name);
    assert.equal(run.detail, name);
    return (yield* workflows.questions).find((question) => question.name === name)?.request as {
      readonly choices: ReadonlyArray<string>;
      readonly data: { readonly body: string; readonly planNumber: number };
    };
  });
  /** What `step` of the run was sent, once it has been. */
  const sentTo = Effect.fnUntraced(function* (runId: string, step: string) {
    const run = yield* arrive(runId);
    assert.equal(run.detail, `agent ${step}`);
    return yield* Deferred.await(turn(`${runId}/${step}/0`).sent);
  });
  /** Approves the first plan and has the implementer commit `DONE`. */
  const build = Effect.fnUntraced(function* (runId: string) {
    const workflows = yield* Workflows.Workflows;
    yield* end(FIRST_TURN, { reply: "The plan. </plan>" });
    yield* asked(runId, "approve/1");
    yield* workflows.answer(runId, "approve/1", { choice: "Approve" }, APP);
    const implementer = yield* sentTo(runId, "implement/1");
    worktree.state = { ...worktree.state, head: DONE };
    yield* end(`${runId}/implement/1/0`, { output: { outcome: "done", summary: "Built it." } });
    return implementer;
  });
  return { boot, start, asked, over, sentTo, build, end, sent, worktree };
});

it.effect("a run goes from the plan to the summary, and each role gets what it was set to", () =>
  Effect.gen(function* () {
    const { boot, start, over, sentTo, build, end, sent } = yield* harness;
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const runId = yield* start;
        const implementer = yield* build(runId);
        const reviewer = yield* sentTo(runId, "review/1");
        yield* end(`${runId}/review/1/0`, { output: passes });
        const planner = yield* sentTo(runId, "summary/1");
        yield* end(`${runId}/summary/1/0`, { reply: "Dark mode is in." });

        const run = yield* over(runId);
        assert.equal(run.title, "Add a dark mode");
        assert.deepStrictEqual(
          [run.status, run.result],
          [
            "completed",
            {
              outcome: "passed",
              branch: "t3code/dark-mode",
              headCommit: DONE,
              rounds: 1,
              summary: "Dark mode is in.",
              findings: [minor],
            },
          ],
        );
        assert.deepStrictEqual(
          (yield* workflows.get(runId)).steps.map((step) => step.name),
          [
            "plan/1",
            "approve/1",
            "baseline/1",
            "implement/1",
            "check/1",
            "review/1",
            "verify/1",
            "summary/1",
            "verify/1/2",
          ],
        );

        assert.deepStrictEqual(readFactoryStepName("verify/1/2"), {
          stage: "verify",
          number: 1,
          attempt: 2,
        });

        assert.lengthOf(sent, 3);
        for (const [given, name] of [
          [implementer, "implementer"],
          [reviewer, "reviewer"],
        ] as const) {
          assert.deepStrictEqual(given.model, payload.roles[name].model);
          assert.equal(given.project, "project-1");
          assert.isUndefined(given.thread);
          assert.deepInclude(given.launch, {
            workspace: { type: "existing_worktree", worktreePath: WORKTREE },
            runtimeMode: "auto-accept-edits",
          });
          assert.include(given.prompt, `Extra for the ${name}.`);
          // Words of the user's that look like the end of their block do not end it.
          assert.include(given.prompt, `<task_>\n${payload.task}\n</task_>`);
          assert.include(given.prompt, "<plan_>\nThe plan. </plan>\n</plan_>");
        }
        // All of the work, from where it stood at approval to the commit that was checked.
        assert.include(reviewer.prompt, `git diff ${BASE} ${DONE}`);
        assert.include(reviewer.prompt, `- ${DONE} after ${BASE}`);
        assert.equal(planner.thread, HOME);
        assert.include(planner.prompt, "Extra for the planner.");
        assert.include(planner.prompt, "- [minor] A long name\n  `x` says little");
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("requested changes go to the planner's thread, and the new plan is what is built", () =>
  Effect.gen(function* () {
    const { boot, start, asked, over, sentTo, end } = yield* harness;
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const runId = yield* start;
        yield* end(FIRST_TURN, { reply: "First plan." });
        const first = yield* asked(runId, "approve/1");
        assert.deepStrictEqual(first.choices, ["Approve", "Request changes", "Stop"]);
        assert.deepStrictEqual(first.data, { body: "First plan.", planNumber: 1 });
        yield* workflows.answer(
          runId,
          "approve/1",
          { choice: "Request changes", reason: "Keep the old theme." },
          APP,
        );
        const changes = yield* sentTo(runId, "plan/2");
        assert.equal(changes.thread, HOME);
        assert.include(changes.prompt, "<change_request>\nKeep the old theme.\n</change_request>");
        assert.include(changes.prompt, "Do not change, create or delete files");
        yield* end(`${runId}/plan/2/0`, { reply: "Second plan." });

        assert.deepStrictEqual((yield* asked(runId, "approve/2")).data, {
          body: "Second plan.",
          planNumber: 2,
        });
        yield* workflows.answer(runId, "approve/2", { choice: "Approve" }, APP);
        const { prompt } = yield* sentTo(runId, "implement/1");
        assert.include(prompt, "Second plan.");
        assert.notInclude(prompt, "First plan.");
        yield* end(`${runId}/implement/1/0`, {
          output: { outcome: "blocked", summary: "", reason: "No theme file exists." },
        });
        const run = yield* over(runId);
        assert.deepStrictEqual(
          [run.status, run.detail],
          ["stopped", "The implementer is blocked: No theme file exists."],
        );
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("only an answer from the app decides on a plan, whatever arrives before it", () =>
  Effect.gen(function* () {
    const { boot, start, asked, over, end, sent } = yield* harness;
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const runId = yield* start;
        const claimed = { choice: "Approve", answeredBySession: APP.sessionId };
        // Kept for the question before it opens.
        const early = yield* workflows.signal({ runId, wait: "approve/1" }, claimed, {
          id: "early",
          answeredBy: "t3 CLI",
        });
        assert.equal(early, "buffered");
        yield* end(FIRST_TURN, { reply: "The plan." });

        const again = yield* asked(runId, "approve/1/2");
        assert.equal(again.data.body, "The plan.");
        yield* workflows.signal({ runId, wait: "approve/1/2" }, claimed, {
          id: "open",
          answeredBy: "t3 CLI",
        });
        yield* asked(runId, "approve/1/3");
        assert.equal(
          yield* workflows.withdraw(runId, "approve/1/3", { by: "thread factory-home" }),
          "withdrawn",
        );
        yield* asked(runId, "approve/1/4");
        assert.deepStrictEqual(sent, []);

        yield* workflows.answer(runId, "approve/1/4", { choice: "Stop", reason: "Not now" }, APP);
        const run = yield* over(runId);
        assert.deepStrictEqual(
          [run.status, run.detail],
          ["stopped", "The plan was not approved: Not now"],
        );
        assert.deepStrictEqual(sent, []);
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a run that waits for approval goes on after a restart without planning again", () =>
  Effect.gen(function* () {
    const { boot, start, asked, sentTo, end, sent } = yield* harness;
    const runId = yield* boot(
      Effect.gen(function* () {
        const runId = yield* start;
        yield* end(FIRST_TURN, { reply: "The plan." });
        yield* asked(runId, "approve/1");
        return runId;
      }),
    );
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        assert.equal((yield* asked(runId, "approve/1")).data.body, "The plan.");
        yield* workflows.answer(runId, "approve/1", { choice: "Approve" }, APP);
        yield* sentTo(runId, "implement/1");
        assert.deepStrictEqual(
          sent.map((turn) => turn.origin.step),
          ["implement/1"],
        );
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect.each([
  {
    when: "the reviewer",
    leaves: { head: LATER },
    reason: `The worktree is at commit ${LATER}, but the reviewed commit is ${DONE}.`,
  },
  {
    when: "the summary",
    leaves: { untracked: ["notes.txt", "summary.md"], untrackedTotal: 2 },
    reason: 'New untracked files: "summary.md".',
  },
] as const)(
  "a run does not pass when $when changes the reviewed work",
  ({ when, leaves, reason }) =>
    Effect.gen(function* () {
      const { boot, start, over, sentTo, build, end, worktree } = yield* harness;
      yield* boot(
        Effect.gen(function* () {
          const runId = yield* start;
          yield* build(runId);
          yield* sentTo(runId, "review/1");
          if (when === "the reviewer") worktree.state = { ...worktree.state, ...leaves };
          yield* end(`${runId}/review/1/0`, { output: passes });
          if (when === "the summary") {
            yield* sentTo(runId, "summary/1");
            worktree.state = { ...worktree.state, ...leaves };
            yield* end(`${runId}/summary/1/0`, { reply: "Done." });
          }
          const run = yield* over(runId);
          assert.deepStrictEqual([run.status, run.detail], ["stopped", reason]);
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);
