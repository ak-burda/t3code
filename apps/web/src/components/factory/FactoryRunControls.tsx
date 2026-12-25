import { useAtomValue } from "@effect/atom-react";
import {
  type AtomCommandResult,
  atomCommandFailureMessage,
  isAtomCommandInterrupted,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { T, useGT, useMessages, Var } from "gt-react";
import { useRef, useState } from "react";

import { requestConfirmDialog } from "../../confirmDialog";
import { useClientSettings } from "../../hooks/useSettings";
import { useNowAfterDeadlines } from "../../hooks/useDeadline";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import { Button } from "../ui/button";

interface FactoryRunRef {
  readonly environmentId: EnvironmentId;
  readonly runId: string;
}

/** Runs one command at a time. After a success it stays busy: the run moves on and its button goes. */
function useOnce() {
  const m = useMessages();
  const running = useRef(false);
  const [state, setState] = useState<{ readonly busy: boolean; readonly error: string | null }>({
    busy: false,
    error: null,
  });
  const run = async (command: () => Promise<AtomCommandResult<unknown, unknown> | null>) => {
    if (running.current) return;
    running.current = true;
    setState({ busy: true, error: null });
    const result = await command();
    if (result !== null && result._tag !== "Failure") return;
    running.current = false;
    setState({
      busy: false,
      error:
        result === null || isAtomCommandInterrupted(result)
          ? null
          : atomCommandFailureMessage(result, m),
    });
  };
  return { ...state, run };
}

/** Lets a paused run go on. Key it by the pause, so a run that pauses again gets a new button. */
export function FactoryResume({ environmentId, runId }: FactoryRunRef) {
  const canResume = useAtomValue(serverEnvironment.resumeWorkflowRun.permissionAtom(environmentId));
  const resume = useAtomCommand(serverEnvironment.resumeWorkflowRun, {
    label: "factory resume",
    reportFailure: false,
  });
  const { busy, error, run } = useOnce();
  if (!canResume) return null;
  return (
    <>
      <Button
        size="xs"
        aria-disabled={busy}
        onClick={() => void run(() => resume({ environmentId, input: { runId } }))}
      >
        <T>Resume</T>
      </Button>
      {error === null ? null : (
        <span role="alert" className="wrap-anywhere text-destructive-foreground">
          <T>
            Not resumed: <Var>{error}</Var>
          </T>
        </span>
      )}
    </>
  );
}

export function FactoryCancel({ environmentId, runId }: FactoryRunRef) {
  const gt = useGT();
  const canCancel = useAtomValue(serverEnvironment.cancelWorkflowRun.permissionAtom(environmentId));
  const cancel = useAtomCommand(serverEnvironment.cancelWorkflowRun, {
    label: "factory cancel",
    reportFailure: false,
  });
  const { busy, error, run } = useOnce();
  if (!canCancel) return null;
  const confirmAndCancel = async () => {
    const confirmed = await (requestConfirmDialog(
      gt`Cancel this Factory run? Its agents stop and it cannot be resumed. The branch stays.`,
      { variant: "destructive" },
    ) ?? Promise.resolve(false));
    return confirmed ? cancel({ environmentId, input: { runId } }) : null;
  };
  return (
    <>
      <Button
        size="xs"
        variant="ghost-destructive"
        aria-disabled={busy}
        onClick={() => void run(confirmAndCancel)}
      >
        <T>Cancel run</T>
      </Button>
      {error === null ? null : (
        <span role="alert" className="wrap-anywhere text-destructive-foreground">
          <T>
            Not cancelled: <Var>{error}</Var>
          </T>
        </span>
      )}
    </>
  );
}

/** When a paused run goes on by itself. */
export function FactoryRetryTime({ resumesAt }: { readonly resumesAt: string }) {
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const resumesAtMs = Date.parse(resumesAt);
  const nowMs = useNowAfterDeadlines([resumesAtMs]);
  if (!(resumesAtMs > nowMs)) return gt`It tries again by itself.`;
  const time = formatUpcomingTimestamp(resumesAt, timestampFormat, nowMs, undefined, m);
  return gt`It tries again by itself: ${{ time }}.`;
}
