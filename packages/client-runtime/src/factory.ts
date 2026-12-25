import { CommandId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  FACTORY_HOME_THREAD_PREFIX,
  FACTORY_QUESTION_KIND,
  FACTORY_WORKFLOW_NAME,
  FACTORY_WORKFLOW_VERSION,
  FactoryApprovalData,
  FactoryEscalationData,
  type FactoryFinding,
  FactoryReview,
  FactoryRunResult,
  type FactoryStep,
  readFactoryStepName,
} from "@t3tools/contracts/factory";
import type { FactoryRole } from "@t3tools/contracts/factorySettings";
import type { OrchestrationV2ConversationMessage } from "@t3tools/contracts/orchestrationV2";
import type { WorkflowQuestion, WorkflowRun, WorkflowRunDetail } from "@t3tools/contracts/workflow";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { M } from "gt-i18n";
import { mSource, msg, select } from "gt-i18n";

import type { EnvironmentThreadShell } from "./state/models.ts";
import {
  readWorkflowQuestion,
  workflowAnswer,
  type WorkflowQuestionChoice,
  workflowReferenceThreadId,
  type WorkflowRunTone,
} from "./workflows.ts";

export interface FactoryStartAttempt {
  /** Everything the user sends, as one comparable text. */
  readonly content: string;
  readonly commandId: CommandId;
  readonly homeThreadId: ThreadId;
  readonly messageId: MessageId;
}

/**
 * The ids to start a factory run with. An unchanged start that is sent again keeps them, so the
 * server completes the earlier one or answers with its run instead of making a second thread.
 */
export function factoryStartAttempt(
  previous: FactoryStartAttempt | undefined,
  content: string,
  newId: () => string,
): FactoryStartAttempt {
  if (previous?.content === content) return previous;
  return {
    content,
    commandId: CommandId.make(newId()),
    homeThreadId: ThreadId.make(`${FACTORY_HOME_THREAD_PREFIX}${newId()}`),
    messageId: MessageId.make(newId()),
  };
}

export type FactoryRunStage =
  /** The home thread is there, its run not yet. */
  | "starting"
  /** Workflows is off on the server, which then tells nothing of its runs. */
  | "off"
  | "planning"
  | "approval"
  | "building"
  | "checking"
  | "reviewing"
  /** The planner writes how the work stands, for the decision. */
  | "status"
  | "decision"
  | "summary"
  | "paused"
  | "passed"
  | "accepted"
  | "stopped"
  | "cancelled"
  /** Another version of the workflow, or a shape this client cannot read. */
  | "unknown";

export const FACTORY_PHASES = ["plan", "build", "review", "done"] as const;
export type FactoryPhase = (typeof FACTORY_PHASES)[number];

/** What waits for the user's answer. The answer goes to `runId` and `name`. */
export type FactoryRunQuestion = {
  readonly runId: string;
  readonly name: string;
  readonly askedAt: string;
  readonly title: string;
  readonly choices: ReadonlyArray<WorkflowQuestionChoice>;
} & (
  | {
      readonly kind: typeof FACTORY_QUESTION_KIND.planApproval;
      readonly data: FactoryApprovalData;
    }
  | {
      readonly kind: typeof FACTORY_QUESTION_KIND.escalation;
      readonly data: FactoryEscalationData;
    }
);

/** What a question was answered with, by this client or any other. */
export interface FactoryRunAnswer {
  readonly name: string;
  readonly choice: string;
  /** Null when no client session gave it. */
  readonly sessionId: string | null;
}

export interface FactoryRoleThread {
  readonly role: FactoryRole;
  /** The home thread for the planner. */
  readonly threadId: ThreadId;
}

export interface FactoryRunReview {
  readonly round: number;
  readonly threadId: ThreadId | null;
  /** Null until the reviewer is done. */
  readonly findings: ReadonlyArray<FactoryFinding> | null;
}

export interface FactoryRunState {
  /** Null while `starting` or `off`. */
  readonly runId: string | null;
  readonly stage: FactoryRunStage;
  /** How far the run is, or was when it paused or ended. */
  readonly phase: FactoryPhase;
  /** The stage in a few words. */
  readonly label: string;
  readonly tone: WorkflowRunTone;
  /** Why it waits, paused or ended, as one sentence. */
  readonly reason: string | null;
  /** The server's own words for it, which can be long. */
  readonly detail: string | null;
  /** Null before the first round. */
  readonly round: number | null;
  readonly startedAt: string | null;
  readonly endedAt: string | null;
  readonly implementerThreadId: ThreadId | null;
  /** One for each round that got as far as a review, oldest first. */
  readonly reviews: ReadonlyArray<FactoryRunReview>;
  /** The role that cannot go on before the user acts in its thread. */
  readonly waitingRole: (FactoryRoleThread & { readonly for: "permission" | "answer" }) | null;
  /** Null in `approval` and `decision` too, for the moment between an answer and the next step. */
  readonly question: FactoryRunQuestion | null;
  /** To the newest question that has one. */
  readonly lastAnswer: FactoryRunAnswer | null;
  /** Changes each time the run pauses. Null while it is not paused. */
  readonly pausedAt: string | null;
  /** Paused, and resuming runs the failed step again. */
  readonly resumable: boolean;
  /** When a paused run is resumed by itself. */
  readonly resumesAt: string | null;
  readonly result: FactoryRunResult | null;
}

/** The newest run of a home thread. Runs that only touched the thread are not about it. */
export function findFactoryRun(
  runs: ReadonlyArray<WorkflowRun>,
  homeThreadId: ThreadId,
): WorkflowRun | null {
  return runs
    .filter(
      ({ workflow, subject }) =>
        workflow === FACTORY_WORKFLOW_NAME &&
        subject !== undefined &&
        workflowReferenceThreadId(subject) === homeThreadId,
    )
    .reduce<WorkflowRun | null>(
      (newest, run) => (newest === null || run.startedAt > newest.startedAt ? run : newest),
      null,
    );
}

type FactoryRunSteps = WorkflowRunDetail["steps"];

const ROLE_OF_STAGE: Partial<Record<FactoryStep["stage"], FactoryRole>> = {
  plan: "planner",
  status: "planner",
  summary: "planner",
  implement: "implementer",
  review: "reviewer",
};

/** The step started last. The live list knows it before the run's detail is read again. */
const latestStep = (run: WorkflowRun, steps: FactoryRunSteps) =>
  run.progress?.step ?? steps.at(-1) ?? null;

/** Whose turn it is, or whose turn it was when the run paused. */
export function factoryRoleAtWork(
  run: WorkflowRun | null,
  steps: FactoryRunSteps,
): FactoryRoleThread | null {
  if (run === null || run.endedAt !== null) return null;
  const latest = latestStep(run, steps);
  if (latest === null || latest.status === "completed") return null;
  const role = ROLE_OF_STAGE[readFactoryStepName(latest.name)?.stage ?? "baseline"];
  const threadId = steps.find((step) => step.name === latest.name)?.threadId;
  return role === undefined || threadId == null
    ? null
    : { role, threadId: ThreadId.make(threadId) };
}

export type FactoryThreadSignal = "permission" | "answer" | "usage-limit";

/** What a role's thread says that its run does not: the run only knows that the role is at work. */
export function factoryThreadSignal(
  shell: Pick<
    EnvironmentThreadShell,
    "hasPendingApprovals" | "hasPendingUserInput" | "runtime"
  > | null,
): FactoryThreadSignal | null {
  if (shell === null) return null;
  if (shell.hasPendingApprovals) return "permission";
  if (shell.hasPendingUserInput) return "answer";
  return shell.runtime?.status === "failed" && shell.runtime.lastErrorClass === "usage_limit"
    ? "usage-limit"
    : null;
}

const decodeApproval = Schema.decodeUnknownOption(FactoryApprovalData);
const decodeEscalation = Schema.decodeUnknownOption(FactoryEscalationData);
const decodeReview = Schema.decodeUnknownOption(FactoryReview);
const decodeResult = Schema.decodeUnknownOption(FactoryRunResult);

function readQuestion(question: WorkflowQuestion): FactoryRunQuestion | null {
  const { request } = question;
  const data =
    typeof request === "object" && request !== null && "data" in request ? request.data : undefined;
  const { title, choices } = readWorkflowQuestion(question);
  const { runId, name, askedAt } = question;
  const base = { runId, name, askedAt, title, choices };
  if (question.kind === FACTORY_QUESTION_KIND.planApproval) {
    return Option.getOrNull(
      Option.map(decodeApproval(data), (data) => ({
        ...base,
        kind: FACTORY_QUESTION_KIND.planApproval,
        data,
      })),
    );
  }
  if (question.kind === FACTORY_QUESTION_KIND.escalation) {
    return Option.getOrNull(
      Option.map(decodeEscalation(data), (data) => ({
        ...base,
        kind: FACTORY_QUESTION_KIND.escalation,
        data,
      })),
    );
  }
  return null;
}

function readReviews(steps: FactoryRunSteps): ReadonlyArray<FactoryRunReview> {
  return steps.flatMap(({ name, threadId, status, result }) => {
    const step = readFactoryStepName(name);
    if (step?.stage !== "review") return [];
    const review = status === "completed" ? Option.getOrNull(decodeReview(result)) : null;
    return [
      {
        round: step.number,
        threadId: threadId === null ? null : ThreadId.make(threadId),
        findings: review?.findings ?? null,
      },
    ];
  });
}

function readLastAnswer(steps: FactoryRunSteps): FactoryRunAnswer | null {
  for (const { name, result } of [...steps].reverse()) {
    const stage = readFactoryStepName(name)?.stage;
    const answer = stage === "approve" || stage === "escalate" ? workflowAnswer(result) : null;
    if (answer !== null) {
      return { name, choice: answer.choice, sessionId: answer.answeredBySession };
    }
  }
  return null;
}

interface StageView {
  readonly stage: FactoryRunStage;
  readonly phase: FactoryPhase;
}

/** What a run does at a step. `verify` comes after a review, and once more after the summary. */
function stageOfStep({ stage, attempt }: FactoryStep): StageView {
  switch (stage) {
    case "plan":
      return { stage: "planning", phase: "plan" };
    case "approve":
      return { stage: "approval", phase: "plan" };
    case "baseline":
    case "implement":
      return { stage: "building", phase: "build" };
    case "check":
      return { stage: "checking", phase: "build" };
    case "review":
      return { stage: "reviewing", phase: "review" };
    case "verify":
      return attempt === 1
        ? { stage: "reviewing", phase: "review" }
        : { stage: "summary", phase: "done" };
    case "status":
      return { stage: "status", phase: "review" };
    case "escalate":
      return { stage: "decision", phase: "review" };
    case "accept":
    case "summary":
      return { stage: "summary", phase: "done" };
  }
}

function stageLabel(stage: FactoryRunStage, round: number | null, resolve: M): string {
  switch (stage) {
    case "starting":
      return resolve(msg({ context: "state of a Factory run" })`Starting`);
    case "off":
      return resolve(msg("Workflows are off"));
    case "planning":
      return resolve(msg({ context: "state of a Factory run" })`Planning`);
    case "approval":
      return resolve(msg("Waiting for your approval"));
    case "building":
      return resolve(msg({ context: "state of a Factory run" })`Building, round ${{ round }}`);
    case "checking":
      return resolve(
        msg({ context: "state of a Factory run" })`Checking the commits, round ${{ round }}`,
      );
    case "reviewing":
      return resolve(msg({ context: "state of a Factory run" })`Reviewing, round ${{ round }}`);
    case "status":
      return resolve(msg("The planner writes how the work stands"));
    case "decision":
      return resolve(msg("Needs your decision"));
    case "summary":
      return resolve(msg("Writing the summary"));
    case "paused":
      return resolve(msg({ context: "state of a Factory run" })`Paused`);
    case "passed":
      return resolve(msg("Finished, the review passed"));
    case "accepted":
      return resolve(msg("Finished, accepted as it is"));
    case "stopped":
      return resolve(msg({ context: "state of a Factory run" })`Stopped`);
    case "cancelled":
      return resolve(msg({ context: "state of a Factory run" })`Cancelled`);
    case "unknown":
      return resolve(msg("This run cannot be shown here"));
  }
}

function toneOf(stage: FactoryRunStage): WorkflowRunTone {
  switch (stage) {
    case "approval":
    case "decision":
      return "input";
    case "paused":
      return "failed";
    case "passed":
    case "accepted":
      return "done";
    case "off":
    case "stopped":
    case "cancelled":
    case "unknown":
      return "quiet";
    default:
      return "working";
  }
}

const waitingRoleLabel = (role: FactoryRole, signal: "permission" | "answer", resolve: M) =>
  signal === "permission"
    ? resolve(
        msg`${select(
          { role },
          {
            planner: "The planner waits for your permission",
            implementer: "The implementer waits for your permission",
            reviewer: "The code reviewer waits for your permission",
          },
        )}`,
      )
    : resolve(
        msg`${select(
          { role },
          {
            planner: "The planner asks you something",
            implementer: "The implementer asks you something",
            reviewer: "The code reviewer asks you something",
          },
        )}`,
      );

function decisionReason({ reason, round }: FactoryEscalationData, resolve: M): string {
  switch (reason) {
    case "rounds-used-up":
      return resolve(msg`The work has not passed after round ${{ round }}.`);
    case "blocked":
      return resolve(msg("The implementer is blocked."));
    case "changed-after-review":
      return resolve(msg("The worktree changed after the review."));
  }
}

const NOT_STARTED = "the agent could not be started: ";
const CUT_SHORT = "the agent's turn was cut short: ";
const STOPPED = "the agent's turn was stopped: ";
const NO_RESULT = /^the agent did not return a result|^the agent's result did not fit/;

/**
 * Why a run is paused. The engine keeps only its own sentence, so the ones it writes for an agent
 * are told apart by how they begin. Any other is shown as it is.
 */
function pauseReason(
  said: string,
  role: FactoryRole | null,
  signal: FactoryThreadSignal | null,
  resolve: M,
): Pick<FactoryRunState, "reason" | "detail"> {
  if (role === null) {
    return { reason: resolve(msg("A step of the run failed.")), detail: said || null };
  }
  if (signal === "usage-limit") {
    return {
      reason: resolve(
        msg`${select(
          { role },
          {
            planner: "The planner reached a usage limit.",
            implementer: "The implementer reached a usage limit.",
            reviewer: "The code reviewer reached a usage limit.",
          },
        )}`,
      ),
      detail: said.startsWith(CUT_SHORT)
        ? said.slice(CUT_SHORT.length).replace(/^failed: /, "")
        : null,
    };
  }
  if (said.startsWith(NOT_STARTED)) {
    return {
      reason: resolve(
        msg`${select(
          { role },
          {
            planner: "The planner could not start. Check its model and provider.",
            implementer: "The implementer could not start. Check its model and provider.",
            reviewer: "The code reviewer could not start. Check its model and provider.",
          },
        )}`,
      ),
      detail: said.slice(NOT_STARTED.length),
    };
  }
  if (said.startsWith(STOPPED)) {
    // A restart that a turn does not survive cancels it, and a person who stops it interrupts it.
    return said.startsWith(`${STOPPED}cancelled`)
      ? {
          reason: resolve(
            msg`${select(
              { role },
              {
                planner: "The planner was cut off, for example by a restart of the server.",
                implementer: "The implementer was cut off, for example by a restart of the server.",
                reviewer: "The code reviewer was cut off, for example by a restart of the server.",
              },
            )}`,
          ),
          detail: null,
        }
      : {
          reason: resolve(
            msg`${select(
              { role },
              {
                planner: "The planner was stopped.",
                implementer: "The implementer was stopped.",
                reviewer: "The code reviewer was stopped.",
              },
            )}`,
          ),
          detail: null,
        };
  }
  if (NO_RESULT.test(said)) {
    return {
      reason: resolve(
        msg`${select(
          { role },
          {
            planner: "The planner ended without a result.",
            implementer: "The implementer ended without a result.",
            reviewer: "The code reviewer ended without a result.",
          },
        )}`,
      ),
      detail: said,
    };
  }
  return {
    reason: resolve(
      msg`${select(
        { role },
        {
          planner: "The planner failed.",
          implementer: "The implementer failed.",
          reviewer: "The code reviewer failed.",
        },
      )}`,
    ),
    detail: said.startsWith(CUT_SHORT)
      ? said.slice(CUT_SHORT.length).replace(/^failed: /, "")
      : said || null,
  };
}

const NO_RUN = {
  runId: null,
  phase: "plan",
  detail: null,
  round: null,
  startedAt: null,
  endedAt: null,
  implementerThreadId: null,
  reviews: [],
  waitingRole: null,
  question: null,
  lastAnswer: null,
  pausedAt: null,
  resumable: false,
  resumesAt: null,
  result: null,
} as const satisfies Partial<FactoryRunState>;

/**
 * What a home thread shows of its run. Null when there is nothing to show: no run, or a finished
 * one whose result is still loading.
 */
export function factoryRunState(
  input: {
    readonly workflowsOn: boolean;
    /** From the live list, or else read on its own. */
    readonly run: WorkflowRun | null;
    /** Undefined while it loads, null when it could not be read. */
    readonly detail: Pick<WorkflowRunDetail, "run" | "steps"> | null | undefined;
    readonly questions: ReadonlyArray<WorkflowQuestion>;
    /** Of the thread that `factoryRoleAtWork` names. */
    readonly signal: FactoryThreadSignal | null;
    /** Without a run: the thread is new enough for its run to be on the way. */
    readonly isNew: boolean;
  },
  resolve: M = mSource,
): FactoryRunState | null {
  const { run, detail, signal } = input;
  if (!input.workflowsOn) {
    return {
      ...NO_RUN,
      stage: "off",
      label: stageLabel("off", null, resolve),
      tone: toneOf("off"),
      reason: resolve(
        msg(
          "Turn it on in Settings → Labs to see this run, or to let it go on if it has not ended.",
        ),
      ),
    };
  }
  if (run === null) {
    if (!input.isNew) return null;
    return {
      ...NO_RUN,
      stage: "starting",
      label: stageLabel("starting", null, resolve),
      tone: toneOf("starting"),
      reason: null,
    };
  }

  const steps = detail?.steps ?? [];
  const latest = latestStep(run, steps);
  const step = latest === null ? null : readFactoryStepName(latest.name);
  const at: StageView = step === null ? { stage: "planning", phase: "plan" } : stageOfStep(step);
  const round =
    step === null || step.stage === "plan" || step.stage === "approve" ? null : step.number;
  const implementer = steps.findLast(
    ({ name, threadId }) => readFactoryStepName(name)?.stage === "implement" && threadId !== null,
  )?.threadId;
  const base = {
    ...NO_RUN,
    runId: run.runId,
    phase: at.phase,
    round,
    startedAt: run.startedAt,
    endedAt: run.endedAt,
    implementerThreadId: implementer == null ? null : ThreadId.make(implementer),
    reviews: readReviews(steps),
    lastAnswer: readLastAnswer(steps),
  };
  const view = (stage: FactoryRunStage, more: Partial<FactoryRunState> = {}): FactoryRunState => ({
    ...base,
    stage,
    label: stageLabel(stage, round, resolve),
    tone: toneOf(stage),
    reason: null,
    ...more,
  });

  if (run.retired) {
    return view("paused", {
      reason: resolve(msg("It cannot go on until the server has its version of Factory again.")),
    });
  }
  if (run.version !== FACTORY_WORKFLOW_VERSION || (latest !== null && step === null)) {
    return view("unknown", {
      reason: resolve(msg("It is from another version of Factory. Open it in Workflows.")),
    });
  }
  const unreadable = () =>
    view("unknown", { reason: resolve(msg("Open it in Workflows to see where it is.")) });

  switch (run.status) {
    case "completed": {
      // The list cuts a long result short.
      const decoded = decodeResult(detail?.run.result ?? run.result);
      if (Option.isNone(decoded)) return detail === undefined ? null : unreadable();
      const result = decoded.value;
      return view(result.outcome, { phase: "done", round: result.rounds, result });
    }
    case "stopped":
    case "skipped":
      return view("stopped", { detail: run.detail });
    case "cancelled":
      return view("cancelled", { detail: run.detail });
    case "paused": {
      const said = run.detail?.trim() ?? "";
      const role = step === null ? null : (ROLE_OF_STAGE[step.stage] ?? null);
      return view("paused", {
        // The run names the step before the reason.
        ...pauseReason(
          latest !== null && said.startsWith(`${latest.name}: `)
            ? said.slice(latest.name.length + 2)
            : said,
          role,
          signal,
          resolve,
        ),
        resumable: true,
        pausedAt: run.updatedAt,
        resumesAt: run.resumesAt,
      });
    }
    case "running":
    case "waiting": {
      const asked = input.questions.find((question) => question.runId === run.runId);
      if (asked !== undefined) {
        const question = readQuestion(asked);
        if (question === null) return unreadable();
        return question.kind === FACTORY_QUESTION_KIND.planApproval
          ? view("approval", { question, reason: resolve(msg("The plan is in the chat.")) })
          : view("decision", { question, reason: decisionReason(question.data, resolve) });
      }
      if (at.stage === "approval" || at.stage === "decision") {
        return view(at.stage, {
          label: resolve(msg({ context: "state of a Factory run" })`Continuing`),
          tone: "working",
        });
      }
      const atWork = factoryRoleAtWork(run, steps);
      if (atWork === null || (signal !== "permission" && signal !== "answer")) {
        return view(at.stage);
      }
      return view(at.stage, {
        label: waitingRoleLabel(atWork.role, signal, resolve),
        tone: "input",
        waitingRole: { ...atWork, for: signal },
      });
    }
  }
}

// The question holds a long plan cut short, so its message is told by how it begins.
const PLAN_START_CHARS = 1_000;

/** Where the plan of an approval question is in its home thread, and whether anything follows it. */
export function factoryPlanInChat(
  question: { readonly askedAt: string; readonly data: Pick<FactoryApprovalData, "body"> },
  messages: ReadonlyArray<
    Pick<
      OrchestrationV2ConversationMessage,
      "id" | "role" | "text" | "runId" | "createdAt" | "notification"
    >
  >,
): {
  /** Null when the message is not loaded. */
  readonly messageId: MessageId | null;
  readonly hasNewer: boolean;
} {
  const askedAt = Date.parse(question.askedAt);
  const start = question.data.body.slice(0, PLAN_START_CHARS);
  const plan = messages.findLast(
    ({ role, text, createdAt }) =>
      role === "assistant" &&
      DateTime.toEpochMillis(createdAt) <= askedAt &&
      text.trim().slice(0, PLAN_START_CHARS) === start,
  );
  const since = plan === undefined ? askedAt : DateTime.toEpochMillis(plan.createdAt);
  return {
    messageId: plan?.id ?? null,
    hasNewer: messages.some(
      (message) =>
        message.role !== "system" &&
        message.notification === undefined &&
        message.text.trim() !== "" &&
        DateTime.toEpochMillis(message.createdAt) > since &&
        (message.role === "user" || message.runId !== plan?.runId),
    ),
  };
}
