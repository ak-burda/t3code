import { useAtomValue } from "@effect/atom-react";
import type { WorktreeRepositoryChoice } from "@t3tools/client-runtime/state/thread-repositories";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { FACTORY_ROLE_SETTING_KEYS, type FactoryRole } from "@t3tools/contracts/factorySettings";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { UnifiedSettings } from "@t3tools/contracts/settings";
import { useGT, useMessages } from "gt-react";

import { type ComposerThreadTarget, composerTargetKey } from "../../composerDraftStore";
import { getAppModelOptionsForInstance } from "../../modelSelection";
import type { ProviderInstanceEntry } from "../../providerInstances";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { serverEnvironment } from "../../state/server";
import { draftFanoutSelectionsAtom, resolveMultipleModelTargets } from "../chat/chatViewSend";
import { cancelHeldComposerSend } from "../chat/preparingComposerImages";
import { resolveDefaultModelSettingsPresentation } from "../settings/ProjectDefaultsSettings.logic";
import { factoryDraftAtom, withRoleModel } from "./factoryDraft";
import { FACTORY_ROLE_COPY, FACTORY_ROLES } from "./factoryRoles";

export interface FactoryRoleModel {
  readonly role: FactoryRole;
  /** What the role runs with: this run's pick, else the one from Settings, else the project's. */
  readonly selection: ModelSelection | null;
  readonly entry: ProviderInstanceEntry | undefined;
  readonly source: "run" | "settings" | "project";
  /** Why the role cannot run with it. */
  readonly problem: string | null;
}

/** Factory on a new thread's draft: whether it is offered, whether it is on, and its models. */
export function useFactoryComposer(input: {
  readonly environmentId: EnvironmentId;
  readonly routeThreadKey: string;
  readonly composerDraftTarget: ComposerThreadTarget;
  readonly isNewThread: boolean;
  readonly project: EnvironmentProject | null;
  readonly isGitProject: boolean;
  /** Null while the project's tracked folders are unknown; the server checks again. */
  readonly worktreeChoices: ReadonlyArray<WorktreeRepositoryChoice> | null;
  readonly settings: UnifiedSettings;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly entries: ReadonlyArray<ProviderInstanceEntry>;
  readonly projectModelSelection: ModelSelection | null;
}) {
  const gt = useGT();
  const m = useMessages();
  const { routeThreadKey, composerDraftTarget, project, settings, providers, entries } = input;
  const draftAtom = factoryDraftAtom(routeThreadKey);
  const draft = useAtomValue(draftAtom);
  const permitted = useAtomValue(
    serverEnvironment.startFactoryRun.permissionAtom(input.environmentId),
  );
  const on = input.isNewThread && draft.on;

  // Off for nearly every thread, so nothing is resolved then.
  const roles = (on ? FACTORY_ROLES : []).map((role): FactoryRoleModel => {
    const picked = draft.models[role];
    const configured = settings[FACTORY_ROLE_SETTING_KEYS[role].model];
    const { selection, providerNote } = resolveDefaultModelSettingsPresentation(
      {
        entries,
        providers,
        settings: {
          ...settings,
          defaultModelSelection: picked ?? configured ?? input.projectModelSelection,
        },
        projectId: project?.id ?? null,
      },
      m,
    );
    const source = picked ? "run" : configured ? "settings" : "project";
    const entry = entries.find((candidate) => candidate.instanceId === selection?.instanceId);
    if (selection === null) return { role, selection, entry, source, problem: gt`Pick a model.` };
    const [target] = resolveMultipleModelTargets(
      { selections: [selection], providerInstanceEntries: entries, messageText: "" },
      m,
    );
    if (providerNote !== null || !target || "error" in target) {
      const problem = providerNote ?? (target && "error" in target ? target.error : null);
      return { role, selection, entry, source, problem };
    }
    const gone =
      entry !== undefined &&
      getAppModelOptionsForInstance(settings, entry, selection.model).some(
        (option) => option.slug === selection.model && option.isUnavailable,
      );
    return {
      role,
      selection: target.selection,
      entry,
      source,
      problem: gone ? gt`${{ model: selection.model }} is no longer available.` : null,
    };
  });

  const unavailableReason = !settings.workflowsEnabled
    ? gt`Factory needs Workflows, which is off on this machine.`
    : project === null
      ? gt`Choose a project first.`
      : !input.isGitProject
        ? gt`Factory needs a project that is a Git repository.`
        : input.worktreeChoices?.some((choice) => choice.repositoryPath !== project.workspaceRoot)
          ? gt`Factory needs a project with a single Git repository.`
          : null;
  const blockedRole = roles.find((role) => role.problem !== null);

  const cancelHeldSend = () => cancelHeldComposerSend(composerTargetKey(composerDraftTarget));
  const setOn = (next: boolean) => {
    cancelHeldSend();
    // A run is one thread, so it takes the place of several models at once.
    if (next) appAtomRegistry.set(draftFanoutSelectionsAtom(routeThreadKey), null);
    appAtomRegistry.update(draftAtom, (current) => ({ ...current, on: next }));
  };
  /** Null goes back to the model from Settings or the project. */
  const setModel = (role: FactoryRole, selection: ModelSelection | null) => {
    cancelHeldSend();
    appAtomRegistry.update(draftAtom, (current) => withRoleModel(current, role, selection));
  };

  return {
    // Once on, it stays in view on a machine without Workflows, so it can be turned off again.
    offered: on || (input.isNewThread && permitted && settings.workflowsEnabled),
    on,
    unavailableReason,
    sendBlockReason: !on
      ? null
      : (unavailableReason ??
        (blockedRole
          ? gt`${{ role: m(FACTORY_ROLE_COPY[blockedRole.role].title) }}: ${{ reason: blockedRole.problem ?? "" }}`
          : null)),
    roles,
    /** The models the run uses, for what depends on every model a send runs. Null while off. */
    selections: on ? roles.flatMap(({ selection }) => (selection ? [selection] : [])) : null,
    /** What the start sends: roles left out follow Settings on the server. */
    changedModels: Object.fromEntries(
      roles.flatMap(({ role, source, selection }) =>
        source === "run" && selection ? [[role, selection]] : [],
      ),
    ) as typeof draft.models,
    environmentId: input.environmentId,
    settings,
    providers,
    entries,
    setOn,
    setModel,
  };
}

export type FactoryComposer = ReturnType<typeof useFactoryComposer>;
