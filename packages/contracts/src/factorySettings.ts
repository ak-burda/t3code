// Apart from factory.ts, which imports modules that import the settings.
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";

import { ForwardCompatibleNullable, TrimmedString } from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";

export const FactoryRole = Schema.Literals(["planner", "implementer", "reviewer"]);
export type FactoryRole = typeof FactoryRole.Type;

// With the limits in factory.ts, this keeps the longest message to a role below what a provider
// turn accepts.
export const FACTORY_ROLE_INSTRUCTIONS_MAX_CHARS = 8_000;

/** Null for the project's model for new threads. An unreadable one counts as null. */
const RoleModel = ForwardCompatibleNullable(ModelSelection).pipe(
  Schema.withDecodingDefault(Effect.succeed(null)),
);

/** Text that is too long, as after an edit by hand, is cut: a run would not accept it. */
const RoleInstructions = Schema.Unknown.pipe(
  Schema.decodeTo(
    Schema.String,
    SchemaTransformation.transform<string, unknown>({
      decode: (raw) =>
        typeof raw === "string" ? raw.trim().slice(0, FACTORY_ROLE_INSTRUCTIONS_MAX_CHARS) : "",
      encode: (value) => value,
    }),
  ),
  Schema.withDecodingDefault(Effect.succeed("")),
);

const RoleModelPatch = Schema.optionalKey(Schema.NullOr(ModelSelection));
const RoleInstructionsPatch = Schema.optionalKey(
  TrimmedString.check(Schema.isMaxLength(FACTORY_ROLE_INSTRUCTIONS_MAX_CHARS)),
);

/** What new factory runs start with, as fields of `ServerSettings`. */
export const FACTORY_SETTINGS_FIELDS = {
  factoryPlannerModelSelection: RoleModel,
  factoryPlannerInstructions: RoleInstructions,
  factoryImplementerModelSelection: RoleModel,
  factoryImplementerInstructions: RoleInstructions,
  factoryReviewerModelSelection: RoleModel,
  factoryReviewerInstructions: RoleInstructions,
};
type FactorySettingKey = keyof typeof FACTORY_SETTINGS_FIELDS;

export const FACTORY_SETTINGS_PATCH_FIELDS = {
  factoryPlannerModelSelection: RoleModelPatch,
  factoryPlannerInstructions: RoleInstructionsPatch,
  factoryImplementerModelSelection: RoleModelPatch,
  factoryImplementerInstructions: RoleInstructionsPatch,
  factoryReviewerModelSelection: RoleModelPatch,
  factoryReviewerInstructions: RoleInstructionsPatch,
} satisfies Record<FactorySettingKey, unknown>;

export const FACTORY_ROLE_SETTING_KEYS = {
  planner: { model: "factoryPlannerModelSelection", instructions: "factoryPlannerInstructions" },
  implementer: {
    model: "factoryImplementerModelSelection",
    instructions: "factoryImplementerInstructions",
  },
  reviewer: { model: "factoryReviewerModelSelection", instructions: "factoryReviewerInstructions" },
} as const satisfies Record<
  FactoryRole,
  { readonly model: FactorySettingKey; readonly instructions: FactorySettingKey }
>;

export const FACTORY_MODEL_SELECTION_KEYS = [
  FACTORY_ROLE_SETTING_KEYS.planner.model,
  FACTORY_ROLE_SETTING_KEYS.implementer.model,
  FACTORY_ROLE_SETTING_KEYS.reviewer.model,
] as const;

export const isFactoryModelSelectionKey = (
  key: string,
): key is (typeof FACTORY_MODEL_SELECTION_KEYS)[number] =>
  FACTORY_MODEL_SELECTION_KEYS.some((candidate) => candidate === key);
