import type { FactoryRole } from "@t3tools/contracts/factorySettings";
import { msg } from "gt-react";

interface FactoryRoleCopy {
  readonly title: string;
  readonly description: string;
  readonly modelLabel: string;
  readonly resetModel: string;
  readonly instructionsTitle: string;
  readonly resetInstructions: string;
  readonly placeholder: string;
}

export const FACTORY_ROLES: ReadonlyArray<FactoryRole> = ["planner", "implementer", "reviewer"];

export const FACTORY_ROLE_COPY: Record<FactoryRole, FactoryRoleCopy> = {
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
