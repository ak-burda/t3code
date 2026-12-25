import type { FactoryStartInput } from "@t3tools/contracts/factory";
import type { FactoryRole } from "@t3tools/contracts/factorySettings";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import * as Atom from "effect/reactivity/Atom";

import { appAtomRegistry } from "../../rpc/atomRegistry";

export interface FactoryDraft {
  readonly on: boolean;
  /** Only the models picked for this run. A role left out follows Settings. */
  readonly models: FactoryStartInput["models"];
}

const FACTORY_OFF: FactoryDraft = { on: false, models: {} };

// Kept per route like the several-model selections, so it survives leaving the draft but no reload.
export const factoryDraftAtom = Atom.family((_routeKey: string) =>
  Atom.make(FACTORY_OFF).pipe(Atom.keepAlive),
);

export function withRoleModel(
  draft: FactoryDraft,
  role: FactoryRole,
  selection: ModelSelection | null,
): FactoryDraft {
  const { [role]: _previous, ...models } = draft.models;
  return { ...draft, models: selection === null ? models : { ...models, [role]: selection } };
}

export function carryFactoryDraft(fromRouteKey: string, toRouteKey: string) {
  appAtomRegistry.set(
    factoryDraftAtom(toRouteKey),
    appAtomRegistry.get(factoryDraftAtom(fromRouteKey)),
  );
}
