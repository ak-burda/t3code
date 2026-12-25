import { type ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  FACTORY_HOME_THREAD_PREFIX,
  FACTORY_TASK_MAX_CHARS,
  FACTORY_WORKFLOW_NAME,
  FACTORY_WORKFLOW_VERSION,
  type FactoryRoleSettings,
  type FactoryRunPayload,
  FactoryStartError,
  type FactoryStartInput,
  FactoryStartRefusedError,
  type FactoryStartResult,
  isFactoryHomeThreadId,
} from "@t3tools/contracts/factory";
import { FACTORY_ROLE_SETTING_KEYS, type FactoryRole } from "@t3tools/contracts/factorySettings";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { isProviderAvailable, type ServerProvider } from "@t3tools/contracts/server";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import type * as DocumentText from "../provider/DocumentText.ts";
import type * as ServerConfig from "../config.ts";
import { OrchestratorThreadAlreadyExistsError } from "../orchestration-v2/Orchestrator.ts";
import { isProviderCommand } from "../orchestration-v2/runOutput.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadMessageIntake from "../orchestration-v2/ThreadMessageIntake.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { subjectReference } from "../workflows/WorkflowForge.ts";
import * as WorkflowRuntime from "../workflows/WorkflowRuntime.ts";
import * as Workflows from "../workflows/Workflows.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import { plannerInstructions } from "./factoryBriefs.ts";

export class FactoryService extends Context.Service<
  FactoryService,
  {
    /**
     * Launches the home thread with the user's message, then starts the run about it. A repeat
     * with the same command id completes a start that stopped between the two.
     */
    readonly start: (
      input: FactoryStartInput,
    ) => Effect.Effect<FactoryStartResult, FactoryStartRefusedError | FactoryStartError>;
  }
>()("t3/factory/FactoryService") {}

const isThreadIdTaken = Schema.is(OrchestratorThreadAlreadyExistsError);

/** What is wrong with the request itself, whatever the state of the server. */
const inputProblem = ({ homeThreadId, message }: FactoryStartInput): string | null => {
  if (!isFactoryHomeThreadId(homeThreadId)) {
    return `A factory thread's id has to start with "${FACTORY_HOME_THREAD_PREFIX}".`;
  }
  if (message.text.trim() === "" && message.attachments.length === 0) {
    return "Describe the task, so the planner has something to plan.";
  }
  if (isProviderCommand(message)) {
    return "A provider command such as /compact or /goal cannot be planned, so write the task as a normal message.";
  }
  if (message.text.length > FACTORY_TASK_MAX_CHARS) {
    return `The task is ${message.text.length.toLocaleString("en-US")} characters long, and Factory takes at most ${FACTORY_TASK_MAX_CHARS.toLocaleString("en-US")}: shorten it or attach the rest as a file.`;
  }
  return null;
};

const make = Effect.gen(function* () {
  const launches = yield* ThreadLaunch.ThreadLaunchService;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;
  const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const taskFolders = yield* TaskFolders.TaskFolders;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const settings = yield* ServerSettings.ServerSettingsService;
  const workflows = yield* Workflows.Workflows;
  const intakeContext = yield* Effect.context<
    | ThreadLaunch.ThreadLaunchService
    | FileSystem.FileSystem
    | ServerConfig.ServerConfig
    | DocumentText.DocumentText
  >();

  /**
   * What each role runs with, as the run keeps it: later changes in Settings do not reach it.
   * `launched` is the model of a home thread that is already there, which its planner keeps.
   */
  const rolesForRun = Effect.fn("FactoryService.rolesForRun")(function* (
    input: FactoryStartInput,
    launched: ModelSelection | undefined,
  ) {
    const project = yield* projects.getById(input.projectId);
    if (Option.isNone(project)) {
      return yield* new FactoryStartRefusedError({
        message: "This project is no longer on this server, so pick another one.",
      });
    }
    const current = yield* settings.getSettings;
    const defaults = resolveProjectSettings(current, input.projectId, project.value).settings;
    const { selection } = resolveNewThreadModelSelection({
      defaultSelection: defaults.defaultModelSelection,
      fallbackSelection: defaults.fallbackModelSelection,
      providers: yield* providers.getProviders,
      settings: defaults,
      projectId: input.projectId,
      now: DateTime.toEpochMillis(yield* DateTime.now),
    });
    const roleSettings = Effect.fnUntraced(function* (
      role: FactoryRole,
      picked: ModelSelection | undefined,
    ) {
      const keys = FACTORY_ROLE_SETTING_KEYS[role];
      const model = picked ?? current[keys.model] ?? selection ?? launched;
      if (model === undefined) {
        return yield* new FactoryStartRefusedError({
          message: `This project has no default model for new threads, so pick a model for the ${role}.`,
        });
      }
      return { model, instructions: current[keys.instructions] } satisfies FactoryRoleSettings;
    });
    return {
      planner: yield* roleSettings("planner", launched ?? input.models.planner),
      implementer: yield* roleSettings("implementer", input.models.implementer),
      reviewer: yield* roleSettings("reviewer", input.models.reviewer),
    };
  });

  const checkProject = Effect.fn("FactoryService.checkProject")(function* (projectId: ProjectId) {
    const [isScratch, isPlainFolder, folders] = yield* Effect.all(
      [
        managedFolders.isScratchProject(projectId),
        launches.isNonGitProject(projectId),
        taskFolders.plan({ projectId }),
      ],
      { concurrency: "unbounded" },
    );
    if (folders !== null) {
      return yield* new FactoryStartRefusedError({
        message:
          "Factory works in one Git repository, so pick a project that has a single one and no worktree setup of its own.",
      });
    }
    if (isScratch || isPlainFolder) {
      return yield* new FactoryStartRefusedError({
        message: "Factory works in a Git worktree, so pick a project that is a Git repository.",
      });
    }
  });

  const checkModels = Effect.fn("FactoryService.checkModels")(function* (
    projectId: ProjectId,
    roles: FactoryRunPayload["roles"],
  ) {
    const known = yield* providers.getProviders;
    const problemOf = Effect.fnUntraced(function* (
      provider: ServerProvider | undefined,
      instanceId: ModelSelection["instanceId"],
    ) {
      if (provider === undefined) return `this server has no provider "${instanceId}"`;
      const name = provider.displayName ?? instanceId;
      if (!isProviderAvailable(provider)) return `${name} cannot run on this server`;
      if (
        !provider.enabled ||
        !(yield* threads.isProviderInstanceEnabledForProject({ projectId, instanceId }))
      ) {
        return `${name} is turned off for this project`;
      }
      // Not looked for yet, as right after the server started, is reported as a warning.
      return provider.installed || provider.status === "warning"
        ? null
        : `${name} is not installed on this server`;
    });
    for (const role of ["planner", "implementer", "reviewer"] as const) {
      const { instanceId } = roles[role].model;
      const problem = yield* problemOf(
        known.find((provider) => provider.instanceId === instanceId),
        instanceId,
      );
      if (problem !== null) {
        return yield* new FactoryStartRefusedError({
          message: `The ${role}'s model is not available, because ${problem}: pick another model or change it in Settings → Providers.`,
        });
      }
    }
  });

  const plannerRunOf = (threadId: ThreadId, { message: { messageId } }: FactoryStartInput) =>
    threads
      .getThreadRecords(threadId, ["runs"], { runForMessageId: messageId })
      .pipe(Effect.map(({ runs }) => runs.find((run) => run.userMessageId === messageId)));

  /** Launches the home thread, or takes up the launch that this command already made. */
  const launchHome = Effect.fn("FactoryService.launchHome")(function* (
    input: FactoryStartInput,
    planner: FactoryRoleSettings,
    alreadyLaunched: boolean,
  ) {
    const launch: ThreadLaunch.ThreadLaunchInput = {
      commandId: input.commandId,
      threadId: input.homeThreadId,
      projectId: input.projectId,
      title: input.title,
      ...(input.generateTitle === undefined ? {} : { generateTitle: input.generateTitle }),
      modelSelection: planner.model,
      runtimeMode: input.runtimeMode,
      interactionMode: "default",
      workspaceStrategy: yield* launches.resolveClientWorkspaceStrategy({
        commandId: input.commandId,
        threadId: input.homeThreadId,
        projectId: input.projectId,
        workspaceStrategy: input.workspaceStrategy,
      }),
      ...(input.group === undefined ? {} : { group: input.group }),
      initialMessage: {
        messageId: input.message.messageId,
        text: input.message.text,
        attachments: input.message.attachments,
        ...(input.message.context === undefined ? {} : { context: input.message.context }),
        instructions: plannerInstructions(planner.instructions),
      },
      createdBy: "user",
      creationSource: input.creationSource ?? "web",
    };
    // Does nothing for a launch that was accepted.
    yield* launches.checkWorktreeBase(launch);
    return yield* ThreadMessageIntake.launchThread(launch).pipe(
      Effect.provide(intakeContext),
      Effect.catchTags({
        // The first try may have used up an upload, and a replay never reads the files again.
        AttachmentClaimError: (error) =>
          alreadyLaunched ? launches.launch(launch) : Effect.fail(error),
      }),
    );
  });

  const logged = <E>(cancelling: Effect.Effect<void, E>) =>
    cancelling.pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not cancel the run of an archived or deleted factory thread", {
          cause,
        }),
      ),
    );
  /** Stops the agent at work too. A run that has ended stays as it is. */
  const cancelRunOf = Effect.fn("FactoryService.cancelRunOf")(function* (homeThreadId: ThreadId) {
    const runs = yield* workflows.list({ subject: homeThreadId });
    yield* Effect.forEach(
      runs.filter((run) => run.workflow === FACTORY_WORKFLOW_NAME && run.endedAt === null),
      ({ runId }) => workflows.cancel(runId, "Its factory thread was archived or deleted"),
      { discard: true },
    );
  });
  const cancelIfHomeIsGone = Effect.fn("FactoryService.cancelIfHomeIsGone")(function* (
    homeThreadId: ThreadId,
  ) {
    const home = yield* threads.getThreadShell(homeThreadId);
    if (home === null || home.deletedAt !== null || home.archivedAt !== null) {
      yield* cancelRunOf(homeThreadId);
    }
  });
  const cancelRunsWithoutHome = Effect.fn("FactoryService.cancelRunsWithoutHome")(function* () {
    for (const status of ["running", "waiting", "paused"] as const) {
      for (const { workflow, subject } of yield* workflows.list({ status })) {
        if (workflow !== FACTORY_WORKFLOW_NAME || subject === undefined) continue;
        yield* logged(cancelIfHomeIsGone(ThreadId.make(subject.key)));
      }
    }
  });
  // Nothing while workflows are off, when no run goes on and none can be cancelled.
  const anyRunActive = workflows.counts.pipe(
    Stream.filter(({ active }) => active > 0),
    Stream.runHead,
  );
  const cancelOnceOn = (homeThreadId: ThreadId): ReturnType<typeof cancelRunOf> =>
    cancelRunOf(homeThreadId).pipe(
      Effect.catchTags({
        WorkflowInputError: () =>
          Effect.andThen(
            anyRunActive,
            Effect.suspend(() => cancelOnceOn(homeThreadId)),
          ),
      }),
    );
  yield* forkParked(
    threads.streamReactorEvents("lifecycle").pipe(
      Stream.filter(
        (event) =>
          isFactoryHomeThreadId(event.threadId) &&
          (event.type === "thread.archived" || event.type === "thread.deleted"),
      ),
      Stream.mapEffect((event) => logged(cancelOnceOn(event.threadId)), {
        concurrency: "unbounded",
      }),
      Stream.runDrain,
      Effect.catchCause((cause) => Effect.logWarning("Factory event stream failed", { cause })),
    ),
  );
  // An event is missed when the server stops before the run is cancelled.
  yield* forkParked(logged(Effect.andThen(anyRunActive, cancelRunsWithoutHome())));

  const refused = (cause: { readonly message: string }) =>
    new FactoryStartRefusedError({ message: cause.message });
  const failed = (message: string) => (cause: unknown) => new FactoryStartError({ message, cause });

  const start = Effect.fn("FactoryService.start")(function* (input: FactoryStartInput) {
    const problem = inputProblem(input);
    if (problem !== null) return yield* new FactoryStartRefusedError({ message: problem });

    // With the thread there, a refusal would leave it without its run. So the state of the server
    // is only checked before that, and what still stops a repeat is no refusal.
    const alreadyLaunched = yield* threads.hasAcceptedReceipt(input.commandId);
    const { homeThreadId, projectId } = input;
    const earlierRun = alreadyLaunched
      ? yield* plannerRunOf(homeThreadId, input).pipe(
          Effect.mapError(failed("The factory thread could not be read, so try again.")),
        )
      : undefined;

    return yield* Effect.gen(function* () {
      // Asks the service, not the setting: with the setting on, its engine can still fail to start.
      yield* workflows.questions.pipe(
        Effect.catchTags({
          WorkflowInputError: () =>
            new FactoryStartRefusedError({
              message:
                "Factory needs Workflows, which is off on this server: turn it on in Settings → Labs → Workflows.",
            }),
        }),
      );
      const roles = yield* rolesForRun(input, earlierRun?.modelSelection);
      if (!alreadyLaunched) {
        yield* checkProject(projectId);
        yield* checkModels(projectId, roles);
      }

      // A client that goes away must not leave the thread without its run.
      return yield* Effect.uninterruptible(
        Effect.gen(function* () {
          const home = yield* launchHome(input, roles.planner, alreadyLaunched);
          const plannerRun =
            earlierRun ??
            home.projection.runs.find((run) => run.userMessageId === input.message.messageId);
          if (plannerRun === undefined) {
            return yield* new FactoryStartError({
              message: "The factory thread has no turn for this task, so start a new one.",
            });
          }
          const payload: FactoryRunPayload = {
            homeThreadId,
            plannerRunId: plannerRun.id,
            projectId,
            task: input.message.text,
            runtimeMode: input.runtimeMode,
            roles,
          };
          const { runId } = yield* workflows
            .start(FACTORY_WORKFLOW_NAME, payload, {
              idempotencyKey: homeThreadId,
              version: FACTORY_WORKFLOW_VERSION,
              subject: subjectReference("A factory run", { threadId: homeThreadId }),
            })
            .pipe(
              Effect.mapError(
                failed("The factory thread is there, but its run did not start, so try again."),
              ),
            );
          // It may have gone while it was launched, when there was no run to cancel yet.
          yield* logged(cancelIfHomeIsGone(homeThreadId));
          return {
            homeThreadId,
            runId,
            ...(home.sequence === undefined ? {} : { sequence: home.sequence }),
          };
        }),
      );
    }).pipe(
      Effect.catchTags({
        AttachmentClaimError: refused,
        TaskFolderError: refused,
        ThreadLaunchBaseRefError: refused,
        ThreadLaunchBaseRefRequiredError: refused,
        ThreadLaunchBranchConflictError: refused,
        ThreadLaunchBranchExistsError: refused,
        ThreadLaunchNotRepositoryError: refused,
        ThreadLaunchRepositoryUnusableError: refused,
        ThreadManagementProviderInstanceDisabledError: refused,
        ProjectOperationError: failed("The project could not be read, so try again."),
        ServerSettingsError: failed("The server's settings could not be read, so try again."),
        ThreadLaunchError: (error) =>
          isThreadIdTaken(error.cause)
            ? new FactoryStartRefusedError({
                message: "Another thread already has this id, so start from a new draft.",
              })
            : failed("The factory thread could not be started, so try again.")(error),
      }),
      Effect.mapError((error) =>
        alreadyLaunched && error._tag === "FactoryStartRefusedError"
          ? new FactoryStartError({ message: error.message })
          : error,
      ),
    );
  });

  return FactoryService.of({ start });
});

export const layer = Layer.effect(FactoryService, make);

/** The factory definition, loaded only once workflows are turned on. */
export const layerBuiltInWorkflows = Layer.effect(
  WorkflowRuntime.BuiltInWorkflows,
  Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    const driver = yield* GitVcsDriver.GitVcsDriver;
    return Effect.gen(function* () {
      const [{ FactoryNoWorktreeError, makeFactoryWorkflow }, FactoryGit] = yield* Effect.promise(
        () => Promise.all([import("./factoryWorkflow.ts"), import("./factoryGit.ts")]),
      );
      const git = yield* FactoryGit.FactoryGit.pipe(
        Effect.provide(FactoryGit.layer),
        Effect.provideService(GitVcsDriver.GitVcsDriver, driver),
      );
      return [
        makeFactoryWorkflow({
          git,
          readHome: Effect.fn("FactoryService.readHome")(function* (threadId) {
            // A failed read is no answer: as a defect the step is tried again.
            const home = yield* threads.getThreadShell(threadId).pipe(Effect.orDie);
            if (home === null || home.deletedAt !== null || home.worktreePath === null) {
              return yield* new FactoryNoWorktreeError({ threadId });
            }
            return { worktreePath: home.worktreePath, branch: home.branch };
          }),
        }),
      ];
    });
  }),
);
