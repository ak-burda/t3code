import {
  FACTORY_ROLE_INSTRUCTIONS_MAX_CHARS,
  FACTORY_ROLE_SETTING_KEYS,
  type FactoryRole,
} from "@t3tools/contracts/factorySettings";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { createModelSelection, pickModelSelection } from "@t3tools/shared/model";
import { msg, T, useGT, useMessages } from "gt-react";
import { useRef } from "react";

import { getCustomModelOptionsByInstance } from "../../modelSelection";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { useEnvironmentProvidersIgnoringCheckedAt } from "../../state/environments";
import { EMPTY_SERVER_PROVIDERS } from "../../state/server";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { TraitsPicker } from "../chat/TraitsPicker";
import { resolveDefaultModelSettingsPresentation } from "../settings/ProjectDefaultsSettings.logic";
import { useSettingsScope } from "../settings/SettingsScopeContext";
import {
  SETTINGS_PICKER_TRIGGER_CLASSNAME,
  SettingResetButton,
  SettingsInertControl,
  SettingsRow,
  useSettingsControlLock,
} from "../settings/settingsLayout";
import { useSearchableSetting } from "../settings/settingsSearch";
import { useScopedModelDisabledReason } from "../settings/useScopedModelAvailability";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "../settings/useScopedSettings";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";

interface RoleCopy {
  readonly title: string;
  readonly description: string;
  readonly modelLabel: string;
  readonly resetModel: string;
  readonly instructionsTitle: string;
  readonly resetInstructions: string;
  readonly placeholder: string;
}

const ROLE_COPY: Record<FactoryRole, RoleCopy> = {
  planner: {
    title: msg("Planner"),
    description: msg("Reads the code, writes the plan you approve, and sums up the finished work."),
    modelLabel: msg("Planner model"),
    resetModel: msg("Reset planner model to default"),
    instructionsTitle: msg("Planner instructions"),
    resetInstructions: msg("Reset planner instructions to default"),
    placeholder: msg("Keep plans short. Name the files that change."),
  },
  implementer: {
    title: msg("Implementer"),
    description: msg(
      "Builds the approved plan, commits the work, and fixes what the review finds.",
    ),
    modelLabel: msg("Implementer model"),
    resetModel: msg("Reset implementer model to default"),
    instructionsTitle: msg("Implementer instructions"),
    resetInstructions: msg("Reset implementer instructions to default"),
    placeholder: msg("Make small commits. Add tests for new behavior."),
  },
  reviewer: {
    title: msg("Code reviewer"),
    description: msg(
      "Checks the commits against the task and the plan, and starts fresh each round.",
    ),
    modelLabel: msg("Code reviewer model"),
    resetModel: msg("Reset code reviewer model to default"),
    instructionsTitle: msg("Code reviewer instructions"),
    resetInstructions: msg("Reset code reviewer instructions to default"),
    placeholder: msg("Look at error handling and missing tests first."),
  },
};

/** What new factory runs start with. Factory needs Workflows, so its settings show only with it. */
export function FactorySettingsSection() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const workflowsEnabled = useScopedSettings((settings) => settings.workflowsEnabled);
  if (!workflowsEnabled) return null;
  return (
    <>
      <SettingsRow
        {...searchableSetting("factory")}
        description={gt`A workflow that plans a task, builds it, and reviews it until the review passes. Changes here apply to new runs.`}
      />
      <div className="mx-3 border-l-2 border-border/60 sm:mx-4">
        <RoleModelRow role="planner" />
        <RoleInstructionsRow role="planner" />
        <RoleModelRow role="implementer" />
        <RoleInstructionsRow role="implementer" />
        <RoleModelRow role="reviewer" />
        <RoleInstructionsRow role="reviewer" />
      </div>
    </>
  );
}

function RoleModelRow({ role }: { readonly role: FactoryRole }) {
  const gt = useGT();
  const m = useMessages();
  const copy = ROLE_COPY[role];
  const settingKey = FACTORY_ROLE_SETTING_KEYS[role].model;
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const mixed = useScopedSettingsMixed([settingKey]);
  const { environment, target } = useSettingsScope();
  const providersByEnvironment = useEnvironmentProvidersIgnoringCheckedAt();
  const environmentId = environment?.environmentId ?? null;
  const projectId = target?.projectId ?? null;
  const providers =
    (environmentId === null ? undefined : providersByEnvironment.get(environmentId)) ??
    EMPTY_SERVER_PROVIDERS;
  const entries = providerInstanceEntriesFor(providers, settings, projectId);
  const configured = settings[settingKey];
  const { selection, providerNote } = resolveDefaultModelSettingsPresentation(
    {
      entries,
      providers,
      settings: {
        ...settings,
        defaultModelSelection: configured ?? settings.defaultModelSelection,
      },
      projectId,
    },
    m,
  );
  const activeEntry = entries.find((entry) => entry.instanceId === selection?.instanceId);
  const disabledReason = useScopedModelDisabledReason(settingKey, settings, entries);
  const setModel = (next: ModelSelection) => {
    const reason = disabledReason(next.instanceId, next.model);
    if (reason) {
      toastManager.add({ type: "error", title: gt`Model not saved`, description: reason });
      return;
    }
    updateSettings({ [settingKey]: next });
  };

  return (
    <SettingsRow
      serverScoped
      settingKeys={[settingKey]}
      title={m(copy.title)}
      description={m(copy.description)}
      status={configured !== null && !mixed ? providerNote : null}
      resetAction={
        mixed || configured !== null ? (
          <SettingResetButton
            ariaLabel={m(copy.resetModel)}
            onClick={() => updateSettings({ [settingKey]: null })}
          />
        ) : null
      }
      control={
        selection ? (
          <div className="flex min-w-0 flex-wrap items-center justify-end gap-1.5">
            <ProviderModelPicker
              environmentId={environmentId}
              activeInstanceId={selection.instanceId}
              model={selection.model}
              lockedProvider={null}
              instanceEntries={entries}
              modelOptionsByInstance={getCustomModelOptionsByInstance(
                settings,
                providers,
                selection.instanceId,
                selection.model,
              )}
              triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
              triggerAriaLabel={m(copy.modelLabel)}
              {...(mixed
                ? { triggerLabel: gt({ context: "values differ across targets" })`Mixed` }
                : configured === null
                  ? { triggerLabel: gt`Project default` }
                  : {})}
              getModelDisabledReason={disabledReason}
              onInstanceModelChange={(instanceId, model) =>
                setModel(pickModelSelection(mixed ? null : configured, instanceId, model))
              }
            />
            {configured !== null && !mixed && providerNote === null && activeEntry ? (
              <TraitsPicker
                provider={activeEntry.driverKind}
                models={activeEntry.models}
                model={selection.model}
                modelOptions={selection.options ?? []}
                allowPromptInjectedEffort={false}
                triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                onModelOptionsChange={(options) =>
                  setModel(createModelSelection(selection.instanceId, selection.model, options))
                }
              />
            ) : null}
          </div>
        ) : (
          <span className="text-sm text-muted-foreground">
            <T>No providers available</T>
          </span>
        )
      }
    />
  );
}

function RoleInstructionsRow({ role }: { readonly role: FactoryRole }) {
  const gt = useGT();
  const m = useMessages();
  const copy = ROLE_COPY[role];
  const settingKey = FACTORY_ROLE_SETTING_KEYS[role].instructions;
  const saved = useScopedSettings((settings) => settings[settingKey]);
  const updateSettings = useUpdateScopedSettings();
  const mixed = useScopedSettingsMixed([settingKey]);
  const { targets } = useSettingsScope();
  const scopeKey = targets.map((target) => `${target.environmentId}:${target.projectId}`).join(",");
  const edited = useRef(false);
  const lock = useSettingsControlLock({ serverScoped: true, settingKeys: [settingKey] });
  const field = (
    <Textarea
      key={`${scopeKey}:${mixed}:${saved}`}
      aria-label={m(copy.instructionsTitle)}
      maxLength={FACTORY_ROLE_INSTRUCTIONS_MAX_CHARS}
      rows={2}
      defaultValue={mixed ? "" : saved}
      placeholder={
        mixed
          ? gt`Mixed. Enter instructions to apply to all selected targets.`
          : m(copy.placeholder)
      }
      onChange={() => {
        edited.current = true;
      }}
      onBlur={(event) => {
        const value = event.target.value.trim();
        if (edited.current && (mixed || value !== saved)) updateSettings({ [settingKey]: value });
        edited.current = false;
      }}
    />
  );

  return (
    <SettingsRow
      serverScoped
      settingKeys={[settingKey]}
      title={m(copy.instructionsTitle)}
      resetAction={
        mixed || saved !== "" ? (
          <SettingResetButton
            ariaLabel={m(copy.resetInstructions)}
            onClick={() => updateSettings({ [settingKey]: "" })}
          />
        ) : null
      }
    >
      <div className="mt-2 max-w-2xl pb-2">
        {/* The row itself only locks its field while the environment cannot be changed at all. */}
        {lock.reason !== undefined && !lock.unavailable ? (
          <SettingsInertControl reason={lock.reason} className="block w-full">
            {field}
          </SettingsInertControl>
        ) : (
          field
        )}
      </div>
    </SettingsRow>
  );
}
