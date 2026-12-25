import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  FACTORY_APPROVAL_CHOICE,
  FACTORY_ESCALATION_CHOICE,
  FACTORY_QUESTION_KIND,
  FACTORY_WORKFLOW_NAME,
  FACTORY_WORKFLOW_VERSION,
  type FactoryApprovalData,
  type FactoryEscalationData,
  type FactoryEscalationReason,
  FactoryImplementation,
  FactoryReview,
  FactoryRunPayload,
  FactoryRunResult,
  type FactoryStage,
  factoryStepName,
} from "@t3tools/contracts/factory";
import { truncate } from "@t3tools/shared/String";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { step, stop, title, workflow } from "../workflows/workflow.ts";
import { agent, type AgentThread, ask, type AskChoice } from "../workflows/workflowAgent.ts";
import {
  blockedProblem,
  cut,
  type FactoryRound,
  GUIDANCE_MAX_CHARS,
  implementerBrief,
  implementerFollowUpBrief,
  openText,
  PLAN_MAX_CHARS,
  planChangesBrief,
  plannerRetryBrief,
  reviewerBrief,
  statusBrief,
  summaryBrief,
} from "./factoryBriefs.ts";
import {
  FactoryCommitRange,
  type FactoryGit,
  type FactoryWorktreeState,
  judgeReview,
  judgeRound,
} from "./factoryGit.ts";

/** How many rounds in a row may fail before the user decides. */
const ROUNDS_PER_DECISION = 3;
const TITLE_CHARS = 80;
const CHANGES_MAX_CHARS = 30_000;
const SUMMARY_MAX_CHARS = 20_000;
const STATUS_MAX_CHARS = 8_000;
const STOP_REASON_CHARS = 500;
// Paths in a problem can be long, and roles, questions and the result all repeat it.
const PROBLEM_CHARS = 2_000;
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
  /** Where the work belongs. A problem says so when the worktree is elsewhere. */
  branch: Schema.String,
  problems: Schema.Array(Schema.String),
});

const Check = Schema.Struct({ ...Inspection.fields, range: FactoryCommitRange });

/** What stays the same for all of a run's steps after the approval. */
interface Job {
  readonly payload: FactoryRunPayload;
  readonly short: string;
  readonly plan: string;
  readonly baseline: Baseline;
}

const runTitle = (task: string) => {
  const line = task.split(/\r\n|\r|\n/).find((candidate) => candidate.trim() !== "");
  return line === undefined ? "Factory run" : truncate(line, TITLE_CHARS);
};

const stopReason = (what: string, said: string) =>
  `${what}${said === "" ? "." : `: ${truncate(said, STOP_REASON_CHARS)}`}`;

const lastReviewed = (rounds: ReadonlyArray<FactoryRound>) =>
  rounds.findLast((round) => round.review !== null);

const passed = ({ blocked, problems, review }: FactoryRound) =>
  blocked === null &&
  problems.length === 0 &&
  review !== null &&
  review.findings.every((finding) => finding.severity !== "blocking");

const escalationTitle = (reason: FactoryEscalationReason, round: number) =>
  ({
    "rounds-used-up": `The work has not passed after round ${round}. How should the run go on?`,
    blocked: "The implementer is blocked. How should the run go on?",
    "changed-after-review": "The worktree changed after the review. How should the run go on?",
  })[reason];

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
  const askInApp = Effect.fn("Factory.askInApp")(function* <const Choice extends string>(
    stage: FactoryStage,
    number: number,
    question: {
      readonly title: string;
      readonly kind: string;
      readonly choices: ReadonlyArray<AskChoice<Choice>>;
      readonly data: FactoryApprovalData | FactoryEscalationData;
    },
  ) {
    for (let attempt = 1; ; attempt++) {
      const answer = yield* ask(factoryStepName(stage, number, attempt), question);
      // Agents can answer and withdraw questions through the `t3` CLI, the ones about their own
      // work included. Only an answer given in the app carries the session it came from.
      if (Option.isSome(answer) && answer.value.answeredBySession !== undefined) {
        return { choice: answer.value.choice, said: answer.value.reason?.trim() ?? "" };
      }
    }
  });

  const askApproval = (planNumber: number, plan: string) =>
    askInApp("approve", planNumber, {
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
      data: {
        body:
          plan === "" ? "The planner replied without a plan. Request changes to get one." : plan,
        planNumber,
      },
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
      if (answer.choice === FACTORY_APPROVAL_CHOICE.stop) {
        return yield* stop(stopReason("The plan was not approved", answer.said));
      }
      planned = yield* agent(factoryStepName("plan", planNumber + 1), {
        thread,
        brief: planChangesBrief({ changes: cut(answer.said, CHANGES_MAX_CHARS), extra }),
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
  const readBranch = Effect.fn("Factory.readBranch")(function* (
    threadId: ThreadId,
    baseline: Baseline,
    now: FactoryWorktreeState,
  ) {
    if (now.branch === baseline.branch) return { branch: baseline.branch, problems: [] };
    // The app renames a new worktree's branch once it has a name for it, and tells the thread.
    const branch = (yield* readHome(threadId)).branch ?? baseline.branch;
    return { branch, problems: now.branch === branch ? [] : [wrongBranch(now.branch, branch)] };
  });

  /**
   * Measured from the baseline in every round, never from the round before: that the work holds a
   * commit, still builds on the baseline and is all committed. So a round may end on the commit it
   * began with, to clean up or to disagree with a finding. It is then reviewed again, the reviewer
   * is told, and the round counts.
   */
  const checkWork = Effect.fn("Factory.checkWork")(function* (
    threadId: ThreadId,
    baseline: Baseline,
  ) {
    const cwd = baseline.worktreePath;
    const now = yield* git.readState(cwd);
    const { branch, problems } = yield* readBranch(threadId, baseline, now);
    const startIsAncestor = yield* git.isAncestor({
      cwd,
      ancestor: baseline.head,
      descendant: now.head,
    });
    const found = yield* git.readCommits({ cwd, from: baseline.head, to: now.head });
    return {
      head: now.head,
      branch,
      problems: [
        ...problems,
        ...judgeRound({
          start: baseline,
          now,
          startIsAncestor,
          untrackedAtApproval: baseline.untracked,
        }),
      ].map((problem) => truncate(problem, PROBLEM_CHARS)),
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
    const { branch, problems } = yield* readBranch(threadId, baseline, now);
    return {
      head: now.head,
      branch,
      problems: [
        ...problems,
        ...judgeReview({ reviewedHead, now, untrackedAtApproval: baseline.untracked }),
      ].map((problem) => truncate(problem, PROBLEM_CHARS)),
    };
  });

  /** One turn of the implementer and what became of it. */
  const runRound = Effect.fn("Factory.runRound")(function* (
    round: number,
    job: Job,
    before: {
      readonly rounds: ReadonlyArray<FactoryRound>;
      /** Where the implementer works, and on which branch. Null before its first turn. */
      readonly implementer: { readonly thread: AgentThread; readonly branch: string } | null;
      /** What the user added when choosing to keep going, newest first. */
      readonly guidance: ReadonlyArray<string>;
      /** Whether the user chose so right before this round. */
      readonly decided: boolean;
    },
  ) {
    const { payload, short, plan, baseline } = job;
    const { implementer, reviewer } = payload.roles;
    const launch = {
      project: payload.projectId,
      workspace: { type: "existing_worktree", worktreePath: baseline.worktreePath },
      runtimeMode: payload.runtimeMode,
    } as const;

    const { value: built, thread } = yield* agent(factoryStepName("implement", round), {
      ...(before.implementer === null
        ? {
            ...launch,
            title: `Implement: ${short}`,
            model: implementer.model,
            brief: implementerBrief({
              task: payload.task,
              plan,
              extra: implementer.instructions,
              branch: baseline.branch,
            }),
          }
        : {
            thread: before.implementer.thread,
            brief: implementerFollowUpBrief({
              rounds: before.rounds,
              branch: before.implementer.branch,
              extra: implementer.instructions,
              guidance: before.decided ? (before.guidance[0] ?? "") : null,
            }),
          }),
      quiet: QUIET,
      returns: FactoryImplementation,
    });
    const checked = yield* step(
      factoryStepName("check", round),
      { returns: Check },
      checkWork(payload.homeThreadId, baseline),
    );
    const { head, branch, range } = checked;
    const ended: FactoryRound = {
      round,
      summary: built.summary,
      blocked: built.outcome === "blocked" ? built.reason : null,
      head,
      unchanged: lastReviewed(before.rounds)?.head === head,
      problems: checked.problems,
      review: null,
    };
    const after = { implementer: { thread, branch }, range };
    if (ended.blocked !== null || ended.problems.length > 0) return { ...after, ended };

    const { value: review } = yield* agent(factoryStepName("review", round), {
      ...launch,
      title: `Review ${round}: ${short}`,
      model: reviewer.model,
      brief: reviewerBrief({
        task: payload.task,
        plan,
        extra: reviewer.instructions,
        base: baseline.head,
        head,
        range,
        earlier: before.rounds,
        implementerSummary: built.summary,
        unchanged: ended.unchanged,
        guidance: cut(
          before.guidance.filter((said) => said !== "").join("\n\n"),
          GUIDANCE_MAX_CHARS,
        ),
      }),
      quiet: QUIET,
      returns: FactoryReview,
    });
    // Also after blocking findings: the implementer has to hear of what the reviewer left behind.
    const { problems } = yield* step(
      factoryStepName("verify", round),
      { returns: Inspection },
      verifyReviewed(payload.homeThreadId, baseline, head),
    );
    return { ...after, ended: { ...ended, problems, review } };
  });

  /** The planner says in the home thread how the work stands, then the user decides. */
  const escalate = Effect.fn("Factory.escalate")(function* (
    reason: FactoryEscalationReason,
    round: number,
    job: Job,
    rounds: ReadonlyArray<FactoryRound>,
  ) {
    const { payload, baseline } = job;
    const { value: status } = yield* agent(factoryStepName("status", round), {
      thread: { threadId: payload.homeThreadId },
      brief: statusBrief({
        reason,
        rounds,
        base: baseline.head,
        extra: payload.roles.planner.instructions,
      }),
    });
    return yield* askInApp("escalate", round, {
      title: escalationTitle(reason, round),
      kind: FACTORY_QUESTION_KIND.escalation,
      choices: [
        {
          value: FACTORY_ESCALATION_CHOICE.keepGoing,
          description: `Up to ${ROUNDS_PER_DECISION} more rounds. Your text goes to the implementer as guidance.`,
        },
        {
          value: FACTORY_ESCALATION_CHOICE.accept,
          description: "Finishes with everything that is open listed in the summary.",
        },
        {
          value: FACTORY_ESCALATION_CHOICE.stop,
          description: "Ends the run. The branch stays.",
        },
      ],
      data: {
        body: `${cut(status, STATUS_MAX_CHARS)}\n\n## What is open\n\n${openText(rounds)}`.trim(),
        round,
        reason,
      },
    });
  });

  const summarize = Effect.fn("Factory.summarize")(function* (
    name: string,
    job: Job,
    work: {
      readonly branch: string;
      readonly head: string;
      readonly range: FactoryCommitRange;
      readonly rounds: ReadonlyArray<FactoryRound>;
      readonly open: string | null;
    },
  ) {
    const { value } = yield* agent(name, {
      thread: { threadId: job.payload.homeThreadId },
      brief: summaryBrief({
        ...work,
        extra: job.payload.roles.planner.instructions,
        base: job.baseline.head,
      }),
    });
    return cut(value, SUMMARY_MAX_CHARS);
  });

  /** Ends the run with the work as it lies there. Nothing is committed or thrown away for it. */
  const acceptWork = Effect.fn("Factory.acceptWork")(function* (
    round: number,
    job: Job,
    rounds: ReadonlyArray<FactoryRound>,
    /** Above 1 when the round already had a summary. */
    summaryAttempt: number,
  ) {
    const { payload, baseline } = job;
    const look = Effect.fnUntraced(function* (attempt: number) {
      const now = yield* step(
        factoryStepName("accept", round, attempt),
        { returns: Check },
        checkWork(payload.homeThreadId, baseline),
      );
      const reviewed = lastReviewed(rounds)?.head;
      const notReviewed =
        now.head === baseline.head || now.head === reviewed
          ? []
          : [
              `No reviewer saw commit ${now.head}. ${reviewed === undefined ? "There was no review." : `The last review was of ${reviewed}.`}`,
            ];
      return {
        ...now,
        problems: [...rounds.slice(-1).flatMap(blockedProblem), ...now.problems, ...notReviewed],
      };
    });

    const before = yield* look(1);
    const summary = yield* summarize(factoryStepName("summary", round, summaryAttempt), job, {
      ...before,
      rounds,
      open: openText(rounds, before.problems),
    });
    // The summary was a turn in the same worktree, so the result says what is there after it.
    const now = yield* look(2);
    return {
      outcome: "accepted" as const,
      branch: now.branch,
      headCommit: now.head,
      rounds: round,
      summary,
      findings: lastReviewed(rounds)?.review?.findings ?? [],
      problems: now.problems,
    };
  });

  /** Rounds until the work passes, or until the user ends it. */
  const buildPlan = Effect.fn("Factory.buildPlan")(function* (job: Job) {
    const { payload, baseline } = job;
    const rounds: Array<FactoryRound> = [];
    const guidance: Array<string> = [];
    let implementer: { readonly thread: AgentThread; readonly branch: string } | null = null;
    let decidedAfter = 0;
    for (let round = 1; ; round++) {
      const work: Effect.Success<ReturnType<typeof runRound>> = yield* runRound(round, job, {
        rounds,
        implementer,
        guidance,
        decided: round > 1 && decidedAfter === round - 1,
      });
      implementer = work.implementer;
      rounds.push(work.ended);

      let reason: FactoryEscalationReason;
      if (passed(work.ended)) {
        const { head } = work.ended;
        const summary = yield* summarize(factoryStepName("summary", round), job, {
          branch: implementer.branch,
          head,
          range: work.range,
          rounds,
          open: null,
        });
        // Once more, as the summary was a turn in the same worktree.
        const left = yield* step(
          factoryStepName("verify", round, 2),
          { returns: Inspection },
          verifyReviewed(payload.homeThreadId, baseline, head),
        );
        if (left.problems.length === 0) {
          return {
            outcome: "passed" as const,
            branch: left.branch,
            headCommit: head,
            rounds: round,
            summary,
            findings: work.ended.review?.findings ?? [],
            problems: [],
          };
        }
        rounds[rounds.length - 1] = { ...work.ended, problems: left.problems };
        reason = "changed-after-review";
      } else if (work.ended.blocked !== null) {
        reason = "blocked";
      } else if (round - decidedAfter >= ROUNDS_PER_DECISION) {
        reason = "rounds-used-up";
      } else {
        continue;
      }

      const { choice, said } = yield* escalate(reason, round, job, rounds);
      if (choice === FACTORY_ESCALATION_CHOICE.stop) {
        return yield* stop(stopReason(`Stopped after round ${round}`, said));
      }
      if (choice === FACTORY_ESCALATION_CHOICE.accept) {
        return yield* acceptWork(round, job, rounds, reason === "changed-after-review" ? 2 : 1);
      }
      decidedAfter = round;
      guidance.unshift(cut(said, GUIDANCE_MAX_CHARS));
    }
  });

  return workflow(
    FACTORY_WORKFLOW_NAME,
    {
      version: FACTORY_WORKFLOW_VERSION,
      payload: FactoryRunPayload,
      returns: FactoryRunResult,
      asks: {
        [FACTORY_QUESTION_KIND.planApproval]: "Plan approval",
        [FACTORY_QUESTION_KIND.escalation]: "Work that did not pass",
      },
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

        return yield* buildPlan({ payload, short, plan, baseline });
      }),
  );
};
