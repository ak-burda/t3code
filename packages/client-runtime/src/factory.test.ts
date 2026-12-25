import { MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { FACTORY_QUESTION_KIND, isFactoryHomeThreadId } from "@t3tools/contracts/factory";
import type { WorkflowQuestion, WorkflowRun, WorkflowStep } from "@t3tools/contracts/workflow";
import * as DateTime from "effect/DateTime";
import { expect, it } from "vite-plus/test";

import {
  factoryPlanInChat,
  factoryRoleAtWork,
  factoryRunState,
  factoryStartAttempt,
  findFactoryRun,
} from "./factory.ts";

it("keeps a factory start's ids until something in it changes", () => {
  let count = 0;
  const newId = () => `id-${++count}`;
  const first = factoryStartAttempt(undefined, "task", newId);
  expect(isFactoryHomeThreadId(first.homeThreadId)).toBe(true);
  expect(factoryStartAttempt(first, "task", newId)).toBe(first);

  const changed = factoryStartAttempt(first, "another task", newId);
  expect(changed.commandId).not.toBe(first.commandId);
  expect(changed.homeThreadId).not.toBe(first.homeThreadId);
  expect(changed.messageId).not.toBe(first.messageId);
});

const HOME = ThreadId.make("factory-home");
const run: WorkflowRun = {
  runId: "run-1",
  workflow: "t3-factory",
  version: 1,
  title: "Add a search box",
  status: "waiting",
  detail: null,
  result: null,
  pauses: 0,
  retired: false,
  resumesAt: null,
  parentRunId: null,
  parentStep: null,
  subject: {
    kind: "thread",
    key: HOME,
    address: { threadId: HOME },
    title: "Add a search box",
    url: null,
  },
  startedAt: "2026-12-25T10:00:00.000Z",
  updatedAt: "2026-12-25T10:20:00.000Z",
  endedAt: null,
};
const ended = { endedAt: "2026-12-25T10:20:00.000Z" };

const step = (
  name: string,
  status: WorkflowStep["status"] = "completed",
  threadId: string | null = null,
  result: WorkflowStep["result"] = null,
): WorkflowStep => ({
  name,
  kind: threadId === null ? "step" : "agent",
  status,
  attempts: 1,
  detail: null,
  threadId,
  environmentId: null,
  result,
  said: null,
  startedAt: run.startedAt,
  endedAt: status === "running" ? null : run.updatedAt,
});
const finding = { severity: "blocking", title: "Search ignores case", detail: "It should not." };
const planned = [
  step("plan/1", "completed", HOME, "The plan"),
  step("approve/1"),
  step("baseline/1"),
];
const firstRound = [
  ...planned,
  step("implement/1", "completed", "impl"),
  step("check/1"),
  step("review/1", "completed", "review-1", { summary: "Not yet.", findings: [finding] }),
  step("verify/1"),
];
const passed = {
  outcome: "passed",
  branch: "t3/search",
  headCommit: "abcdef0123456789",
  rounds: 2,
  summary: "Done.",
  findings: [],
  problems: [],
};
const question = (
  name: string,
  kind: string,
  data: Readonly<Record<string, string | number>>,
): WorkflowQuestion => ({
  runId: run.runId,
  name,
  kind,
  request: {
    title: "?",
    choices: ["Stop"],
    choiceDetails: [{ value: "Stop", description: "Ends the run." }],
    data,
  },
  askedAt: run.updatedAt,
  thread: null,
});
const approval = question("approve/1", FACTORY_QUESTION_KIND.planApproval, {
  body: "The plan",
  planNumber: 1,
});
const escalation = question("escalate/3", FACTORY_QUESTION_KIND.escalation, {
  body: "Stuck",
  round: 3,
  reason: "rounds-used-up",
});

interface Recorded {
  readonly run?: Partial<WorkflowRun>;
  readonly steps?: ReadonlyArray<WorkflowStep>;
  readonly questions?: ReadonlyArray<WorkflowQuestion>;
  readonly signal?: "permission" | "answer" | "usage-limit";
}
const stateOf = ({ run: changes = {}, steps = [], questions = [], signal }: Recorded) => {
  const recorded = { ...run, ...changes };
  return factoryRunState({
    workflowsOn: true,
    run: recorded,
    detail: { run: recorded, steps },
    questions,
    signal: signal ?? null,
    isNew: false,
  });
};
const pausedAt = (name: string, reason: string) => ({
  status: "paused" as const,
  detail: `${name}: ${reason}`,
});

it.each<[string, Recorded, object]>([
  ["starts", {}, { stage: "planning", phase: "plan", round: null }],
  ["plans", { steps: [step("plan/1", "running", HOME)] }, { stage: "planning", waitingRole: null }],
  [
    "waits for the approval",
    { steps: [step("plan/1"), step("approve/1", "running")], questions: [approval] },
    {
      stage: "approval",
      tone: "input",
      question: { name: "approve/1", kind: "plan-approval", data: { planNumber: 1 } },
    },
  ],
  [
    "was just answered",
    { steps: [step("plan/1"), step("approve/1", "running")] },
    { stage: "approval", question: null, label: "Continuing", tone: "working" },
  ],
  [
    "builds",
    { steps: [...planned, step("implement/1", "running", "impl")] },
    { stage: "building", round: 1, implementerThreadId: "impl", label: "Building, round 1" },
  ],
  [
    "is ahead of its detail in the live list",
    {
      run: {
        progress: {
          done: 7,
          failed: 0,
          step: { name: "check/2", kind: "step", status: "running", startedAt: run.startedAt },
        },
      },
      steps: [...firstRound, step("implement/2", "running", "impl")],
    },
    { stage: "checking", phase: "build", round: 2 },
  ],
  [
    "reviews again",
    {
      steps: [
        ...firstRound,
        step("implement/2", "completed", "impl"),
        step("check/2"),
        step("review/2", "running", "review-2"),
      ],
    },
    {
      stage: "reviewing",
      round: 2,
      implementerThreadId: "impl",
      reviews: [
        { round: 1, threadId: "review-1", findings: [finding] },
        { round: 2, threadId: "review-2", findings: null },
      ],
    },
  ],
  [
    "has a role that needs a permission",
    { steps: [...planned, step("implement/1", "running", "impl")], signal: "permission" },
    {
      stage: "building",
      tone: "input",
      label: "The implementer waits for your permission",
      waitingRole: { role: "implementer", threadId: "impl", for: "permission" },
    },
  ],
  [
    "writes the status",
    { steps: [...firstRound, step("status/1", "running", HOME)] },
    { stage: "status" },
  ],
  [
    "waits for a decision",
    { steps: [...firstRound, step("escalate/3", "running")], questions: [escalation] },
    {
      stage: "decision",
      reason: "The work has not passed after round 3.",
      question: { kind: "escalation", data: { reason: "rounds-used-up" } },
    },
  ],
  [
    "writes the summary",
    { steps: [...firstRound, step("summary/1", "running", HOME)] },
    { stage: "summary", phase: "done" },
  ],
  [
    "looks once more after the summary",
    { steps: [...firstRound, step("summary/1", "completed", HOME), step("verify/1/2", "running")] },
    { stage: "summary" },
  ],
  [
    "passed",
    { run: { ...ended, status: "completed", result: passed }, steps: firstRound },
    { stage: "passed", tone: "done", round: 2, result: { branch: "t3/search" } },
  ],
  [
    "was accepted",
    {
      run: { ...ended, status: "completed", result: { ...passed, outcome: "accepted" } },
      steps: firstRound,
    },
    { stage: "accepted" },
  ],
  [
    "has a result it cannot read",
    { run: { ...ended, status: "completed", result: "done" }, steps: firstRound },
    { stage: "unknown", endedAt: ended.endedAt },
  ],
  [
    "paused at a usage limit",
    {
      run: pausedAt("implement/1", "the agent's turn was cut short: failed: Limit until 3pm"),
      steps: [...planned, step("implement/1", "failed", "impl")],
      signal: "usage-limit",
    },
    {
      stage: "paused",
      phase: "build",
      reason: "The implementer reached a usage limit.",
      detail: "Limit until 3pm",
      resumable: true,
    },
  ],
  [
    "paused without a model",
    {
      run: pausedAt("review/1", 'the agent could not be started: Provider "x" is disabled'),
      steps: [...planned, step("review/1", "failed")],
    },
    {
      reason: "The code reviewer could not start. Check its model and provider.",
      detail: 'Provider "x" is disabled',
    },
  ],
  [
    "paused after a restart",
    {
      run: pausedAt("plan/1", "the agent's turn was stopped: cancelled"),
      steps: [step("plan/1", "failed", HOME)],
    },
    { reason: "The planner was cut off, for example by a restart of the server." },
  ],
  [
    "paused at a step of its own",
    {
      run: pausedAt("check/1", "not a repository"),
      steps: [...planned, step("check/1", "failed")],
    },
    { reason: "A step of the run failed.", detail: "not a repository", round: 1 },
  ],
  [
    "was stopped",
    { run: { ...ended, status: "stopped", detail: "The plan was not approved." } },
    { stage: "stopped", detail: "The plan was not approved." },
  ],
  [
    "was cancelled",
    { run: { ...ended, status: "cancelled" } },
    { stage: "cancelled", resumable: false },
  ],
  [
    "is of another version",
    { run: { version: 2 }, steps: firstRound },
    { stage: "unknown", tone: "quiet" },
  ],
  [
    "lost its version on the server",
    { run: { version: 2, retired: true }, steps: firstRound },
    { stage: "paused", resumable: false },
  ],
  ["is at a step it does not know", { steps: [step("deploy/1", "running")] }, { stage: "unknown" }],
  [
    "asks something it does not know",
    { questions: [{ ...approval, kind: "deploy" }] },
    { stage: "unknown", question: null },
  ],
])("reads a factory run that %s", (_, recorded, expected) => {
  expect(stateOf(recorded)).toMatchObject(expected);
});

it("tells what a home thread shows without a run it can read", () => {
  const input = {
    workflowsOn: true,
    run: null,
    detail: undefined,
    questions: [],
    signal: null,
    isNew: true,
  };
  expect(factoryRunState(input)?.stage).toBe("starting");
  expect(factoryRunState({ ...input, isNew: false })).toBeNull();
  expect(factoryRunState({ ...input, workflowsOn: false })?.stage).toBe("off");
  // The list holds only the start of a long result, so the card waits for the run itself.
  const listed = { ...run, ...ended, status: "completed", result: "{" } as const;
  expect(factoryRunState({ ...input, run: listed })).toBeNull();
});

it("finds the run about a home thread and the thread of the role at work", () => {
  const touched = { ...run, runId: "other", workflow: "nightly", startedAt: ended.endedAt };
  expect(findFactoryRun([touched, run], HOME)?.runId).toBe("run-1");
  expect(findFactoryRun([run], ThreadId.make("factory-other"))).toBeNull();
  expect(factoryRoleAtWork(run, firstRound)).toBeNull();
  expect(factoryRoleAtWork(run, [...planned, step("implement/1", "running", "impl")])).toEqual({
    role: "implementer",
    threadId: "impl",
  });
});

type ChatMessage = Parameters<typeof factoryPlanInChat>[1][number];
const chatMessage = (
  id: string,
  role: ChatMessage["role"],
  text: string,
  minute: number,
  runId = `turn-${id}`,
): ChatMessage => ({
  id: MessageId.make(id),
  role,
  text,
  runId: RunId.make(runId),
  createdAt: DateTime.makeUnsafe(Date.parse(run.startedAt) + minute * 60_000),
});
const task = chatMessage("task", "user", "Add a search box", 0, "turn-plan");
const plan = chatMessage("plan", "assistant", "The plan\n", 5, "turn-plan");
const longPlan = `# Plan\n${"A step. ".repeat(500)}`;

it.each<[string, string, ReadonlyArray<ChatMessage>, object]>([
  ["ends the chat", "The plan", [task, plan], { messageId: "plan", hasNewer: false }],
  [
    "was cut short in the question",
    `${longPlan.slice(0, 2_000)}...`,
    [task, { ...plan, text: longPlan }],
    { messageId: "plan", hasNewer: false },
  ],
  [
    "is followed by a chat with the planner",
    "The plan",
    [task, plan, chatMessage("more", "user", "Also a filter", 30)],
    { messageId: "plan", hasNewer: true },
  ],
  [
    "came while a message was in the queue",
    "The plan",
    [task, plan, chatMessage("queued", "user", "Also a filter", 6)],
    { messageId: "plan", hasNewer: true },
  ],
  [
    "is repeated by the planner later",
    "The plan",
    [task, plan, chatMessage("again", "assistant", "The plan", 30)],
    { messageId: "plan", hasNewer: true },
  ],
  [
    "is empty, after an earlier one",
    "The planner replied without a plan.",
    [task, plan, chatMessage("changes", "user", "Smaller", 10)],
    { messageId: null, hasNewer: false },
  ],
])("finds the plan of an approval in the chat when it %s", (_, body, messages, expected) => {
  expect(factoryPlanInChat({ askedAt: run.updatedAt, data: { body } }, messages)).toEqual(expected);
});
