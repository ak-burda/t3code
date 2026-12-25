import { createModelSelection, pickModelSelection } from "@t3tools/shared/model";
import { T, useGT, useMessages } from "gt-react";
import { CircleAlertIcon, FactoryIcon, Undo2Icon } from "lucide-react";

import { ComposerHandleContext } from "../../composerHandleContext";
import { getCustomModelOptionsByInstance } from "../../modelSelection";
import {
  ComposerControl,
  ComposerControlIcon,
  type ComposerControlSize,
} from "../chat/ComposerControl";
import { useComposerMenuProps } from "../chat/composerEventScope";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { TraitsPicker } from "../chat/TraitsPicker";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { FACTORY_ROLE_COPY } from "./factoryRoles";
import type { FactoryComposer, FactoryRoleModel } from "./useFactoryComposer";

export function FactorySwitch({
  factory,
  size,
  disabled,
}: {
  readonly factory: FactoryComposer;
  readonly size: ComposerControlSize;
  readonly disabled: boolean;
}) {
  const gt = useGT();
  const { on, setOn, unavailableReason } = factory;
  // Turning it off always works; a native `disabled` would hide the tooltip with the reason.
  const blocked = !on && unavailableReason !== null;
  return (
    <SharedTooltipTrigger
      render={
        <ComposerControl
          size={size}
          aria-label={gt`Factory`}
          aria-pressed={on}
          aria-disabled={blocked || undefined}
          aria-description={unavailableReason ?? undefined}
          data-resting-fixed
          disabled={disabled}
          className="aria-disabled:cursor-default aria-disabled:opacity-64"
          onClick={() => {
            if (!blocked) setOn(!on);
          }}
        />
      }
      label={
        unavailableReason ??
        gt`Factory plans your task, waits for your approval, then builds and reviews it.`
      }
    >
      <ComposerControlIcon icon={FactoryIcon} size={size} />
      {size === "sm" ? (
        <span>
          <T>Factory</T>
        </span>
      ) : null}
    </SharedTooltipTrigger>
  );
}

/** Takes the model picker's place, and its shortcut, while Factory is on. */
export function FactoryModelsControl({
  factory,
  size,
  disabled,
  open,
  onOpenChange,
}: {
  readonly factory: FactoryComposer;
  readonly size: ComposerControlSize;
  readonly disabled: boolean;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const gt = useGT();
  const menuProps = useComposerMenuProps();
  const hasProblem = factory.roles.some((role) => role.problem !== null);
  const icons = factory.entries.filter((entry) =>
    factory.roles.some((role) => role.entry?.instanceId === entry.instanceId),
  );
  return (
    <Popover open={open && !disabled} onOpenChange={onOpenChange}>
      <PopoverTrigger
        render={
          <ComposerControl
            size={size}
            disabled={disabled}
            aria-label={gt`Factory models`}
            data-chat-provider-model-picker="true"
            className="min-w-13 shrink data-popup-open:bg-accent data-popup-open:text-foreground"
          />
        }
      >
        {hasProblem ? (
          <CircleAlertIcon className="text-warning" />
        ) : (
          <span className="flex shrink-0 items-center -space-x-1" aria-hidden="true">
            {icons.map((entry) => (
              <ProviderInstanceIcon
                key={entry.instanceId}
                driverKind={entry.driverKind}
                displayName={entry.displayName}
                accentColor={entry.accentColor}
                acpRegistryAgentId={entry.acpRegistryAgentId}
                acpRegistryIconUrl={entry.acpRegistryIconUrl}
                className="size-4 rounded-full bg-(--chat-composer-glass-surface,var(--background)) ring-2 ring-(--chat-composer-glass-surface,var(--background))"
                iconClassName="size-4"
              />
            ))}
          </span>
        )}
        <span className="min-w-0 truncate" data-chat-provider-model-picker-label="true">
          <T>Models</T>
        </span>
      </PopoverTrigger>
      <PopoverPopup align="end" width="lg" {...menuProps}>
        {/* A closing role picker returns focus to its own trigger; in the composer it would go to
            the editor, which closes this popup. */}
        <ComposerHandleContext value={null}>
          <div className="flex flex-col gap-3">
            <p className="text-xs text-muted-foreground">
              <T>Models for this run. Settings stay as they are.</T>
            </p>
            {factory.roles.map((role) => (
              <FactoryRoleRow key={role.role} factory={factory} role={role} />
            ))}
          </div>
        </ComposerHandleContext>
      </PopoverPopup>
    </Popover>
  );
}

function FactoryRoleRow({
  factory,
  role: { role, selection, entry, source, problem },
}: {
  readonly factory: FactoryComposer;
  readonly role: FactoryRoleModel;
}) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId, entries, providers, settings, setModel } = factory;
  const copy = FACTORY_ROLE_COPY[role];
  const activeInstanceId = selection?.instanceId ?? entries[0]?.instanceId;
  return (
    <div className="flex flex-col gap-1">
      <div className="flex min-h-7 items-center gap-1.5">
        <span className="text-sm font-medium">{m(copy.title)}</span>
        <span className="text-xs text-muted-foreground">
          {source === "run"
            ? gt`This run`
            : source === "settings"
              ? gt`From Settings`
              : gt`Project default`}
        </span>
        {source === "run" ? (
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            className="ms-auto"
            aria-label={m(copy.resetModel)}
            onClick={() => setModel(role, null)}
          >
            <Undo2Icon />
          </Button>
        ) : null}
      </div>
      {activeInstanceId ? (
        <div className="flex min-w-0 flex-wrap items-center gap-1">
          <ProviderModelPicker
            environmentId={environmentId}
            activeInstanceId={activeInstanceId}
            model={selection?.model ?? ""}
            lockedProvider={null}
            isComposerOwned
            instanceEntries={entries}
            modelOptionsByInstance={getCustomModelOptionsByInstance(
              settings,
              providers,
              selection?.instanceId,
              selection?.model,
            )}
            triggerAriaLabel={m(copy.modelLabel)}
            onInstanceModelChange={(instanceId, model) =>
              setModel(role, pickModelSelection(selection, instanceId, model))
            }
          />
          {selection && entry && problem === null ? (
            <TraitsPicker
              provider={entry.driverKind}
              models={entry.models}
              model={selection.model}
              modelOptions={selection.options ?? []}
              allowPromptInjectedEffort={false}
              onModelOptionsChange={(options) =>
                setModel(role, createModelSelection(selection.instanceId, selection.model, options))
              }
            />
          ) : null}
        </div>
      ) : null}
      {problem ? <p className="text-xs text-destructive">{problem}</p> : null}
    </div>
  );
}
