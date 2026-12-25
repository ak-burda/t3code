import { useAtom, useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  FACTORY_PHASES,
  type FactoryPhase,
  factoryRoleAtWork,
  type FactoryRunState,
  factoryRunState,
  factoryThreadSignal,
  findFactoryRun,
} from "@t3tools/client-runtime/factory";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { WorkflowRunTone } from "@t3tools/client-runtime/workflows";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { FactoryFinding, FactoryRunResult } from "@t3tools/contracts/factory";
import type { ServerConfig } from "@t3tools/contracts/server";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { Link } from "@tanstack/react-router";
import * as Atom from "effect/reactivity/Atom";
import { msg, part, plural, T, useGT, useMessages } from "gt-react";
import { ArrowUpRightIcon, CheckIcon, ChevronDownIcon, FactoryIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { useDeadlinePassed } from "../../hooks/useDeadline";
import { tickTextContent } from "../../lib/tickTextContent";
import { cn } from "../../lib/utils";
import { useQuietThreadShellSelector } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { ComposerBanner, type ComposerBannerVariant } from "../chat/ComposerBanner";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { FactoryAnsweredElsewhere, FactoryQuestion } from "./FactoryQuestion";
import { FactoryCancel, FactoryResume, FactoryRetryTime } from "./FactoryRunControls";
import { keepFocusInCard } from "./keepFocusInCard";

/** A home thread is launched first and its run started right after. */
const START_WINDOW_MS = 60_000;

const TONE_VARIANT: Record<WorkflowRunTone, ComposerBannerVariant> = {
  input: "warning",
  failed: "error",
  working: "default",
  quiet: "default",
  done: "default",
};

const PHASE_LABEL = {
  plan: msg({ context: "phase of a Factory run, noun" })`Plan`,
  build: msg({ context: "phase of a Factory run, noun" })`Build`,
  review: msg({ context: "phase of a Factory run, noun" })`Review`,
  done: msg({ context: "phase of a Factory run" })`Done`,
} satisfies Record<FactoryPhase, unknown>;

type OpenThread = (threadId: ThreadId, environmentId?: EnvironmentId) => void;

/** Cards of ended runs this client closed. A reload brings them back, folded. */
const closedCardsAtom = Atom.make<ReadonlySet<string>>(new Set<string>()).pipe(
  Atom.keepAlive,
  Atom.withLabel("factory:closed-run-cards"),
);

const selectWorkflowsOn = (config: ServerConfig | null) =>
  config === null ? null : config.settings.workflowsEnabled;
const selectCreatedAt = (shell: EnvironmentThreadShell | null) => shell?.createdAt ?? null;

/** Reads the run of a home thread, or null while there is nothing to show of it. */
function useFactoryRun(threadRef: ScopedThreadRef): FactoryRunState | null {
  const m = useMessages();
  const { environmentId, threadId } = threadRef;
  const workflowsOn = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    selectWorkflowsOn,
  );
  const live = useEnvironmentQuery(
    workflowsOn === true ? serverEnvironment.workflowsLive({ environmentId, input: {} }) : null,
  );
  const createdAt = useQuietThreadShellSelector(threadRef, selectCreatedAt);
  const startDeadline = createdAt === null ? null : Date.parse(createdAt) + START_WINDOW_MS;
  const isNew = !useDeadlinePassed(startDeadline) && startDeadline !== null;
  const listed = findFactoryRun(live.data?.runs ?? [], threadId);
  // The live list holds only the newest runs of every workflow.
  const about = useEnvironmentQuery(
    live.data !== null && listed === null && !isNew
      ? serverEnvironment.workflowRunsAbout({ environmentId, input: { subject: threadId } })
      : null,
  );
  const run = listed ?? findFactoryRun(about.data?.runs ?? [], threadId);
  const detail = useEnvironmentQuery(
    run === null
      ? null
      : serverEnvironment.workflowRun({ environmentId, input: { runId: run.runId } }),
  );
  const atWork = factoryRoleAtWork(run, detail.data?.steps ?? []);
  const signal = useQuietThreadShellSelector(
    atWork === null ? null : scopeThreadRef(environmentId, atWork.threadId),
    factoryThreadSignal,
  );
  if (workflowsOn === null || (workflowsOn && live.data === null)) return null;
  return factoryRunState(
    {
      workflowsOn,
      run,
      detail: detail.data ?? (detail.error === null ? undefined : null),
      questions: (listed === null ? detail.data?.questions : live.data?.questions) ?? [],
      signal,
      isNew,
    },
    m,
  );
}

/** How the run of a home thread stands, above that thread's composer. */
export function FactoryRunCard({
  threadRef,
  onOpenThread,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly onOpenThread: OpenThread;
}) {
  const gt = useGT();
  // One at a time, so that a short window keeps its composer.
  const [open, setOpen] = useState<"details" | "question" | null>(null);
  const [closedCards, setClosedCards] = useAtom(closedCardsAtom);
  const state = useFactoryRun(threadRef);
  if (state === null) return null;
  const { environmentId, threadId } = threadRef;
  const { runId, stage, waitingRole, reason, startedAt, question, lastAnswer } = state;
  const expanded = open === "details";
  // With Workflows off nobody can say whether the run has ended, so its card can be closed too.
  const closable = state.endedAt !== null || stage === "off";
  const cardKey = JSON.stringify([environmentId, threadId, stage]);
  if (closable && closedCards.has(cardKey)) return null;
  const openThread = (id: ThreadId) => onOpenThread(id, environmentId);
  const waitsElsewhere = waitingRole !== null && waitingRole.threadId !== threadId;
  return (
    <section aria-label={gt`Factory run`} tabIndex={-1} className="mb-2 outline-none">
      <ComposerBanner.Root detached density="comfortable" variant={TONE_VARIANT[state.tone]}>
        <ComposerBanner.Row layout="wrap-actions">
          <ComposerBanner.Icon className="h-(--composer-banner-icon-column) self-start">
            <FactoryIcon />
          </ComposerBanner.Icon>
          <ComposerBanner.Content className="leading-7 whitespace-nowrap sm:leading-6">
            <span className="shrink-0 text-muted-foreground @max-[400px]:sr-only">
              <T>Factory</T>
            </span>
            <span className="contents @max-[400px]:hidden">
              <ComposerBanner.Separator />
            </span>
            <span role="status" className="min-w-0 truncate font-medium">
              {state.label}
            </span>
            <RunFacts state={state} />
          </ComposerBanner.Content>
          <ComposerBanner.Actions className="flex-nowrap">
            {startedAt === null ? null : (
              <RunElapsed startedAt={startedAt} endedAt={state.endedAt} />
            )}
            {waitsElsewhere ? (
              <Button size="xs" variant="outline" onClick={() => openThread(waitingRole.threadId)}>
                <T>Open thread</T>
              </Button>
            ) : null}
            {runId !== null ? (
              <Button
                size="icon-xs"
                variant="ghost"
                aria-expanded={expanded}
                aria-label={
                  expanded
                    ? gt`Hide details of the Factory run`
                    : gt`Show details of the Factory run`
                }
                onClick={() => setOpen(expanded ? null : "details")}
              >
                <ChevronDownIcon className={cn(!expanded && "rotate-180")} />
              </Button>
            ) : null}
            {closable ? (
              <ComposerBanner.Dismiss
                aria-label={gt`Close the Factory card`}
                onClick={() => setClosedCards(new Set([...closedCards, cardKey]))}
              />
            ) : null}
          </ComposerBanner.Actions>
        </ComposerBanner.Row>
        {reason === null ? null : (
          <ComposerBanner.Body className="pe-2 pb-1 wrap-anywhere text-muted-foreground">
            {reason}
            {state.resumesAt === null ? null : (
              <>
                {" "}
                <FactoryRetryTime resumesAt={state.resumesAt} />
              </>
            )}
          </ComposerBanner.Body>
        )}
        {state.resumable && runId !== null ? (
          <ComposerBanner.Body
            ref={keepFocusInCard}
            className="flex flex-wrap items-center gap-2 pe-2 pb-1 empty:hidden"
          >
            <FactoryResume key={state.pausedAt} environmentId={environmentId} runId={runId} />
          </ComposerBanner.Body>
        ) : null}
        {question !== null ? (
          <FactoryQuestion
            key={question.name}
            threadRef={threadRef}
            question={question}
            textShown={open === "question"}
            onToggleText={() => setOpen(open === "question" ? null : "question")}
          />
        ) : runId !== null && lastAnswer !== null ? (
          <FactoryAnsweredElsewhere
            environmentId={environmentId}
            runId={runId}
            lastAnswer={lastAnswer}
          />
        ) : null}
        {expanded && runId !== null ? (
          <ComposerBanner.Scroll className={cn(question !== null && "max-h-[min(24rem,30dvh)]")}>
            <RunDetails
              environmentId={environmentId}
              runId={runId}
              state={state}
              onOpenThread={openThread}
            />
          </ComposerBanner.Scroll>
        ) : null}
      </ComposerBanner.Root>
    </section>
  );
}

function RunElapsed({
  startedAt,
  endedAt,
}: {
  readonly startedAt: string;
  readonly endedAt: string | null;
}) {
  const m = useMessages();
  const startMs = Date.parse(startedAt);
  const endMs = endedAt === null ? null : Date.parse(endedAt);
  return (
    <span
      ref={tickTextContent((nowMs) => {
        const seconds = Math.floor(((endMs ?? nowMs) - startMs) / 1000);
        return formatDuration(Math.max(1, seconds) * 1000, m);
      }, endMs === null)}
      className="px-1 text-muted-foreground tabular-nums"
    />
  );
}

const countBlocking = (findings: ReadonlyArray<FactoryFinding>) =>
  findings.filter(({ severity }) => severity === "blocking").length;

function FindingsCount({ findings }: { readonly findings: ReadonlyArray<FactoryFinding> }) {
  const gt = useGT();
  const blocking = countBlocking(findings);
  const minor = findings.length - blocking;
  return findings.length === 0 ? gt`no findings` : gt`${{ blocking }} blocking, ${{ minor }} minor`;
}

/** What else the folded card has room for: how it ended, or what the last review found. */
function RunFacts({ state }: { readonly state: FactoryRunState }) {
  const gt = useGT();
  const { result } = state;
  const findings = state.reviews.findLast((review) => review.findings !== null)?.findings;
  if (result === null && findings == null) return null;
  const blocking = countBlocking(findings ?? []);
  const minor = (findings?.length ?? 0) - blocking;
  return (
    <span className="min-w-0 truncate text-muted-foreground @max-[560px]:hidden">
      {result !== null ? (
        <>
          <bdi dir="ltr">{result.branch}</bdi> · <bdi dir="ltr">{shortCommit(result)}</bdi>
        </>
      ) : findings?.length === 0 ? (
        gt`Last review: no findings`
      ) : (
        gt`Last review: ${{ blocking }} blocking, ${{ minor }} minor`
      )}
    </span>
  );
}

const shortCommit = ({ headCommit }: FactoryRunResult) => headCommit.slice(0, 7);

function RunDetails({
  environmentId,
  runId,
  state,
  onOpenThread,
}: {
  readonly environmentId: EnvironmentId;
  readonly runId: string;
  readonly state: FactoryRunState;
  readonly onOpenThread: (threadId: ThreadId) => void;
}) {
  const gt = useGT();
  const { implementerThreadId, result, detail } = state;
  return (
    <ComposerBanner.Body className="flex flex-col gap-2 pe-2 pt-1 pb-1.5">
      {state.stage === "unknown" ? null : <RunPhases state={state} />}
      {detail === null ? null : (
        <p dir="auto" className="wrap-anywhere whitespace-pre-wrap">
          {detail}
        </p>
      )}
      {result === null ? null : <RunOutcome result={result} />}
      <div className="-ms-2 flex flex-wrap items-center gap-1">
        {implementerThreadId === null ? null : (
          <Button size="xs" variant="ghost" onClick={() => onOpenThread(implementerThreadId)}>
            <T>Implementer</T>
            <ArrowUpRightIcon />
          </Button>
        )}
        {state.reviews.map(({ round, threadId, findings }) =>
          threadId === null ? null : (
            <Button key={round} size="xs" variant="ghost" onClick={() => onOpenThread(threadId)}>
              {gt`Review ${{ round }}`}
              {findings === null ? null : (
                <span className="font-normal text-muted-foreground">
                  <FindingsCount findings={findings} />
                </span>
              )}
              <ArrowUpRightIcon />
            </Button>
          ),
        )}
        <Button
          size="xs"
          variant="ghost"
          render={<Link to="/workflows" search={{ env: environmentId, run: runId }} />}
        >
          <T>Open in Workflows</T>
          <ArrowUpRightIcon />
        </Button>
        {state.endedAt === null ? (
          <span ref={keepFocusInCard} className="contents">
            <FactoryCancel environmentId={environmentId} runId={runId} />
          </span>
        ) : null}
      </div>
    </ComposerBanner.Body>
  );
}

function RunPhases({ state }: { readonly state: FactoryRunState }) {
  const gt = useGT();
  const m = useMessages();
  const finished = state.result !== null;
  const current = FACTORY_PHASES.indexOf(state.phase);
  return (
    <ol aria-label={gt`Progress`} className="flex items-center gap-1.5">
      {FACTORY_PHASES.map((phase, index) => {
        const done = finished || index < current;
        const active = !finished && index === current;
        return (
          <li
            key={phase}
            aria-current={active ? "step" : undefined}
            className={cn(
              "flex items-center gap-1.5",
              active ? "font-medium text-foreground" : "text-muted-foreground",
            )}
          >
            {index === 0 ? null : <span aria-hidden className="h-px w-3 bg-border" />}
            {done ? <CheckIcon aria-hidden className="size-3 text-success" /> : null}
            {m(PHASE_LABEL[phase])}
          </li>
        );
      })}
    </ol>
  );
}

function RunOutcome({ result }: { readonly result: FactoryRunResult }) {
  const gt = useGT();
  const { rounds, findings, problems } = result;
  return (
    <>
      <p className="flex flex-wrap gap-x-3 gap-y-0.5 text-muted-foreground">
        <span>
          {gt`${plural(
            { count: rounds },
            {
              one: part`${{ count: rounds }} round`,
              other: part`${{ count: rounds }} rounds`,
            },
          )}`}
        </span>
        <span dir="ltr" className="font-mono break-all">
          {result.branch}
        </span>
        <span dir="ltr" className="font-mono">
          {shortCommit(result)}
        </span>
      </p>
      {problems.length === 0 ? null : (
        <OpenList title={gt`Open problems`}>
          {problems.map((problem) => (
            <li key={problem} dir="auto" className="line-clamp-4 wrap-anywhere">
              {problem}
            </li>
          ))}
        </OpenList>
      )}
      {findings.length === 0 ? null : (
        <OpenList title={gt`Open findings`}>
          {findings.map((finding) => (
            <FindingRow
              key={JSON.stringify([finding.title, finding.file, finding.line])}
              finding={finding}
            />
          ))}
        </OpenList>
      )}
    </>
  );
}

function OpenList({ title, children }: { readonly title: string; readonly children: ReactNode }) {
  return (
    <div>
      <h3 className="font-medium">{title}</h3>
      <ul className="mt-1 flex flex-col gap-1">{children}</ul>
    </div>
  );
}

function FindingRow({ finding }: { readonly finding: FactoryFinding }) {
  const gt = useGT();
  const { severity, title, detail, file, line } = finding;
  return (
    <li className="min-w-0">
      <span className="flex min-w-0 items-start gap-1.5">
        <Badge size="sm" variant={severity === "blocking" ? "error" : "secondary"}>
          {severity === "blocking"
            ? gt({ context: "severity of a review finding" })`Blocking`
            : gt({ context: "severity of a review finding" })`Minor`}
        </Badge>
        <span dir="auto" className="min-w-0 wrap-anywhere">
          {title}
        </span>
      </span>
      {file === undefined ? null : (
        <span dir="ltr" className="block truncate font-mono text-muted-foreground">
          {line === undefined ? file : `${file}:${line}`}
        </span>
      )}
      <span dir="auto" className="line-clamp-3 wrap-anywhere text-muted-foreground">
        {detail}
      </span>
    </li>
  );
}
