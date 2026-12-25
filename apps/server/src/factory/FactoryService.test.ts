import { assert, it } from "@effect/vitest";
import { CommandId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ChatAttachmentId } from "@t3tools/contracts/chatAttachment";
import {
  FACTORY_TASK_MAX_CHARS,
  FactoryRunPayload,
  type FactoryStartInput,
} from "@t3tools/contracts/factory";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import { createPendingAttachmentId } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadIssueService from "../orchestration-v2/ThreadIssueService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as WorkflowForge from "../workflows/WorkflowForge.ts";
import * as WorkflowRuntime from "../workflows/WorkflowRuntime.ts";
import * as Workflows from "../workflows/Workflows.ts";
import { plannerInstructions } from "./factoryBriefs.ts";
import * as FactoryService from "./FactoryService.ts";

const model = (instanceId: string, name: string) => ({
  instanceId: ProviderInstanceId.make(instanceId),
  model: name,
});
const codex = model("codex", "gpt-5.5");
const claude = model("claudeAgent", "claude-opus-5-6");

const provider = (instanceId: string, fields: Partial<ServerProvider> = {}): ServerProvider => ({
  instanceId: ProviderInstanceId.make(instanceId),
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-01-01T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
  ...fields,
});

const codexAdapter: ProviderAdapter.ProviderAdapter["Service"] = {
  instanceId: codex.instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("no provider runs in these tests"),
};

/** The real launch, orchestrator and workflow engine over one database. No turn ever starts. */
const makeFixture = (options: {
  readonly settings: Parameters<typeof ServerSettings.layerTest>[0];
  readonly providers?: ReadonlyArray<ServerProvider>;
  readonly start?: (
    start: Workflows.Workflows["Service"]["start"],
  ) => Workflows.Workflows["Service"]["start"];
  readonly onListRefused?: Effect.Effect<unknown>;
}) => {
  /** How often the built-in definitions were asked for. */
  const loads = { count: 0 };
  const layerServices = Layer.mergeAll(
    Layer.effect(
      ProviderRegistry.ProviderRegistry,
      Effect.map(ProviderRegistry.ProviderRegistry, (empty) =>
        ProviderRegistry.ProviderRegistry.of({
          ...empty,
          getProviders: Effect.succeed(
            options.providers ?? [provider("codex"), provider("claudeAgent")],
          ),
        }),
      ),
    ),
    Layer.succeed(WorkflowForge.WorkflowForge, WorkflowForge.unavailable),
    ThreadIssueService.layer,
    DocumentText.layer,
  ).pipe(
    Layer.provideMerge(
      McpToolkitSupport.makeMcpTestBaseLayer({
        prefix: "t3-factory-start-",
        name: "factory-start",
        adapterRegistry: ProviderAdapterRegistry.layerFromAdapters([codexAdapter]),
        settings: options.settings,
      }),
    ),
  );
  const layerBuiltIn = Layer.effect(
    WorkflowRuntime.BuiltInWorkflows,
    Effect.map(WorkflowRuntime.BuiltInWorkflows, (builtIn) =>
      Effect.suspend(() => {
        loads.count += 1;
        return builtIn;
      }),
    ),
  ).pipe(Layer.provide(FactoryService.layerBuiltInWorkflows));
  const layerWorkflows = Layer.effect(
    Workflows.Workflows,
    Effect.map(Workflows.Workflows, (workflows) =>
      Workflows.Workflows.of({
        ...workflows,
        start: options.start?.(workflows.start) ?? workflows.start,
        list: (filter) =>
          workflows.list(filter).pipe(Effect.tapError(() => options.onListRefused ?? Effect.void)),
      }),
    ),
  ).pipe(Layer.provide(WorkflowRuntime.layer.pipe(Layer.provide(layerBuiltIn))));
  const layerServer = layerWorkflows.pipe(Layer.provideMerge(layerServices));
  const layer = FactoryService.layer.pipe(Layer.provideMerge(layerServer));
  return { loads, layer, layerServer };
};

const makeProject = Effect.fn("factoryTest.makeProject")(function* (
  name: string,
  repositories: ReadonlyArray<string>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const projects = yield* ProjectService.ProjectService;
  const root = yield* fileSystem.realPath(
    yield* fileSystem.makeTempDirectoryScoped({ prefix: `t3-factory-${name}-` }),
  );
  for (const repository of repositories) {
    const cwd = path.join(root, repository);
    yield* fileSystem.makeDirectory(cwd, { recursive: true });
    for (const args of [
      ["init", "-b", "main"],
      ["config", "user.email", "factory@example.test"],
      ["config", "user.name", "Factory"],
      ["commit", "--allow-empty", "-m", "initial"],
    ]) {
      yield* git.execute({ operation: "factory-test", cwd, args });
    }
  }
  const { id } = yield* projects.create({
    commandId: CommandId.make(`create-${name}`),
    projectId: ProjectId.make(`project-${name}`),
    title: name,
    workspaceRoot: root,
    trackedFolders: repositories
      .filter((repository) => repository !== ".")
      .map((repository) => ({ name: repository, path: path.join(root, repository) })),
  });
  return id;
});

const startInput = (
  projectId: ProjectId,
  {
    message,
    ...fields
  }: Omit<Partial<FactoryStartInput>, "message"> & {
    readonly message?: Partial<FactoryStartInput["message"]>;
  } = {},
): FactoryStartInput => ({
  commandId: CommandId.make("start-1"),
  homeThreadId: ThreadId.make("factory-home"),
  projectId,
  title: "Add dark mode",
  runtimeMode: "full-access",
  workspaceStrategy: { type: "worktree", baseRef: "main" },
  models: {},
  message: {
    messageId: MessageId.make("message-1"),
    text: "Add dark mode",
    attachments: [],
    ...message,
  },
  ...fields,
});

const decodePayload = Schema.decodeUnknownEffect(Schema.fromJsonString(FactoryRunPayload));

/** Every thread and run there is, with what each run was started with. */
const everything = Effect.gen(function* () {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const workflows = yield* Workflows.Workflows;
  const sql = yield* SqlClient.SqlClient;
  return {
    threads: (yield* threads.listProjectThreads({ includeSubagents: true })).map(({ id }) => id),
    runs: yield* Effect.forEach(yield* workflows.list(), ({ runId, workflow, subject }) =>
      sql<{
        input: string;
      }>`SELECT input_json AS input FROM workflow_runs WHERE run_id = ${runId}`.pipe(
        Effect.flatMap(([row]) => decodePayload(row?.input)),
        Effect.map((payload) => ({ runId, workflow, subject: subject?.key, payload })),
      ),
    ),
  };
});

const enabled = { workflowsEnabled: true, defaultModelSelection: codex } as const;

it.live(
  "the same start twice is one thread and one run, with the models it was started with",
  () => {
    // Neither provider was looked for yet, as right after the server started.
    const unchecked = { installed: false, status: "warning" } as const;
    const { layer, loads } = makeFixture({
      settings: {
        ...enabled,
        factoryPlannerInstructions: "Keep it short.",
        factoryImplementerModelSelection: claude,
        factoryReviewerModelSelection: codex,
        factoryReviewerInstructions: "Look for races.",
      },
      providers: [provider("codex", unchecked), provider("claudeAgent", unchecked)],
    });
    return Effect.gen(function* () {
      const factory = yield* FactoryService.FactoryService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const settings = yield* ServerSettings.ServerSettingsService;
      const input = startInput(yield* makeProject("repo", ["."]), { models: { reviewer: claude } });
      assert.equal(loads.count, 1);

      const first = yield* factory.start(input);
      yield* settings.updateSettings({
        factoryPlannerInstructions: "",
        factoryImplementerModelSelection: null,
      });
      assert.deepStrictEqual(yield* factory.start(input), first);

      const home = yield* threads.getThreadProjection(input.homeThreadId);
      assert.deepStrictEqual(yield* everything, {
        threads: [input.homeThreadId],
        runs: [
          {
            runId: first.runId,
            workflow: "t3-factory",
            subject: input.homeThreadId,
            payload: {
              homeThreadId: input.homeThreadId,
              plannerRunId: home.runs[0]!.id,
              projectId: input.projectId,
              task: "Add dark mode",
              runtimeMode: "full-access",
              roles: {
                planner: { model: codex, instructions: "Keep it short." },
                implementer: { model: claude, instructions: "" },
                reviewer: { model: claude, instructions: "Look for races." },
              },
            },
          },
        ],
      });
      assert.equal(home.runs.length, 1);
      assert.deepStrictEqual(home.runs[0]!.modelSelection, codex);
      assert.equal(home.runs[0]!.instructions, plannerInstructions("Keep it short."));
      assert.equal(home.thread.workflowRun, undefined);

      // Started by name on an ordinary thread, it does not begin.
      const workflows = yield* Workflows.Workflows;
      const [run] = (yield* everything).runs;
      const byHand = yield* Effect.flip(
        workflows.start(
          "t3-factory",
          { ...run!.payload, homeThreadId: "thread-1" },
          { idempotencyKey: "by-hand" },
        ),
      );
      assert.equal(byHand._tag, "WorkflowInputError");
    }).pipe(Effect.provide(layer), Effect.scoped);
  },
);

it.live("a repeat gives a thread left without a run its run, whatever changed since", () => {
  let broken = true;
  const { layer } = makeFixture({
    settings: enabled,
    start:
      (start) =>
      (...args) =>
        Effect.suspend(() =>
          broken
            ? Effect.fail(new Workflows.WorkflowInputError({ problem: Workflows.OFF }))
            : start(...args),
        ),
  });
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { attachmentsDir } = yield* ServerConfig.ServerConfig;
    const factory = yield* FactoryService.FactoryService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const settings = yield* ServerSettings.ServerSettingsService;
    const id = ChatAttachmentId.make(createPendingAttachmentId()!);
    const upload = path.join(attachmentsDir, `${id}.png`);
    yield* fileSystem.writeFile(upload, new Uint8Array([1, 2, 3]));
    const input = startInput(yield* makeProject("repo", ["."]), {
      message: {
        attachments: [
          { type: "image", id, name: "screen.png", mimeType: "image/png", sizeBytes: 3 },
        ],
      },
    });

    const failure = yield* Effect.flip(factory.start(input));
    assert.equal(failure._tag, "FactoryStartError");
    assert.deepStrictEqual(yield* everything, { threads: [input.homeThreadId], runs: [] });

    // The upload is swept, and the planner's provider can no longer be picked.
    broken = false;
    yield* fileSystem.remove(upload);
    yield* settings.updateSettings({
      defaultModelSelection: claude,
      providerInstances: {
        [codex.instanceId]: { driver: ProviderDriverKind.make("codex"), enabled: false },
      },
    });
    const { runId } = yield* factory.start(input);

    const { runs, thread, messages } = yield* threads.getThreadProjection(input.homeThreadId);
    assert.equal(runs.length, 1);
    assert.equal(messages[0]?.attachments.length, 1);
    const after = yield* everything;
    assert.deepStrictEqual(after.threads, [thread.id]);
    assert.deepStrictEqual(
      after.runs.map((run) => [run.runId, run.payload.plannerRunId, run.payload.roles]),
      [
        [
          runId,
          runs[0]!.id,
          {
            planner: { model: codex, instructions: "" },
            implementer: { model: claude, instructions: "" },
            reviewer: { model: claude, instructions: "" },
          },
        ],
      ],
    );
  }).pipe(Effect.provide(layer), Effect.scoped);
});

it.live("a start that cannot work is refused before there is a thread", () => {
  const { layer } = makeFixture({
    settings: {
      workflowsEnabled: true,
      providerInstances: {
        [ProviderInstanceId.make("codex-off")]: {
          driver: ProviderDriverKind.make("codex"),
          enabled: false,
        },
        [ProviderInstanceId.make("codex-gone")]: { driver: ProviderDriverKind.make("codex") },
      },
    },
    providers: [
      provider("codex"),
      provider("codex-off", { displayName: "Work Codex" }),
      provider("codex-gone", { installed: false, status: "error" }),
    ],
  });
  return Effect.gen(function* () {
    const factory = yield* FactoryService.FactoryService;
    const repo = yield* makeProject("repo", ["."]);
    const plain = yield* makeProject("plain", []);
    const several = yield* makeProject("several", ["web", "api"]);
    const models = { planner: codex, implementer: codex, reviewer: codex };
    const cases: ReadonlyArray<readonly [FactoryStartInput, RegExp]> = [
      [startInput(repo, { models, homeThreadId: ThreadId.make("home") }), /start with "factory-"/],
      [startInput(repo, { models, message: { text: " \n" } }), /Describe the task/],
      [startInput(repo, { models, message: { text: "/compact" } }), /provider command/],
      [startInput(repo, { models, message: { text: "/goal ship it" } }), /provider command/],
      [
        startInput(repo, { models, message: { text: "x".repeat(FACTORY_TASK_MAX_CHARS + 1) } }),
        /30,001 characters long/,
      ],
      [startInput(ProjectId.make("project-gone"), { models }), /no longer on this server/],
      [startInput(plain, { models }), /pick a project that is a Git repository/],
      [startInput(several, { models }), /one Git repository/],
      [startInput(repo, { models: { planner: codex, implementer: codex } }), /for the reviewer/],
      [
        startInput(repo, { models: { ...models, planner: model("nope", "x") } }),
        /planner's model is not available, because this server has no provider "nope"/,
      ],
      [
        startInput(repo, { models: { ...models, implementer: model("codex-off", "x") } }),
        /implementer's model is not available, because Work Codex is turned off/,
      ],
      [
        startInput(repo, { models: { ...models, reviewer: model("codex-gone", "x") } }),
        /reviewer's model is not available, because codex-gone is not installed/,
      ],
      [startInput(repo, { models, workspaceStrategy: { type: "worktree" } }), /base branch/],
      [
        startInput(repo, { models, workspaceStrategy: { type: "worktree", baseRef: "gone" } }),
        /does not resolve to a commit/,
      ],
      [
        startInput(repo, {
          models,
          message: {
            attachments: [
              {
                type: "image",
                id: ChatAttachmentId.make(createPendingAttachmentId()!),
                name: "swept.png",
                mimeType: "image/png",
                sizeBytes: 3,
              },
            ],
          },
        }),
        /swept\.png/,
      ],
    ];
    for (const [input, reason] of cases) {
      const refusal = yield* Effect.flip(factory.start(input));
      assert.match(refusal.message, reason);
      assert.equal(refusal._tag, "FactoryStartRefusedError", refusal.message);
    }
    assert.deepStrictEqual(yield* everything, { threads: [], runs: [] });
  }).pipe(Effect.provide(layer), Effect.scoped);
});

it.live("with Workflows off a start is refused, and the definition is never loaded", () => {
  const { layer, loads } = makeFixture({ settings: { defaultModelSelection: codex } });
  return Effect.gen(function* () {
    const factory = yield* FactoryService.FactoryService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const refusal = yield* Effect.flip(
      factory.start(startInput(yield* makeProject("repo", ["."]))),
    );
    assert.equal(refusal._tag, "FactoryStartRefusedError");
    assert.match(refusal.message, /needs Workflows, which is off/);
    assert.deepStrictEqual(yield* threads.listProjectThreads({ includeSubagents: true }), []);
    assert.equal(loads.count, 0);
  }).pipe(Effect.provide(layer), Effect.scoped);
});

it.live("a run ends with its home thread, also one that goes while nobody can cancel it", () => {
  const refusal = Deferred.makeUnsafe<void>();
  const { layerServer } = makeFixture({
    settings: enabled,
    onListRefused: Deferred.succeed(refusal, undefined),
  });
  return Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    const workflows = yield* Workflows.Workflows;
    const settings = yield* ServerSettings.ServerSettingsService;
    const projectId = yield* makeProject("repo", ["."]);
    const startRun = Effect.fnUntraced(function* (name: string) {
      const factory = yield* FactoryService.FactoryService;
      return yield* factory.start(
        startInput(projectId, {
          commandId: CommandId.make(`start-${name}`),
          homeThreadId: ThreadId.make(`factory-${name}`),
          message: { messageId: MessageId.make(`message-${name}`) },
        }),
      );
    });
    const change = (
      type: "thread.archive" | "thread.unarchive" | "thread.delete",
      { homeThreadId }: { readonly homeThreadId: ThreadId },
    ) =>
      threads.dispatch({
        type,
        commandId: CommandId.make(`${type}-${homeThreadId}`),
        threadId: homeThreadId,
      });
    const ended = ({ runId }: { readonly runId: string }) =>
      Effect.map(
        workflows.waitFor(runId, (run) => run.endedAt !== null),
        ({ status, detail }) => ({ status, detail }),
      );
    const byThread = {
      status: "cancelled",
      detail: "Its factory thread was archived or deleted",
    } as const;

    // As if the server had stopped right after the archive.
    const missed = yield* startRun("missed").pipe(Effect.provide(FactoryService.layer));
    yield* change("thread.archive", missed);
    assert.equal((yield* workflows.get(missed.runId)).run.endedAt, null);

    yield* Effect.gen(function* () {
      assert.deepStrictEqual(yield* ended(missed), byThread);

      const stopped = yield* startRun("stopped");
      const archived = yield* startRun("archived");
      const deleted = yield* startRun("deleted");
      yield* workflows.cancel(stopped.runId, "By hand");
      yield* change("thread.delete", stopped);
      yield* change("thread.archive", archived);
      yield* change("thread.delete", deleted);
      assert.deepStrictEqual(yield* ended(archived), byThread);
      assert.deepStrictEqual(yield* ended(deleted), byThread);
      assert.deepStrictEqual(yield* ended(stopped), { status: "cancelled", detail: "By hand" });
      yield* change("thread.unarchive", archived);
      assert.deepStrictEqual(yield* ended(archived), byThread);

      const refused = yield* startRun("refused");
      yield* settings.updateSettings({ workflowsEnabled: false });
      yield* workflows.counts.pipe(
        Stream.filter(({ active }) => active === 0),
        Stream.runHead,
      );
      yield* change("thread.delete", refused);
      yield* Deferred.await(refusal);
      yield* settings.updateSettings({ workflowsEnabled: true });
      assert.deepStrictEqual(yield* ended(refused), byThread);
    }).pipe(Effect.provide(FactoryService.layer));
  }).pipe(Effect.provide(layerServer), Effect.scoped);
});
