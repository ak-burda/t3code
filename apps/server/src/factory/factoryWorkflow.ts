import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  FACTORY_APPROVAL_CHOICE,
  FACTORY_QUESTION_KIND,
  FACTORY_WORKFLOW_NAME,
  FACTORY_WORKFLOW_VERSION,
  type FactoryApprovalData,
  type FactoryFinding,
  FactoryImplementation,
  FactoryReview,
  FactoryRunPayload,
  FactoryRunResult,
  factoryStepName,
} from "@t3tools/contracts/factory";
import { truncate } from "@t3tools/shared/String";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { step, stop, title, workflow } from "../workflows/workflow.ts";
import { agent, ask } from "../workflows/workflowAgent.ts";
import {
  findingPlace,
  implementerBrief,
  PLAN_MAX_CHARS,
  planChangesBrief,
  plannerRetryBrief,
  reviewerBrief,
  summaryBrief,
} from "./factoryBriefs.ts";
import {
  FactoryCommitRange,
  type FactoryGit,
  type FactoryWorktreeState,
  judgeReview,
  judgeRound,
} from "./factoryGit.ts";

const TITLE_CHARS = 80;
const CHANGES_MAX_CHARS = 30_000;
const SUMMARY_MAX_CHARS = 20_000;
const STOP_REASON_CHARS = 500;
// What a brief lists. The journal and the briefs both hold it, and `git log` has the rest.
const COMMITS_LISTED = 50;
const SUBJECT_CHARS = 120;
// An agent may end its turn to wait for work it left running, such as a test run.
const QUIET = "3 minutes";

export interface FactoryHome {
  readonly worktreePath: string;
  /** The branch the thread shows. */
  readonly branch: string | null;
}

export class FactoryNoWorktreeError extends Schema.TaggedError<FactoryNoWorktreeError>()(
  "FactoryNoWorktreeError",
  { threadId: ThreadId },
) {
  override get message(): string {
    return "The thread this run belongs to has no worktree, so there is nowhere to build the plan.";
  }
}

class FactoryNoBranchError extends Schema.TaggedError<FactoryNoBranchError>()(
  "FactoryNoBranchError",
  { worktreePath: Schema.String },
) {
  override get message(): string {
    return `The worktree at ${this.worktreePath} is not on a branch. Check one out there, then resume the run.`;
  }
}

/** The worktree when the plan was approved, which all later work is measured from. */
const Baseline = Schema.Struct({
  worktreePath: Schema.String,
  branch: Schema.String,
  head: Schema.String,
  untracked: Schema.Array(Schema.String),
});
type Baseline = typeof Baseline.Type;

/** What code found in the worktree after a turn. The work is good when `problems` is empty. */
const Inspection = Schema.Struct({
  head: Schema.String,
  branch: Schema.NullOr(Schema.String),
  problems: Schema.Array(Schema.String),
});

const Check = Schema.Struct({ ...Inspection.fields, range: FactoryCommitRange });

/** `truncate`, saying so to whoever reads the text. */
const cut = (text: string, limit: number) => {
  const kept = truncate(text, limit);
  return kept === text.trim()
    ? kept
    : `${kept}\n\n[Cut here. The text was longer than ${limit.toLocaleString("en-US")} characters.]`;
};

const runTitle = (task: string) => {
  const line = task.split(/\r\n|\r|\n/).find((candidate) => candidate.trim() !== "");
  return line === undefined ? "Factory run" : truncate(line, TITLE_CHARS);
};

const blockingReason = (blocking: ReadonlyArray<FactoryFinding>) =>
  `The reviewer found ${blocking.length === 1 ? "a problem" : `${blocking.length} problems`} that must be fixed: ${blocking
    .map((finding) => `${finding.title}${findingPlace(finding)}`)
    .join("; ")}`;

const wrongBranch = (found: string | null, expected: string) =>
  `The worktree is ${found === null ? "not on a branch" : `on branch ${JSON.stringify(found)}`}. The work belongs on ${JSON.stringify(expected)}.`;

/**
 * The built-in workflow behind Factory: the planner's plan in the home thread, the user's
 * approval, then implementer, check and reviewer in the same worktree, and the planner's summary.
 *
 * Once a released server has run a version, its steps cannot change under that version.
 */
export const makeFactoryWorkflow = (access: {
  readonly git: FactoryGit["Service"];
  /** Where the home thread works now. Its worktree is only ready some time after the launch. */
  readonly readHome: (threadId: ThreadId) => Effect.Effect<FactoryHome, FactoryNoWorktreeError>;
}) => {
  const { git, readHome } = access;

  /** Asks until a signed-in person answers, and returns that answer. */
  const askApproval = Effect.fn("Factory.askApproval")(function* (
    planNumber: number,
    plan: string,
  ) {
    const data: FactoryApprovalData = {
      body: plan === "" ? "The planner replied without a plan. Request changes to get one." : plan,
      planNumber,
    };
    for (let attempt = 1; ; attempt++) {
      const answer = yield* ask(factoryStepName("approve", planNumber, attempt), {
        title: "Approve this plan?",
        kind: FACTORY_QUESTION_KIND.planApproval,
        choices: [
          {
            value: FACTORY_APPROVAL_CHOICE.approve,
            description: "Builds exactly this plan. A note is not passed on.",
          },
          {
            value: FACTORY_APPROVAL_CHOICE.requestChanges,
            description: "The planner writes a new plan from your text.",
            requireReason: true,
          },
          {
            value: FACTORY_APPROVAL_CHOICE.stop,
            description: "Ends the run. The branch stays.",
          },
        ],
        data,
      });
      // Agents can answer and withdraw questions through the `t3` CLI, the planner its own plan's
      // included. Only an answer given in the app carries the session it came from.
      if (Option.isSome(answer) && answer.value.answeredBySession !== undefined) {
        return answer.value;
      }
    }
  });

  /** The plan the user approved, which is always the reply of a turn this run started or adopted. */
  const approvedPlan = Effect.fn("Factory.approvedPlan")(function* (payload: FactoryRunPayload) {
    const thread = { threadId: payload.homeThreadId };
    const extra = payload.roles.planner.instructions;
    let planned = yield* agent(factoryStepName("plan"), {
      thread,
      startedTurn: payload.plannerRunId,
      brief: plannerRetryBrief({ task: payload.task, extra }),
    });
    for (let planNumber = 1; ; planNumber++) {
      const plan = cut(planned.value, PLAN_MAX_CHARS);
      const answer = yield* askApproval(planNumber, plan);
      if (answer.choice === FACTORY_APPROVAL_CHOICE.approve) return plan;
      const said = answer.reason?.trim() ?? "";
      if (answer.choice === FACTORY_APPROVAL_CHOICE.stop) {
        return yield* stop(
          `The plan was not approved${said === "" ? "." : `: ${truncate(said, STOP_REASON_CHARS)}`}`,
        );
      }
      planned = yield* agent(factoryStepName("plan", planNumber + 1), {
        thread,
        brief: planChangesBrief({ changes: cut(said, CHANGES_MAX_CHARS), extra }),
      });
    }
  });

  const readBaseline = Effect.fn("Factory.readBaseline")(function* (threadId: ThreadId) {
    const { worktreePath } = yield* readHome(threadId);
    const state = yield* git.readState(worktreePath);
    if (state.branch === null) return yield* new FactoryNoBranchError({ worktreePath });
    return { worktreePath, branch: state.branch, head: state.head, untracked: state.untracked };
  });

  /** Commits on another branch would not be on the branch the user gets. */
  const branchProblems = Effect.fn("Factory.branchProblems")(function* (
    threadId: ThreadId,
    baseline: Baseline,
    now: FactoryWorktreeState,
  ) {
    if (now.branch === baseline.branch) return [];
    // The app renames a new worktree's branch once it has a name for it, and tells the thread.
    const expected = (yield* readHome(threadId)).branch ?? baseline.branch;
    if (now.branch === expected) return [];
    return [wrongBranch(now.branch, expected)];
  });

  const checkWork = Effect.fn("Factory.checkWork")(function* (
    threadId: ThreadId,
    baseline: Baseline,
  ) {
    const cwd = baseline.worktreePath;
    const now = yield* git.readState(cwd);
    const problems = [
      ...(yield* branchProblems(threadId, baseline, now)),
      ...judgeRound({
        start: baseline,
        now,
        startIsAncestor: yield* git.isAncestor({
          cwd,
          ancestor: baseline.head,
          descendant: now.head,
        }),
        untrackedAtApproval: baseline.untracked,
      }),
    ];
    const found =
      problems.length > 0
        ? { commits: [], truncated: false }
        : yield* git.readCommits({ cwd, from: baseline.head, to: now.head });
    return {
      head: now.head,
      branch: now.branch,
      problems,
      range: {
        commits: found.commits
          .slice(-COMMITS_LISTED)
          .map(({ id, subject }) => ({ id, subject: truncate(subject, SUBJECT_CHARS) })),
        truncated: found.truncated || found.commits.length > COMMITS_LISTED,
      },
    };
  });

  const verifyReviewed = Effect.fn("Factory.verifyReviewed")(function* (
    threadId: ThreadId,
    baseline: Baseline,
    reviewedHead: string,
  ) {
    const now = yield* git.readState(baseline.worktreePath);
    return {
      head: now.head,
      branch: now.branch,
      problems: [
        ...(yield* branchProblems(threadId, baseline, now)),
        ...judgeReview({ reviewedHead, now, untrackedAtApproval: baseline.untracked }),
      ],
    };
  });

  /** One turn of the implementer and what became of it: passed work, or why it does not count. */
  const runRound = Effect.fn("Factory.runRound")(function* (
    round: number,
    context: {
      readonly payload: FactoryRunPayload;
      readonly short: string;
      readonly plan: string;
      readonly baseline: Baseline;
    },
  ) {
    const { payload, short, plan, baseline } = context;
    const { implementer, reviewer } = payload.roles;
    const failed = (reason: string) => ({ outcome: "failed", reason }) as const;
    const launch = {
      project: payload.projectId,
      workspace: { type: "existing_worktree", worktreePath: baseline.worktreePath },
      runtimeMode: payload.runtimeMode,
      quiet: QUIET,
    } as const;

    const { value: built } = yield* agent(factoryStepName("implement", round), {
      ...launch,
      title: `Implement: ${short}`,
      model: implementer.model,
      brief: implementerBrief({
        task: payload.task,
        plan,
        extra: implementer.instructions,
        branch: baseline.branch,
      }),
      returns: FactoryImplementation,
    });
    if (built.outcome === "blocked") return failed(`The implementer is blocked: ${built.reason}`);

    const checked = yield* step(
      factoryStepName("check", round),
      { returns: Check },
      checkWork(payload.homeThreadId, baseline),
    );
    if (checked.problems.length > 0) return failed(checked.problems.join(" "));

    const { value: review } = yield* agent(factoryStepName("review", round), {
      ...launch,
      title: `Review ${round}: ${short}`,
      model: reviewer.model,
      brief: reviewerBrief({
        task: payload.task,
        plan,
        extra: reviewer.instructions,
        base: baseline.head,
        head: checked.head,
        range: checked.range,
      }),
      returns: FactoryReview,
    });
    const blocking = review.findings.filter((finding) => finding.severity === "blocking");
    if (blocking.length > 0) return failed(blockingReason(blocking));

    const verified = yield* step(
      factoryStepName("verify", round),
      { returns: Inspection },
      verifyReviewed(payload.homeThreadId, baseline, checked.head),
    );
    if (verified.problems.length > 0) return failed(verified.problems.join(" "));

    return {
      outcome: "passed",
      head: checked.head,
      range: checked.range,
      implementerSummary: built.summary,
      review,
    } as const;
  });

  return workflow(
    FACTORY_WORKFLOW_NAME,
    {
      version: FACTORY_WORKFLOW_VERSION,
      payload: FactoryRunPayload,
      returns: FactoryRunResult,
      asks: { [FACTORY_QUESTION_KIND.planApproval]: "Plan approval" },
    },
    (payload) =>
      Effect.gen(function* () {
        const short = runTitle(payload.task);
        yield* title(short);
        const plan = yield* approvedPlan(payload);
        const baseline = yield* step(
          factoryStepName("baseline"),
          { returns: Baseline },
          readBaseline(payload.homeThreadId),
        );

        // The one place that decides what work that did not pass means for the run.
        const giveUp = stop;

        const round = 1;
        const work = yield* runRound(round, { payload, short, plan, baseline });
        if (work.outcome === "failed") return yield* giveUp(work.reason);

        const { value: summary } = yield* agent(factoryStepName("summary"), {
          thread: { threadId: payload.homeThreadId },
          brief: summaryBrief({
            extra: payload.roles.planner.instructions,
            branch: baseline.branch,
            base: baseline.head,
            head: work.head,
            range: work.range,
            implementerSummary: work.implementerSummary,
            review: work.review,
          }),
        });
        // Once more, as the summary was a turn in the same worktree.
        const left = yield* step(
          factoryStepName("verify", round, 2),
          { returns: Inspection },
          verifyReviewed(payload.homeThreadId, baseline, work.head),
        );
        if (left.problems.length > 0) return yield* giveUp(left.problems.join(" "));

        return {
          outcome: "passed" as const,
          branch: left.branch ?? baseline.branch,
          headCommit: work.head,
          rounds: round,
          summary: cut(summary, SUMMARY_MAX_CHARS),
          findings: work.review.findings,
        };
      }),
  );
};
