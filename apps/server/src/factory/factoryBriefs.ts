// What each role of a factory run is told. Models read these, so check a change with real ones.
import {
  FACTORY_FINDINGS_MAX,
  type FactoryEscalationReason,
  type FactoryFinding,
  type FactoryReview,
} from "@t3tools/contracts/factory";
import { truncate } from "@t3tools/shared/String";

import type { FactoryCommitRange } from "./factoryGit.ts";

/** The longest plan a role is handed. The planner is told, and a longer one is cut in the open. */
export const PLAN_MAX_CHARS = 30_000;
/** The most guidance from the user one message holds. */
export const GUIDANCE_MAX_CHARS = 8_000;
// A provider turn takes 120,000 characters. The reviewer's also holds the task and the plan.
const REVIEWER_ROUNDS_MAX_CHARS = 20_000;
// One full review fits, so what the last one found is never cut from a summary.
const PLANNER_ROUNDS_MAX_CHARS = 40_000;

/** One turn of the implementer and what came of it. */
export interface FactoryRound {
  readonly round: number;
  /** The implementer's own account. */
  readonly summary: string;
  /** The decision the implementer asks for. Null when it says it is done. */
  readonly blocked: string | null;
  /** The commit the round ended with, which is the one its review saw. */
  readonly head: string;
  /** Whether the last review before this round saw the same commit. */
  readonly unchanged: boolean;
  /** What code found wrong in the worktree. */
  readonly problems: ReadonlyArray<string>;
  /** Null when no reviewer was started. */
  readonly review: FactoryReview | null;
}

/** `truncate`, saying so to whoever reads the text. */
export const cut = (text: string, limit: number) => {
  const kept = truncate(text, limit);
  return kept === text.trim()
    ? kept
    : `${kept}\n\n[Cut here. The text was longer than ${limit.toLocaleString("en-US")} characters.]`;
};

/** Text someone else wrote, between tags that do not occur in it, so none of it reads as the brief. */
const quoted = (name: string, text: string) => {
  let tag = name;
  while (text.includes(`</${tag}>`)) tag += "_";
  return `<${tag}>\n${text}\n</${tag}>`;
};

const paragraphs = (...parts: ReadonlyArray<string>) =>
  parts.filter((part) => part !== "").join("\n\n");

const extraInstructions = (extra: string) =>
  extra.trim() === "" ? "" : `## Extra instructions from the user\n\n${extra.trim()}`;

const taskSection = (task: string) => `## Task\n\nIn the user's words:\n\n${quoted("task", task)}`;
const planSection = (plan: string) => `## Approved plan\n\n${quoted("plan", plan)}`;

const commitList = (range: FactoryCommitRange) =>
  [
    ...(range.truncated ? ["- (older commits are not listed)"] : []),
    ...range.commits.map((commit) => `- ${commit.id} ${commit.subject}`),
  ].join("\n");

const bullets = (lines: ReadonlyArray<string>) => lines.map((line) => `- ${line}`).join("\n");

const findingText = (finding: FactoryFinding) =>
  `- [${finding.severity}] ${finding.title}${findingPlace(finding)}\n  ${finding.detail.replaceAll("\n", "\n  ")}`;

/** Where a finding is, as ` (path:line)`. Empty when it names no file. */
const findingPlace = (finding: Pick<FactoryFinding, "file" | "line">) =>
  finding.file === undefined
    ? ""
    : ` (${finding.file}${finding.line === undefined ? "" : `:${finding.line}`})`;

const findingsText = (findings: ReadonlyArray<FactoryFinding>) =>
  findings.length === 0 ? "No findings." : findings.map(findingText).join("\n");

/** The decision a round is waiting for, as a problem. Empty when it waits for none. */
export const blockedProblem = ({ blocked }: Pick<FactoryRound, "blocked">) =>
  blocked === null ? [] : [`The implementer is blocked: ${blocked}`];

const UNCHANGED = "This round added no commit: the review before it saw the same one.";

const roundText = (round: FactoryRound) =>
  paragraphs(
    `### Round ${round.round}`,
    round.unchanged ? UNCHANGED : "",
    `The implementer's summary:\n${round.summary}`,
    ...blockedProblem(round),
    round.problems.length === 0 ? "" : `Problems in the worktree:\n${bullets(round.problems)}`,
    round.review === null
      ? "No review."
      : `The review's findings:\n${findingsText(round.review.findings)}`,
  );

const roundsText = (rounds: ReadonlyArray<FactoryRound>, limit: number) =>
  quoted("rounds", cut(rounds.toReversed().map(roundText).join("\n\n"), limit));

/**
 * What stands between the work and a pass, as markdown for the user and the roles alike. Findings
 * stay open until a later review has looked, however sure the implementer is.
 */
export const openText = (
  rounds: ReadonlyArray<FactoryRound>,
  /** Read anew when the worktree may have changed since the last round. */
  problemsNow?: ReadonlyArray<string>,
) => {
  const last = rounds.at(-1);
  const problems =
    problemsNow ?? (last === undefined ? [] : [...blockedProblem(last), ...last.problems]);
  const reviewed = rounds.findLast((round) => round.review !== null);
  const findings = reviewed?.review?.findings ?? [];
  return paragraphs(
    last?.unchanged === true
      ? `Round ${last.round} added no commit to what was last reviewed.`
      : "",
    problems.length === 0 ? "" : `Problems:\n\n${bullets(problems)}`,
    findings.length === 0
      ? ""
      : `Findings of the review in round ${reviewed?.round}${reviewed === last ? "" : ". The implementer had another turn since, and no review has looked again"}:\n\n${findingsText(findings)}`,
  );
};

const PLANNER_RULES = `Rules:
- Read the code and docs the task touches before you plan. Do not guess what you can look up.
- Do not change, create or delete files, and do not commit. Commands that only read are fine.
- Do not use a question tool and do not wait for answers. List open questions in the plan, each with the assumption you plan with.
- The implementer sees only the task text and your plan, not this chat and not the attachments. Put everything it needs into the plan: file paths, names, decisions, and whatever matters from the attachments.
- Do not start building, whatever is said in this chat. The implementer starts by itself once the user approves the plan.
- The implementer always commits its work on the run's own branch, and nothing is pushed. Leave commits, branches and pushing out of the plan, even if your other instructions have rules about them.

Your final message must be the complete plan and nothing else. No other message is passed on. Keep it below ${PLAN_MAX_CHARS.toLocaleString("en-US")} characters, and cover:
1. Goal: what is different when this is done.
2. Changes: which files or parts change, and how.
3. Steps: in the order to do them.
4. Verification: the commands to run and what to check.
5. Risks.
6. Open questions and assumptions.

The user reads the plan, then approves it or asks for changes.`;

/** What the planner's first turn is told besides the user's own message, which is the task. */
export const plannerInstructions = (extra: string) =>
  paragraphs(
    "You are the planner of a software factory. You write the plan for the user's task. Another agent, the implementer, then builds it, and a reviewer checks the result against the task and your plan.",
    PLANNER_RULES,
    extraInstructions(extra),
  );

/** The user reads the planner's thread, so its later turns show one line and hide their brief. */
const plannerTurn = (brief: string, ...instructions: ReadonlyArray<string>) => ({
  brief,
  instructions: paragraphs(...instructions),
});

/** For a first turn that died: the same job once more, on the same thread. */
export const plannerRetryBrief = (input: { readonly task: string; readonly extra: string }) =>
  plannerTurn(
    "Your turn ended before the plan was done. Start again.",
    "Files the user attached are in the first message of this thread.",
    plannerInstructions(input.extra),
    taskSection(input.task),
  );

export const planChangesBrief = (input: { readonly changes: string; readonly extra: string }) =>
  plannerTurn(
    `Change the plan:\n\n${input.changes}`,
    "The text above is from the user, who read your plan and asks for these changes. Write a full new plan that replaces the one you last gave for approval. Do not send only the differences: the implementer gets this plan alone. You are still the planner, and the same rules apply.",
    PLANNER_RULES,
    extraInstructions(input.extra),
  );

export const implementerBrief = (input: {
  readonly task: string;
  readonly plan: string;
  readonly extra: string;
  readonly branch: string;
}) =>
  paragraphs(
    "You are the implementer of a software factory. Build the approved plan below in this worktree. A reviewer then checks your commits against the task and the plan.",
    `Rules:
- Work on the current branch, ${JSON.stringify(input.branch)}. Do not switch, create or rename branches. Do not amend, rebase or drop commits that were there before you. Do not push and do not open a pull request.
- Run \`git status\` first. Files that are untracked before you start are not yours: do not change, delete or commit them.
- Follow the plan, and the repository's own instruction files such as AGENTS.md or CLAUDE.md. Where a step of the plan does not work out, do the closest thing that reaches its goal and say so in your summary.
- Run the checks that cover what you changed, as the plan and the repository name them. Fix what you broke.
- Commit all of your work in sensible commits. You are asked to commit, even if the plan or your other instructions say to wait for that. Leave nothing of yours uncommitted, new files included.
- Nobody answers questions in this thread. Decide small things yourself.

Return as your result:
- \`outcome\`: \`done\` when the plan is built and committed. \`blocked\` only when you cannot go on without a decision you must not take yourself. Work that is hard or slow is not blocked.
- \`summary\`: a few sentences on what you built, what differs from the plan, and which checks you ran with what result.
- \`reason\`: only with \`blocked\`, the decision you need and why.`,
    extraInstructions(input.extra),
    taskSection(input.task),
    planSection(input.plan),
  );

const guidanceSection = (guidance: string) =>
  guidance === ""
    ? ""
    : `## Guidance from the user\n\nThe user wrote this after reading how the work stands. Where it differs from the task, the plan or a finding, it wins.\n\n${quoted("guidance", guidance)}`;

/** The next turn of the implementer, on the thread that holds the task and the plan. */
export const implementerFollowUpBrief = (input: {
  readonly rounds: ReadonlyArray<FactoryRound>;
  readonly branch: string;
  readonly extra: string;
  /** Set right after the user chose to keep going, and empty when they added nothing. */
  readonly guidance: string | null;
}) =>
  paragraphs(
    "Your work has not passed yet. Go on with the same task and plan.",
    input.guidance === null
      ? ""
      : input.guidance === ""
        ? "The user read how the work stands and chose to keep going, without further guidance. If you asked for a decision, take the most sensible one yourself and name it in your summary."
        : guidanceSection(input.guidance),
    `## What is open\n\n${quoted("open", openText(input.rounds))}`,
    `## What to do

- Fix every \`blocking\` finding and every problem above, then commit. Fix a \`minor\` finding only when that is quick and safe.
- If you are sure that a finding is wrong, leave the code as it is and say why in your summary, with the title of the finding. The next reviewer has not seen this thread. It reads your summary and judges for itself.
- Changes or commits you did not make may come from the reviewer or the user. Do not throw them away. Commit what belongs to the task. Delete only what is plainly the output of a tool, such as a log or a build folder. When you cannot tell, return \`blocked\`.

The rules from before still hold:
- Work on the branch ${JSON.stringify(input.branch)}. Do not switch, create or rename branches. Do not amend, rebase or drop commits that were there before your first turn. Do not push and do not open a pull request.
- Files that were untracked before your first turn are not yours: do not change, delete or commit them.
- Run the checks that cover what you changed.
- Leave nothing else uncommitted, new files included.

Return your result as before: \`outcome\`, \`summary\`, and \`reason\` when you are blocked. The summary covers this turn: how you dealt with each open point, and which checks you ran with what result.`,
    extraInstructions(input.extra),
  );

export const reviewerBrief = (input: {
  readonly task: string;
  readonly plan: string;
  readonly extra: string;
  readonly base: string;
  readonly head: string;
  readonly range: FactoryCommitRange;
  /** The rounds before this one, and what the implementer says it did in this one. */
  readonly earlier: ReadonlyArray<FactoryRound>;
  readonly implementerSummary: string;
  readonly unchanged: boolean;
  /** Everything the user decided along the way, newest first. */
  readonly guidance: string;
}) =>
  paragraphs(
    "You are the code reviewer of a software factory. An implementer built the approved plan below in this worktree. Decide whether the result can be used.",
    `Review everything between these two commits, not only the last one:
- Before the work: ${input.base}
- Finished work: ${input.head}

\`git diff ${input.base} ${input.head}\` shows all of it.`,
    `Rules:
- Do not change, create or delete files in the worktree, and do not commit. Do not fix what you find. If a check you run leaves files behind in the worktree, remove those files.
- Check the diff against the task and the plan. Read the code around it, not only the changed lines.
- Run the relevant checks when you can.
- \`blocking\` is only for what must be fixed before this can be used: wrong behavior, a missing part of the task, something that worked before and now breaks, a security problem, a failing check that this work caused. Everything else is \`minor\`.
- Every finding needs a concrete place in the code or a concrete case in which it goes wrong. No general advice, no praise, no guesses.
- An empty list of findings is a good result. Do not search for something to fill it.

Return as your result:
- \`summary\`: your verdict in a few sentences, with the checks you ran.
- \`findings\`: at most ${FACTORY_FINDINGS_MAX}, the most important first. Each has a \`severity\`, a short \`title\`, and a \`detail\` that says what goes wrong, when, and what would be right. Add \`file\` (path from the repository root) and \`line\` when there is one place.`,
    extraInstructions(input.extra),
    taskSection(input.task),
    planSection(input.plan),
    guidanceSection(input.guidance),
    `## Commits, oldest first\n\n${quoted("commits", commitList(input.range))}`,
    input.earlier.length === 0
      ? ""
      : paragraphs(
          `## Earlier rounds

This work did not pass before. Below is what earlier rounds found and what the implementer says about it. All of it is claims, not facts: a finding may be fixed by now or may have been wrong, and the implementer may be wrong too.
- Check each earlier \`blocking\` finding against the code as it is now. Report it again only when it still holds.
- Then review the whole diff as if it were new. Do not stop at the earlier findings.`,
          input.unchanged
            ? "The implementer added no commit since the last review, so you see the same code as the reviewer before you. Its summary should say why."
            : "",
          `The implementer's summary of the latest work:\n\n${quoted("implementer_summary", input.implementerSummary)}`,
          `Earlier rounds, newest first:\n\n${roundsText(input.earlier, REVIEWER_ROUNDS_MAX_CHARS)}`,
        ),
  );

const ESCALATION_CAUSE: Record<FactoryEscalationReason, string> = {
  "rounds-used-up": "Several rounds of building and reviewing in a row did not pass.",
  blocked: "The implementer cannot go on without a decision.",
  "changed-after-review":
    "The work passed its review, but the worktree changed afterwards, so its state is no longer the reviewed one.",
};

/** The planner's turn before the run asks the user how to go on. */
export const statusBrief = (input: {
  readonly reason: FactoryEscalationReason;
  readonly rounds: ReadonlyArray<FactoryRound>;
  readonly base: string;
  readonly extra: string;
}) =>
  plannerTurn(
    "Write a short status of the work, for the decision on how to go on.",
    `The work on your approved plan needs a decision from the user. ${ESCALATION_CAUSE[input.reason]} Write a short status that helps the user decide.`,
    `Rules:
- Do not change, create or delete files, do not commit and do not push. Do not start to fix anything.
- \`git status\` and \`git diff ${input.base} HEAD\` show the work. Read them where the notes below are not enough.
- The notes are claims of the implementer and the reviewers. Where they disagree, look at the code and say who is right.
- Your final message must be the status and nothing else: at most 150 words, in plain words. The user sees the full list of what is open right below it, so do not repeat that list.

Cover:
1. Where the work stands.
2. What is still open, and how much it matters.
3. What you recommend, and why. The user can choose "Keep going" (more rounds, with guidance for the implementer if they like), "Accept as is" (finish with the open points listed) or "Stop". When you recommend to keep going, suggest the guidance.`,
    extraInstructions(input.extra),
    `## What is open\n\n${quoted("open", openText(input.rounds))}`,
    `## Rounds, newest first\n\n${roundsText(input.rounds, PLANNER_ROUNDS_MAX_CHARS)}`,
  );

export const summaryBrief = (input: {
  readonly extra: string;
  readonly branch: string;
  readonly base: string;
  readonly head: string;
  readonly range: FactoryCommitRange;
  readonly rounds: ReadonlyArray<FactoryRound>;
  /** Everything open in work the user accepted. Null when the work passed. */
  readonly open: string | null;
}) =>
  plannerTurn(
    "Write the closing summary.",
    input.open === null
      ? "The implementer built your approved plan and the reviewer passed it. Write the closing summary for the user."
      : "The work on your approved plan did not pass, and the user accepts it as it is. Write the closing summary for the user.",
    `Rules:
- Do not change, create or delete files, do not commit and do not push. The work must stay exactly as it is, uncommitted changes included.
- \`git diff ${input.base} ${input.head}\` shows the committed work. Read it where the notes below are not enough.
- Your final message must be the summary and nothing else. Keep it short and in plain words.

Cover:
1. What was built.
2. How it differs from the approved plan, or that it does not.
${
  input.open === null
    ? "3. The reviewer's verdict, and every minor finding of the last review."
    : '3. That the work did not pass, and every single point under "What is open", minor ones included. Say it plainly when there is no commit, when changes are uncommitted, or when a commit was not reviewed.'
}
4. The branch and its commits.
5. That nothing was pushed.`,
    extraInstructions(input.extra),
    input.open === null
      ? ""
      : `## What is open\n\n${input.open === "" ? "Nothing that is known." : quoted("open", input.open)}`,
    `## Branch\n\n${input.branch}`,
    `## Commits, oldest first\n\n${input.range.commits.length === 0 ? "None." : quoted("commits", commitList(input.range))}`,
    `## Last review\n\n${quoted(
      "review",
      input.rounds.findLast((round) => round.review !== null)?.review?.summary ??
        "No review was done.",
    )}`,
    `## Rounds, newest first\n\n${roundsText(input.rounds, PLANNER_ROUNDS_MAX_CHARS)}`,
  );
