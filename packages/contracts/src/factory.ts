import * as Schema from "effect/Schema";

import {
  CommandId,
  GitRefName,
  MessageId,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ChatAttachment } from "./chatAttachment.ts";
import { OrchestrationMessageContext } from "./composerContext.ts";
import { ModelSelection } from "./modelSelection.ts";
import { OrchestrationV2CreationSource, ThreadGroup } from "./orchestrationV2.ts";
import { RuntimeMode } from "./providerPolicy.ts";

export const FACTORY_WORKFLOW_NAME = "t3-factory";
export const FACTORY_WORKFLOW_VERSION = 1;

/** Marks a home thread, so a client knows one from its id alone, before any run is loaded. */
export const FACTORY_HOME_THREAD_PREFIX = "factory-";
export const isFactoryHomeThreadId = (threadId: string): boolean =>
  threadId.startsWith(FACTORY_HOME_THREAD_PREFIX) &&
  threadId.length > FACTORY_HOME_THREAD_PREFIX.length;

/**
 * Whether a thread goes when `home` is deleted: the implementer or a reviewer in its worktree,
 * which cannot be removed while a thread is left in it. The server decides, and clients foresee it.
 */
export const isRoleThreadOfFactoryHome = (
  home: { readonly id: string; readonly worktreePath: string | null },
  thread: {
    readonly worktreePath?: string | null;
    readonly workflowRun?: { readonly workflow: string } | null | undefined;
  },
): boolean =>
  isFactoryHomeThreadId(home.id) &&
  home.worktreePath !== null &&
  thread.worktreePath === home.worktreePath &&
  thread.workflowRun?.workflow === FACTORY_WORKFLOW_NAME;

// Together these keep the longest message to a role below what a provider turn accepts.
export const FACTORY_TASK_MAX_CHARS = 30_000;
export const FACTORY_ROLE_INSTRUCTIONS_MAX_CHARS = 8_000;
export const FACTORY_FINDINGS_MAX = 20;
const RESULT_TEXT_MAX_CHARS = 4_000;

export const FactoryRole = Schema.Literals(["planner", "implementer", "reviewer"]);
export type FactoryRole = typeof FactoryRole.Type;

export const FactoryRoleSettings = Schema.Struct({
  model: ModelSelection,
  /** Added after the role's built-in brief. Empty for none. */
  instructions: Schema.String.check(Schema.isMaxLength(FACTORY_ROLE_INSTRUCTIONS_MAX_CHARS)),
});
export type FactoryRoleSettings = typeof FactoryRoleSettings.Type;

export const FactoryRunPayload = Schema.Struct({
  // The workflow can also be started by name, and must not take over an ordinary thread then.
  homeThreadId: ThreadId.check(Schema.makeFilter(isFactoryHomeThreadId)),
  /** The planner's first turn, which the launch of the home thread started. */
  plannerRunId: RunId,
  projectId: ProjectId,
  /** As the user typed it. */
  task: Schema.String.check(Schema.isMaxLength(FACTORY_TASK_MAX_CHARS)),
  runtimeMode: RuntimeMode,
  roles: Schema.Struct({
    planner: FactoryRoleSettings,
    implementer: FactoryRoleSettings,
    reviewer: FactoryRoleSettings,
  }),
});
export type FactoryRunPayload = typeof FactoryRunPayload.Type;

/** A normal launch into a new worktree, with a model for each role in place of the one model. */
export const FactoryStartInput = Schema.Struct({
  /** A repeat with the same id gives the same thread and the same run. */
  commandId: CommandId,
  creationSource: Schema.optional(OrchestrationV2CreationSource),
  /** Made by the client. Starts with `FACTORY_HOME_THREAD_PREFIX`. */
  homeThreadId: ThreadId,
  projectId: ProjectId,
  title: TrimmedNonEmptyString,
  generateTitle: Schema.optional(Schema.Boolean),
  runtimeMode: RuntimeMode,
  workspaceStrategy: Schema.Struct({
    type: Schema.Literal("worktree"),
    baseRef: Schema.optionalKey(GitRefName),
    branch: Schema.optional(GitRefName),
    startFromOrigin: Schema.optional(Schema.Boolean),
  }),
  /** Ignored while Thread groups is off. */
  group: Schema.optional(ThreadGroup),
  message: Schema.Struct({
    messageId: MessageId,
    text: Schema.String,
    context: Schema.optional(OrchestrationMessageContext),
    attachments: Schema.Array(ChatAttachment),
  }),
  /** Models for this run only. A role left out gets the project's model for new threads. */
  models: Schema.Struct({
    planner: Schema.optional(ModelSelection),
    implementer: Schema.optional(ModelSelection),
    reviewer: Schema.optional(ModelSelection),
  }),
});
export type FactoryStartInput = typeof FactoryStartInput.Type;

export const FactoryStartResult = Schema.Struct({
  homeThreadId: ThreadId,
  runId: Schema.String,
  /** The task message's commit sequence, as a normal launch returns it. */
  sequence: Schema.optionalKey(NonNegativeInt),
});
export type FactoryStartResult = typeof FactoryStartResult.Type;

/** Nothing was created. The message says what to change. */
export class FactoryStartRefusedError extends Schema.TaggedError<FactoryStartRefusedError>()(
  "FactoryStartRefusedError",
  { message: Schema.String },
) {}

/** The home thread may exist without its run. Repeating the same start completes it. */
export class FactoryStartError extends Schema.TaggedError<FactoryStartError>()(
  "FactoryStartError",
  { message: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {}

const ResultText = Schema.String.check(Schema.isMaxLength(RESULT_TEXT_MAX_CHARS));

/** What the implementer returns. */
export const FactoryImplementation = Schema.Union([
  Schema.Struct({ outcome: Schema.Literal("done"), summary: ResultText }),
  Schema.Struct({ outcome: Schema.Literal("blocked"), summary: ResultText, reason: ResultText }),
]);
export type FactoryImplementation = typeof FactoryImplementation.Type;

export const FactoryFinding = Schema.Struct({
  /** Only a blocking finding fails the round. */
  severity: Schema.Literals(["blocking", "minor"]),
  title: Schema.String.check(Schema.isMaxLength(200)),
  detail: Schema.String.check(Schema.isMaxLength(1_200)),
  file: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(300))),
  line: Schema.optionalKey(PositiveInt),
});
export type FactoryFinding = typeof FactoryFinding.Type;

/** What the reviewer returns. */
export const FactoryReview = Schema.Struct({
  summary: ResultText,
  findings: Schema.Array(FactoryFinding).check(Schema.isMaxLength(FACTORY_FINDINGS_MAX)),
});
export type FactoryReview = typeof FactoryReview.Type;

export const FactoryRunResult = Schema.Struct({
  /** `accepted` when the user ended the run with work that had not passed. */
  outcome: Schema.Literals(["passed", "accepted"]),
  /** The branch the work belongs on. */
  branch: Schema.String,
  headCommit: Schema.String,
  /** All of the run's rounds, across every "Keep going". */
  rounds: PositiveInt,
  /** The planner's closing message. */
  summary: Schema.String,
  /** What the last review left open. */
  findings: Schema.Array(FactoryFinding),
  /**
   * What else is open in accepted work, each in a sentence: no commit, uncommitted files, a commit
   * no reviewer saw, what the implementer is blocked on. Empty when the run passed.
   */
  problems: Schema.Array(Schema.String),
});
export type FactoryRunResult = typeof FactoryRunResult.Type;

/** The kinds of question a run asks, as `WorkflowQuestion.kind` has them. */
export const FACTORY_QUESTION_KIND = {
  planApproval: "plan-approval",
  escalation: "escalation",
} as const;

/** The Workflows screens show these values on their buttons, so they read as labels. */
export const FACTORY_APPROVAL_CHOICE = {
  approve: "Approve",
  requestChanges: "Request changes",
  stop: "Stop",
} as const;

/** `data` in the request of a plan approval question. */
export const FactoryApprovalData = Schema.Struct({
  /** The plan as markdown, under the name the Workflows screens show as a question's text. */
  body: Schema.String,
  /** 1 for the first plan, and one more each time changes were requested. */
  planNumber: PositiveInt,
});
export type FactoryApprovalData = typeof FactoryApprovalData.Type;

export const FACTORY_ESCALATION_CHOICE = {
  keepGoing: "Keep going",
  accept: "Accept as is",
  stop: "Stop",
} as const;

export const FactoryEscalationReason = Schema.Literals([
  /** Three rounds in a row did not pass. */
  "rounds-used-up",
  /** The implementer needs a decision. */
  "blocked",
  /** The work passed, then the worktree changed while the summary was written. */
  "changed-after-review",
]);
export type FactoryEscalationReason = typeof FactoryEscalationReason.Type;

/** `data` in the request of an escalation question. */
export const FactoryEscalationData = Schema.Struct({
  /** The planner's status, then what is open, as markdown. */
  body: Schema.String,
  /** The run's last round so far. */
  round: PositiveInt,
  reason: FactoryEscalationReason,
});
export type FactoryEscalationData = typeof FactoryEscalationData.Type;

export const FactoryStage = Schema.Literals([
  "plan",
  "approve",
  "baseline",
  "implement",
  "check",
  "review",
  "verify",
  "status",
  "escalate",
  "accept",
  "summary",
]);
export type FactoryStage = typeof FactoryStage.Type;

export interface FactoryStep {
  readonly stage: FactoryStage;
  /** The plan for `plan` and `approve`, the round for the rest. */
  readonly number: number;
  /** Above 1 when the same question was asked, or the same round looked at or summed up, once more. */
  readonly attempt: number;
}

/** The name of a run's step: `review/2`, or `approve/1/3` for the third asking. */
export const factoryStepName = (stage: FactoryStage, number = 1, attempt = 1): string =>
  attempt === 1 ? `${stage}/${number}` : `${stage}/${number}/${attempt}`;

const STEP_NAME = /^([a-z]+)\/([1-9]\d*)(?:\/([1-9]\d*))?$/;
const isStage = Schema.is(FactoryStage);

/** Reads a name `factoryStepName` made. Null for a step that has another, such as the run's title. */
export function readFactoryStepName(name: string): FactoryStep | null {
  const [, stage, number, attempt = "1"] = STEP_NAME.exec(name) ?? [];
  return isStage(stage) ? { stage, number: Number(number), attempt: Number(attempt) } : null;
}
