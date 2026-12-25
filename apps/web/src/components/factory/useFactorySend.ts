import { type FactoryStartAttempt, factoryStartAttempt } from "@t3tools/client-runtime/factory";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  isTransportConnectionErrorMessage,
  thrownErrorMessage,
} from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { FACTORY_TASK_MAX_CHARS, FactoryStartRefusedError } from "@t3tools/contracts/factory";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { ATTACHMENT_ONLY_BOOTSTRAP_PROMPT } from "@t3tools/shared/composerContextReferences";
import { useNavigate } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { msg, useMessages } from "gt-react";

import {
  type DraftId,
  finalizePromotedDraftThreadByRef,
  useComposerDraftStore,
} from "../../composerDraftStore";
import type { ComposerHandleRef } from "../../composerHandleContext";
import { releaseDraftAttachments } from "../../lib/attachmentUploadQueue";
import type { buildMessageContext } from "../../lib/composerContextRecords";
import { draftSendGroup } from "../../lib/draftThreadGroup";
import { randomUUID } from "../../lib/utils";
import { serverEnvironment } from "../../state/server";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import {
  boundAttachmentIds,
  type ComposerSendSnapshot,
  deriveComposerSendTitle,
  type makeThreadErrorSetter,
  withMessageContext,
} from "../ChatView.logic";
import { draftSendState, type prepareTurnAttachments } from "../chat/chatViewSend";
import { composerImageDedupKey } from "../chat/composerAttachmentFiles";
import type { useLocalDispatchState } from "../chat/useLocalDispatchState";
import { recordPromptSent } from "../GitHubStarPrompt";
import { stackedThreadToast, toastManager } from "../ui/toast";
import type { FactoryComposer } from "./useFactoryComposer";

const isRefused = Schema.is(FactoryStartRefusedError);

// Per route, like the send state. A reload forgets it, as it does an unconfirmed several-model send.
const unconfirmedStarts = new Map<string, FactoryStartAttempt>();

/**
 * Starts a factory run from a new thread's draft. The draft keeps its text and attachments until
 * the server has the run, so a failed start leaves everything in place to change or send again.
 */
export function useFactorySend(input: {
  readonly environmentId: EnvironmentId;
  readonly routeThreadKey: string;
  readonly currentRouteThreadKeyRef: { readonly current: string | null };
  readonly composerRef: ComposerHandleRef;
  readonly promptRef: { current: string };
  readonly runtimeMode: RuntimeMode;
  readonly startFromOrigin: boolean;
  readonly factory: FactoryComposer;
  readonly resetLocalDispatch: ReturnType<typeof useLocalDispatchState>["resetLocalDispatch"];
  readonly setThreadError: ReturnType<typeof makeThreadErrorSetter>;
}) {
  const m = useMessages();
  const navigate = useNavigate();
  const startFactoryRun = useOrchestrationCommand(serverEnvironment.startFactoryRun, {
    reportFailure: false,
  });
  const {
    environmentId,
    routeThreadKey,
    currentRouteThreadKeyRef,
    composerRef,
    promptRef,
    factory,
    setThreadError,
  } = input;
  const isOnScreen = () => currentRouteThreadKeyRef.current === routeThreadKey;

  /** Why the draft cannot start a run as it is, or null. */
  const blockReason = (draft: { readonly branch: string | null; readonly text: string }) => {
    if (factory.sendBlockReason !== null) return factory.sendBlockReason;
    if (draft.branch === null) return m(msg("Choose a base branch before starting Factory."));
    if (draft.text.length <= FACTORY_TASK_MAX_CHARS) return null;
    const max = FACTORY_TASK_MAX_CHARS.toLocaleString();
    return m(
      msg`The task is too long. Factory takes up to ${{ max }} characters. Shorten it or attach the rest as a file.`,
    );
  };

  const send = async (draft: {
    readonly draftId: DraftId;
    readonly threadId: ThreadId;
    readonly projectId: ProjectId;
    readonly branch: string;
    readonly sendSnapshot: ComposerSendSnapshot;
    readonly attachmentsPromise: ReturnType<typeof prepareTurnAttachments>;
    readonly usesAttachmentUploads: boolean;
    readonly readFileBlockReason: () => string | null;
    readonly buildOutgoingMessageContext: (
      attachmentIds: ReadonlyArray<string>,
    ) => ReturnType<typeof buildMessageContext>;
    readonly draftChanged: () => boolean;
  }) => {
    const { sendSnapshot } = draft;
    setThreadError(draft.threadId, null);
    const result = await settlePromise(async () => {
      const uploaded = await draft.attachmentsPromise;
      if (draft.draftChanged())
        throw new Error(
          m(msg("Draft changed while preparing this message. Review it and send again.")),
        );
      const fileBlockReason = draft.readFileBlockReason();
      if (fileBlockReason !== null) throw new Error(fileBlockReason);
      const attachments = uploaded.map((attachment) => {
        if ("dataUrl" in attachment)
          throw new Error(m(msg("This server does not support file attachments.")));
        return attachment;
      });

      const group = draftSendGroup(
        useComposerDraftStore.getState().getDraftSession(draft.draftId)?.group,
        environmentId,
      );
      const text = sendSnapshot.messageText || ATTACHMENT_ONLY_BOOTSTRAP_PROMPT;
      const request = {
        creationSource: "web" as const,
        projectId: draft.projectId,
        title: deriveComposerSendTitle(sendSnapshot, m),
        generateTitle: true,
        runtimeMode: input.runtimeMode,
        workspaceStrategy: {
          type: "worktree" as const,
          baseRef: draft.branch,
          ...(input.startFromOrigin ? { startFromOrigin: true } : {}),
        },
        ...(group ? { group } : {}),
        models: factory.changedModels,
      };
      // Compared by the draft's own attachments: an upload can get another id before a retry.
      const attempt = factoryStartAttempt(
        unconfirmedStarts.get(routeThreadKey),
        JSON.stringify([
          environmentId,
          request,
          text,
          draft.buildOutgoingMessageContext(sendSnapshot.attachments.map(({ id }) => id)),
          sendSnapshot.attachments.map((attachment) => [
            attachment.id,
            attachment.type === "image" ? composerImageDedupKey(attachment) : null,
          ]),
        ]),
        randomUUID,
      );
      unconfirmedStarts.set(routeThreadKey, attempt);
      const started = await startFactoryRun({
        environmentId,
        input: {
          ...request,
          commandId: attempt.commandId,
          homeThreadId: attempt.homeThreadId,
          message: {
            messageId: attempt.messageId,
            attachments,
            ...withMessageContext({
              text,
              context: draft.buildOutgoingMessageContext(
                boundAttachmentIds(attachments, sendSnapshot.attachments),
              ),
            }),
          },
        },
      });
      return { started, homeThreadId: attempt.homeThreadId };
    });
    draftSendState(routeThreadKey).sendInFlight.current = false;

    if (result._tag === "Success" && result.value.started._tag === "Success") {
      unconfirmedStarts.delete(routeThreadKey);
      if (draft.usesAttachmentUploads) releaseDraftAttachments(sendSnapshot.attachments);
      openHomeThread(draft.draftId, result.value.homeThreadId, draft.draftChanged());
      void recordPromptSent(environmentId);
      return;
    }

    const failure = result._tag === "Success" ? result.value.started : result;
    const error = failure._tag === "Failure" ? squashAtomCommandFailure(failure) : undefined;
    // A refused start created nothing, so nothing is left to complete under its ids.
    if (isRefused(error)) unconfirmedStarts.delete(routeThreadKey);
    const message = thrownErrorMessage(error, m);
    const reason =
      isAtomCommandInterrupted(failure) || isTransportConnectionErrorMessage(message)
        ? m(
            msg(
              "The connection was lost before Factory confirmed the start. Send again without changes to continue it.",
            ),
          )
        : (message ?? m(msg("Could not start Factory.")));
    setThreadError(draft.threadId, reason);
    if (isOnScreen()) {
      input.resetLocalDispatch();
      return;
    }
    const toastId = toastManager.add(
      stackedThreadToast({
        type: "error",
        title: m(msg("Could not start Factory")),
        description: reason,
        timeout: 0,
        actionProps: {
          children: m(msg("Open draft")),
          onClick: () => {
            toastManager.close(toastId);
            void navigate({ to: "/draft/$draftId", params: { draftId: draft.draftId } });
          },
        },
      }),
    );
  };

  /** The draft becomes the home thread, and its route follows once that thread is in the list. */
  const openHomeThread = (sentDraftId: DraftId, homeThreadId: ThreadId, edited: boolean) => {
    const store = useComposerDraftStore.getState();
    if (!edited) {
      store.clearComposerContent(sentDraftId);
      if (isOnScreen()) {
        promptRef.current = "";
        composerRef.current?.resetCursorState();
      }
    }
    // The home thread runs on the planner's model, not on the one the draft's picker had.
    useComposerDraftStore.setState(({ draftsByThreadKey }) => {
      const kept = draftsByThreadKey[sentDraftId];
      if (!kept) return {};
      const { modelSelectionExplicit: _explicit, ...draft } = kept;
      const cleared = { ...draft, activeProvider: null, modelSelectionByProvider: {} };
      return { draftsByThreadKey: { ...draftsByThreadKey, [sentDraftId]: cleared } };
    });
    const homeThreadRef = scopeThreadRef(environmentId, homeThreadId);
    store.markDraftThreadPromoting(sentDraftId, homeThreadRef);
    if (!isOnScreen()) finalizePromotedDraftThreadByRef(homeThreadRef);
  };

  return { blockReason, send };
}
