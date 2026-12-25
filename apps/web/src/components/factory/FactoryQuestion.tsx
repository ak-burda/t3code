import { RegistryContext, useAtom, useAtomValue } from "@effect/atom-react";
import {
  factoryPlanInChat,
  type FactoryRunAnswer,
  type FactoryRunQuestion,
} from "@t3tools/client-runtime/factory";
import {
  atomCommandFailureMessage,
  isAtomCommandInterrupted,
} from "@t3tools/client-runtime/state/runtime";
import type { ThreadStructure } from "@t3tools/client-runtime/state/shell";
import {
  isOwnWorkflowAnswer,
  type WorkflowQuestionChoice,
} from "@t3tools/client-runtime/workflows";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  FACTORY_APPROVAL_CHOICE,
  FACTORY_ESCALATION_CHOICE,
  FACTORY_QUESTION_KIND,
} from "@t3tools/contracts/factory";
import { useNavigate } from "@tanstack/react-router";
import * as Atom from "effect/reactivity/Atom";
import { type Msg, msg, T, useGT, useMessages, Var } from "gt-react";
import { ArrowUpRightIcon, ChevronDownIcon } from "lucide-react";
import { type KeyboardEvent, useContext, useState } from "react";

import { requestConfirmDialog } from "../../confirmDialog";
import { openAssistantCitation } from "../../lib/assistantCitationNavigation";
import { cn } from "../../lib/utils";
import { useThreadStructureValue } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentSessionId } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { textDirection } from "../../textDirection";
import ChatMarkdown from "../ChatMarkdown";
import { ComposerBanner } from "../chat/ComposerBanner";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";
import { keepFocusInCard } from "./keepFocusInCard";

interface FactoryAnswer {
  /** The question it is for. The next one of the run starts empty. */
  readonly question: string;
  readonly text: string;
  readonly writing: boolean;
  /** The choice on its way. Kept once it arrived, as the question stays open for a moment. */
  readonly sending: string | null;
  readonly error: string | null;
}

const NO_ANSWER = { text: "", writing: false, sending: null, error: null };

/** By run. Kept outside the card, which goes when another thread is opened. */
const answersAtom = Atom.make<ReadonlyMap<string, FactoryAnswer>>(new Map()).pipe(
  Atom.keepAlive,
  Atom.withLabel("factory:answers"),
);
const answerKey = (environmentId: EnvironmentId, runId: string) =>
  JSON.stringify([environmentId, runId]);

const CHOICE_LABEL: ReadonlyMap<string, string | Msg> = new Map([
  [
    FACTORY_APPROVAL_CHOICE.approve,
    msg({ context: "button, accepts the plan of a Factory run" })`Approve`,
  ],
  [FACTORY_APPROVAL_CHOICE.requestChanges, msg("Request changes")],
  [FACTORY_APPROVAL_CHOICE.stop, msg({ context: "button, ends a Factory run" })`Stop`],
  [FACTORY_ESCALATION_CHOICE.keepGoing, msg("Keep going")],
  [FACTORY_ESCALATION_CHOICE.accept, msg("Accept as is")],
]);

const takesText = ({ value, requireReason }: WorkflowQuestionChoice) =>
  requireReason || value === FACTORY_ESCALATION_CHOICE.keepGoing;

const NO_MESSAGES: ThreadStructure["messages"] = [];
const selectMessages = (thread: ThreadStructure | null) => thread?.messages ?? NO_MESSAGES;

/** Near the start of a plan, the longest piece that reads the same once its markdown is rendered. */
function planQuote(plan: string): string | null {
  return plan
    .slice(0, 400)
    .split("\n")
    .flatMap((line) => line.replace(/^\s*(?:#+|[-+>]|\d+[.)])\s+/, "").split(/[*_`[\]()<>|~\\$&]+/))
    .map((piece) => piece.trim())
    .reduce<string | null>(
      (longest, piece) => (piece.length > (longest?.length ?? 0) ? piece : longest),
      null,
    );
}

/** The open question of a run, with its answers. */
export function FactoryQuestion({
  threadRef,
  question,
  textShown,
  onToggleText,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly question: FactoryRunQuestion;
  readonly textShown: boolean;
  readonly onToggleText: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const registry = useContext(RegistryContext);
  const { environmentId, threadId } = threadRef;
  const key = answerKey(environmentId, question.runId);
  const stored = useAtomValue(answersAtom).get(key);
  const { text, writing, sending, error } = stored?.question === question.name ? stored : NO_ANSWER;
  const canAnswer = useAtomValue(
    serverEnvironment.answerWorkflowQuestion.permissionAtom(environmentId),
  );
  const answer = useAtomCommand(serverEnvironment.answerWorkflowQuestion, {
    label: "factory answer",
    reportFailure: false,
  });
  const [focus, setFocus] = useState<"text" | "opener" | null>(null);
  const isApproval = question.kind === FACTORY_QUESTION_KIND.planApproval;
  const messages = useThreadStructureValue(isApproval ? threadRef : null, selectMessages);
  const plan = isApproval ? factoryPlanInChat(question, messages) : null;
  const quote = plan === null ? null : planQuote(question.data.body);
  const withText = question.choices.find(takesText);
  const textMissing = withText?.requireReason === true && text.trim() === "";

  /** What is stored now, which a second click can find before this renders again. */
  const read = () => {
    const current = registry.get(answersAtom).get(key);
    return current?.question === question.name ? current : null;
  };
  const write = (changes: Partial<FactoryAnswer>) =>
    registry.update(answersAtom, (answers) =>
      new Map(answers).set(key, { ...NO_ANSWER, ...read(), question: question.name, ...changes }),
    );

  const send = async (choice: string, reason = "") => {
    if ((read()?.sending ?? null) !== null) return;
    write({ sending: choice, error: null });
    const result = await answer({
      environmentId,
      input: {
        runId: question.runId,
        name: question.name,
        choice,
        ...(reason === "" ? {} : { reason }),
      },
    });
    // By now the text of the run's next question can be in its place.
    if (result._tag !== "Failure" || read() === null) return;
    write({
      sending: null,
      error: isAtomCommandInterrupted(result) ? null : atomCommandFailureMessage(result, m),
    });
  };
  const sendText = () => {
    if (withText === undefined || textMissing) return;
    void send(withText.value, text.trim());
  };
  const stopRun = async () => {
    if (sending !== null) return;
    const confirmed = await (requestConfirmDialog(
      gt`Stop this Factory run? It cannot be resumed. The branch stays.`,
      { variant: "destructive" },
    ) ?? Promise.resolve(false));
    if (confirmed) await send(FACTORY_APPROVAL_CHOICE.stop);
  };
  const setWriting = (next: boolean) => {
    if (sending !== null) return;
    setFocus(next ? "text" : "opener");
    write({ writing: next, error: null });
  };
  const choose = (choice: WorkflowQuestionChoice) => {
    if (takesText(choice)) setWriting(true);
    else if (choice.value === FACTORY_APPROVAL_CHOICE.stop) void stopRun();
    else void send(choice.value);
  };
  const onTextKeyDown = (event: KeyboardEvent) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    const submits =
      event.key === "Enter" && (event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey;
    if (!submits && event.key !== "Escape") return;
    // Both keys also mean something to the chat behind the card.
    event.preventDefault();
    event.stopPropagation();
    if (event.repeat) return;
    if (submits) sendText();
    else setWriting(false);
  };

  return (
    <div ref={keepFocusInCard} className="flex flex-col gap-1.5 pb-1">
      {plan?.hasNewer ? (
        <ComposerBanner.Body className="pe-2">
          <T>
            The newer messages in this chat are not part of the plan. Approve builds the plan as it
            was written.
          </T>
        </ComposerBanner.Body>
      ) : null}
      {textShown ? (
        <ComposerBanner.Scroll className="max-h-[min(24rem,30dvh)]">
          <ComposerBanner.Body className="pe-2">
            <ChatMarkdown text={question.data.body} cwd={undefined} />
          </ComposerBanner.Body>
        </ComposerBanner.Scroll>
      ) : null}
      {writing && canAnswer && withText !== undefined ? (
        <ComposerBanner.Body className="pe-2">
          <div className="max-h-[20dvh] overflow-y-auto">
            <Textarea
              size="sm"
              rows={2}
              autoFocus={focus === "text"}
              value={text}
              dir={textDirection(text) ?? "auto"}
              readOnly={sending !== null}
              aria-label={
                isApproval ? gt`Changes to the plan` : gt`Guidance for the implementer, optional`
              }
              placeholder={
                isApproval
                  ? gt`What should change in the plan?`
                  : gt`Guidance for the implementer (optional)`
              }
              onChange={(event) => write({ text: event.currentTarget.value })}
              onKeyDown={onTextKeyDown}
            />
          </div>
        </ComposerBanner.Body>
      ) : null}
      <ComposerBanner.Body className="flex flex-wrap items-center gap-1 pe-1">
        {!canAnswer ? (
          <span className="text-muted-foreground">
            <T>You can read this question but not answer it here.</T>
          </span>
        ) : writing && withText !== undefined ? (
          <>
            <Button
              size="xs"
              aria-disabled={sending !== null || textMissing}
              onClick={() => sendText()}
            >
              {isApproval
                ? gt({ context: "verb, submit button" })`Send`
                : m(CHOICE_LABEL.get(withText.value) ?? withText.value)}
            </Button>
            <Button
              size="xs"
              variant="ghost"
              aria-disabled={sending !== null}
              onClick={() => setWriting(false)}
            >
              <T>Cancel</T>
            </Button>
          </>
        ) : (
          question.choices.map((choice, index) => (
            <Button
              key={choice.value}
              size="xs"
              variant={
                index === 0
                  ? "default"
                  : choice.value === FACTORY_APPROVAL_CHOICE.stop
                    ? "ghost-destructive"
                    : "outline"
              }
              autoFocus={focus === "opener" && choice === withText}
              aria-disabled={sending !== null}
              onClick={() => choose(choice)}
            >
              {m(CHOICE_LABEL.get(choice.value) ?? choice.value)}
            </Button>
          ))
        )}
        <span role="status" className="px-1 text-muted-foreground empty:hidden">
          {sending === null ? null : gt`Sending...`}
        </span>
        <span className="ms-auto flex flex-wrap items-center gap-1">
          <Button
            size="xs"
            variant="ghost-muted"
            aria-expanded={textShown}
            onClick={() => onToggleText()}
          >
            {isApproval ? <T>Read plan</T> : <T>What is open</T>}
            <ChevronDownIcon className={cn(!textShown && "rotate-180")} />
          </Button>
          {plan === null || plan.messageId === null || quote === null ? null : (
            <Button
              size="xs"
              variant="ghost-muted"
              onClick={() => {
                if (plan.messageId === null) return;
                openAssistantCitation(
                  navigate,
                  {
                    version: 1,
                    environmentId,
                    threadId,
                    messageId: plan.messageId,
                    text: quote,
                    start: 0,
                    end: quote.length,
                    prefix: "",
                    suffix: "",
                  },
                  null,
                );
              }}
            >
              <T>Show in chat</T>
              <ArrowUpRightIcon />
            </Button>
          )}
        </span>
      </ComposerBanner.Body>
      {error === null ? null : (
        <ComposerBanner.Body
          role="alert"
          className="pe-2 wrap-anywhere text-destructive-foreground"
        >
          <T>
            Not sent: <Var>{error}</Var>
          </T>
        </ComposerBanner.Body>
      )}
    </div>
  );
}

/** Says so when a question was answered elsewhere while this client had an answer of its own. */
export function FactoryAnsweredElsewhere({
  environmentId,
  runId,
  lastAnswer,
}: {
  readonly environmentId: EnvironmentId;
  readonly runId: string;
  readonly lastAnswer: FactoryRunAnswer;
}) {
  const gt = useGT();
  const m = useMessages();
  const [answers, setAnswers] = useAtom(answersAtom);
  const sessionId = useEnvironmentSessionId(environmentId);
  const key = answerKey(environmentId, runId);
  const mine = answers.get(key);
  if (
    mine?.question !== lastAnswer.name ||
    (mine.sending === null && mine.text.trim() === "") ||
    sessionId === null ||
    isOwnWorkflowAnswer({ answeredBySession: lastAnswer.sessionId }, sessionId)
  ) {
    return null;
  }
  const choice = m(CHOICE_LABEL.get(lastAnswer.choice) ?? lastAnswer.choice);
  return (
    <ComposerBanner.Body className="flex flex-wrap items-center gap-x-2 pe-2 pb-1">
      <span role="status">
        {mine.text.trim() === ""
          ? gt`This was already answered in another window: ${{ choice }}.`
          : gt`This was already answered in another window: ${{ choice }}. Your text was not used.`}
      </span>
      <Button
        size="xs"
        variant="ghost"
        onClick={() => setAnswers(new Map([...answers].filter(([other]) => other !== key)))}
      >
        <T context="button, closes a notice">OK</T>
      </Button>
    </ComposerBanner.Body>
  );
}
