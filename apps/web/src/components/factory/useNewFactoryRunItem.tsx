import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import { useGT } from "gt-react";
import { FactoryIcon } from "lucide-react";

import { useComposerDraftStore } from "../../composerDraftStore";
import type { NewThreadHandler } from "../../hooks/useHandleNewThread";
import { readNewThreadProjectRef } from "../../lib/newThreadProject";
import { serverEnvironment } from "../../state/server";
import { type CommandPaletteActionItem, ITEM_ICON_CLASS } from "../CommandPalette.logic";
import { useWorkflowEnvironmentIds } from "../workflows/useWorkflowEnvironmentIds";
import { switchFactory } from "./factoryDraft";

/** "New factory run" in the command palette, or null where the composer would not offer Factory. */
export function useNewFactoryRunItem(input: {
  /** The project "New thread" starts from. */
  readonly projectRef: ScopedProjectRef | null;
  readonly handleNewThread: NewThreadHandler;
}): CommandPaletteActionItem | null {
  const gt = useGT();
  const { handleNewThread } = input;
  const projectRef = input.projectRef && readNewThreadProjectRef(input.projectRef);
  const environmentId = projectRef?.environmentId ?? null;
  const workflowEnvironmentIds = useWorkflowEnvironmentIds();
  const permitted = useAtomValue(serverEnvironment.startFactoryRun.permissionAtom(environmentId));
  if (!projectRef || !permitted || !workflowEnvironmentIds.includes(projectRef.environmentId)) {
    return null;
  }

  return {
    kind: "action",
    value: "action:new-factory-run",
    searchTerms: [
      "factory",
      "new factory run",
      "software factory",
      "planner",
      "implementer",
      "reviewer",
      "plan",
      "build",
      "review",
      "agents",
    ],
    title: gt`New factory run`,
    icon: <FactoryIcon className={ITEM_ICON_CLASS} />,
    run: async () => {
      const opened = await handleNewThread(projectRef);
      if (!opened) return;
      // Read now: load balancing can move the draft to another machine as soon as it opens.
      const draft = useComposerDraftStore.getState().getDraftSession(opened.draftId);
      if (!draft) return;
      const routeKey = scopedThreadKey(scopeThreadRef(draft.environmentId, draft.threadId));
      switchFactory(routeKey, opened.draftId, true);
    },
  };
}
