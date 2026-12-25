# Fork sync

How to bring upstream T3 Code changes into the fork at <https://github.com/ak-burda/t3code>, which adds [Factory](../user/factory.md), and how to build the result for a Mac.

## Branches

- `main` in the fork is a mirror of upstream `main`. Nobody commits to it.
- Factory lives on its own branch, now `feat/software-factory-roles`. Merge upstream into it about once a week. Do not rebase it and do not squash the merge, or the next merge brings back conflicts that were already solved.
- `origin` is the fork. There is no `upstream` remote.

## Merge upstream

Start on the Factory branch with a clean `git status`.

1. Fetch upstream, either through the fork's `main`:

   ```sh
   gh repo sync ak-burda/t3code --branch main   # or "Sync fork" on GitHub
   git fetch --no-tags origin main
   ```

   or directly, without syncing the fork first:

   ```sh
   git fetch --no-tags https://github.com/pingdotgg/t3code main
   ```

   Never pass `--force` to `gh repo sync`. If it refuses, someone committed to `main`; find out what before going on.

2. Note the two commits the rest of this page uses. Later fetches overwrite `FETCH_HEAD`, so keep the hashes:

   ```sh
   upstream=$(git rev-parse FETCH_HEAD)
   base=$(git merge-base HEAD "$upstream")
   echo "upstream=$upstream base=$base"
   ```

3. Read what upstream changed in the workflow engine. See [Workflow engine changes](#workflow-engine-changes).

4. Merge without committing:

   ```sh
   git merge --no-commit --no-ff "$upstream"
   ```

5. Resolve conflicts with the [table of shared files](#shared-files), then the [translation catalogs](#translation-catalogs). `git merge --abort` goes back to the start.

6. Run `vp i` if `pnpm-lock.yaml` changed.

7. Run the [checks](#checks), read `git diff "$upstream"`, which now shows only the fork's own edits, and commit the merge.

## Shared files

Fork-only files cannot conflict: `apps/server/src/factory/`, `apps/web/src/components/factory/`, `packages/client-runtime/src/factory*.ts`, `packages/contracts/src/factory*.ts`, `docs/user/factory.md`, and this page.

The tables say what each edit in an upstream file is for. Keep upstream's version of a conflict and put the edit back into it. The list drifts, so check it before the merge:

```sh
git diff --stat "$base" HEAD                                 # everything the fork changes
git diff "$base" HEAD -- apps/server/src/ws.ts               # one edit
git diff --name-only "$base" HEAD | xargs git diff --name-only "$base" "$upstream" --   # changed on both sides
```

### Server (`apps/server/src/`)

| File                                                                    | Edit                                                                                                                      |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `ws.ts`, `observability/RpcInstrumentation.ts`                          | The `factory.start` RPC and its metrics group.                                                                            |
| `orchestration-v2/runtimeLayer.ts`                                      | Adds `FactoryService` and its built-in workflow to the runtime.                                                           |
| `orchestration-v2/Orchestrator.ts`                                      | Deleting a Factory thread also deletes its role threads. Runs keep their `instructions` through continuation and restart. |
| `orchestration-v2/ProviderTurnStartService.ts`                          | Sends a run's `instructions` to the provider after the user's text.                                                       |
| `orchestration-v2/ThreadLaunchService.ts`, `ThreadManagementService.ts` | Accept `instructions` from server code. Clients cannot set them.                                                          |
| `orchestration-v2/WireProjection.ts`                                    | Leaves `instructions` out of what clients receive.                                                                        |
| `workflows/WorkflowRuntime.ts`                                          | `BuiltInWorkflows`: definitions that ship with the server. A file cannot replace one.                                     |
| `workflows/workflowAgent.ts`                                            | `agent` options `instructions` and `startedTurn`, which adopts a turn that is already running.                            |
| `workflows/WorkflowAgents.ts`, `WorkflowAgentThreads.ts`                | Pass `instructions` on to the thread.                                                                                     |
| `serverSettings.ts`, `policy/managedProviders.ts`                       | Clear a role's model when its provider is removed or a managed policy forbids it.                                         |

### Contracts and shared packages (`packages/`)

| File                                                    | Edit                                                    |
| ------------------------------------------------------- | ------------------------------------------------------- |
| `contracts/src/rpc.ts`, `clientRpcPermissions.ts`       | The `factory.start` RPC and the permission it needs.    |
| `contracts/src/orchestrationV2.ts`                      | `instructions` on runs and commands.                    |
| `contracts/src/settings.ts`                             | The role settings.                                      |
| `shared/src/serverSettings.ts`                          | A patch to a role's model replaces the whole selection. |
| `client-runtime/src/state/server.ts`                    | The `startFactoryRun` command.                          |
| `contracts/package.json`, `client-runtime/package.json` | Exports for the Factory modules.                        |

### Web (`apps/web/src/`)

| File                                                                          | Edit                                                                                  |
| ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `components/ChatView.tsx`                                                     | Factory state for the composer, and the run card above it.                            |
| `components/chat/ChatComposer.tsx`, `ComposerControlsBar.tsx`                 | The Factory switch, and its models control in place of the model picker.              |
| `components/chat/useComposerSend.ts`                                          | Sending starts a Factory run when the switch is on.                                   |
| `components/chat/useDraftEnvironmentRouting.ts`                               | Factory state follows a draft to another machine.                                     |
| `components/chat/TraitsPicker.tsx`                                            | Popup props, so its menu counts as part of the composer.                              |
| `components/chat/restingComposerControlsMeasurement.ts`                       | Counts the width of the Factory switch.                                               |
| `components/BranchToolbar.tsx`, `BranchToolbarEnvModeSelector.tsx`            | Text for a draft that always starts in a new worktree.                                |
| `components/CommandPalette.tsx`                                               | **New factory run**.                                                                  |
| `components/settings/LabsSettingsPanel.tsx`, `settingsSearch.ts`              | The Factory settings and their search entry.                                          |
| `components/settings/SettingInheritance.tsx`, `useScopedModelAvailability.ts` | A role without a model shows the project default, and is not a text generation model. |
| `hooks/useThreadActions.ts`                                                   | Deleting a Factory thread counts its role threads for the worktree cleanup.           |

### Tests and fixtures

The edits in existing tests follow the edits above: the workflow tests, `apps/server/stories/` with the helpers in `apps/server/testkit/story/ThreadCommands.ts`, and the settings, policy, permission, and thread tests. `apps/server/src/policy/fixtures/current.json` holds the role settings; keep both sides there.

### Translation catalogs

Do not resolve `apps/{web,mobile}/src/i18n/translations/*.json` by hand. Solve the conflicts in source files first. Then take upstream's catalogs, let the generator add the Factory strings in English, and copy their translations back from the branch. Run this in bash, before the merge is committed, so that `HEAD` is still the old branch:

```bash
git checkout MERGE_HEAD -- apps/web/src/i18n/translations apps/mobile/src/i18n/translations
for app in web mobile; do
  (cd "apps/$app" && vp run i18n:generate)
  dir="apps/$app/src/i18n/translations"
  for file in "$dir"/*.json; do
    git show "HEAD:$file" > "${TMPDIR:-/tmp}/old-catalog.json"
    jq --slurpfile en "$dir/en.json" --slurpfile old "${TMPDIR:-/tmp}/old-catalog.json" \
      'with_entries(.key as $k | if .value == $en[0][$k] and $old[0][$k] != null then .value = $old[0][$k] else . end)' \
      "$file" > "${TMPDIR:-/tmp}/new-catalog.json" && cp "${TMPDIR:-/tmp}/new-catalog.json" "$file"
  done
done
vp fmt apps/web/src/i18n/translations apps/mobile/src/i18n/translations
```

`vp fmt` is needed because the generator writes another layout. A Factory string whose English text changed in the merge has a new key and stays in English; translate those.

## Workflow engine changes

Factory runs on upstream's workflow engine, so a change there can break it without a conflict. Before the merge:

```sh
git log --oneline "$base..$upstream" -- apps/server/src/workflows
git diff "$base" "$upstream" -- apps/server/src/workflows
```

Look for changes to:

- the options and result of the `agent` step, above all `thread`, `workspace`, `returns`, and `quiet`
- `ask`, signals, and who may answer. Factory accepts only answers that carry `answeredBySession`, so an agent cannot approve its own plan with the `t3` CLI.
- how run ids, step keys, and agent thread ids are made. Waiting runs find their finished steps by them.
- how versions are registered and what happens to a run whose version is missing

## Checks

On macOS, `TMPDIR` goes through a symlink and `WorkflowRuntime.test.ts` fails on it. Set the real path first:

```sh
export TMPDIR="$(cd "$TMPDIR" && pwd -P)/"
```

Then run, from the repository root:

```sh
vp test run apps/server/src/factory apps/server/src/workflows
vp test run apps/server/stories/ProviderTurnStart.story.ts apps/server/stories/SelectionRestart.story.ts apps/server/stories/ThreadLifecycle.story.ts
vp test run apps/server/src/auth/RpcAuthorization.test.ts apps/server/src/orchestration-v2/ThreadLaunchService.test.ts apps/server/src/orchestration-v2/ThreadManagementService.test.ts apps/server/src/policy/ManagedPolicy.test.ts apps/server/src/serverSettings.test.ts
vp test run packages/client-runtime/src/factory.test.ts packages/client-runtime/src/workflows.test.ts packages/contracts/src/settings.test.ts packages/contracts/src/rpc.test.ts packages/shared/src/serverSettings.test.ts
vp test run apps/web/src/hooks/useThreadActions.permissions.test.ts apps/web/src/reactCompilerCoverage.test.ts
vp run check apps packages scripts evals
vp run i18n:check
vp run check:changed "$upstream"
```

Without the commit, `check:changed` compares against the last fetched `origin/main`. When that is behind, it checks all of upstream's changes too and takes far longer.

Its test step includes browser tests. If it says that a Chromium executable does not exist, run `PLAYWRIGHT_SKIP_BROWSER_GC=1 node apps/web/node_modules/playwright/cli.js install --only-shell chromium` and try again. The variable keeps the browsers other projects installed.

Last, do one Factory run by hand in the [isolated dev app](./00_development.md), started with `vp run dev` in this worktree. Turn on Workflows there, use a small test repository, request changes to the plan once, approve it, and wait for the summary. Restart the dev server while the run waits for approval and check that it is still there.

## Runs that wait during an update

A run that waits for approval continues on the new build, so the new build has to understand it. The engine finds finished steps by their names and replays the workflow around them. Version 1 of `t3-factory` counts as released and is frozen.

These changes need a new version: the names, order, or number of steps, the result schema of a step, the run's payload, the choices or data of a question, and the control flow between steps, such as the number of rounds before a decision.

To add version 2:

1. Keep the version 1 definition as it is, with the literal `1` instead of `FACTORY_WORKFLOW_VERSION`.
2. Set `FACTORY_WORKFLOW_VERSION` in `packages/contracts/src/factory.ts` to 2.
3. Return both definitions from `layerBuiltInWorkflows` in `apps/server/src/factory/FactoryService.ts`. Remove version 1 only when none of its runs is left.
4. Teach `packages/client-runtime/src/factory.ts` to read both. Otherwise the card of an old run only links to Workflows.

The prompts in `apps/server/src/factory/factoryBriefs.ts` can change without a new version, because their text is not part of a step's identity. Finished steps keep their result, a turn that was already sent keeps its old prompt, and every later step uses the new text, also in runs that were waiting.

## Build and install on a Mac

See [macOS DMG prerequisites](./00_development.md#macos-dmg-prerequisites) for the tools.

1. Check that no update feed is set, then build:

   ```sh
   env | grep -E '^(T3CODE_DESKTOP_UPDATE_REPOSITORY|GITHUB_REPOSITORY)='   # must print nothing
   vp run dist:desktop:dmg:arm64
   ```

   The DMG is `release/T3-Code-<version>-arm64.dmg`. The version comes from upstream, so a second build of the same version overwrites the first. Keep a copy of the DMG that is installed now.

2. Optional: try the build before you install it. Copy the app from the DMG to an empty folder and start it with its own home folder:

   ```sh
   try=<empty folder>   # holds the app copied from the DMG
   mkdir -p "$try/home"
   env -i HOME="$try/home" CFFIXED_USER_HOME="$try/home" T3CODE_HOME="$try/home/t3" \
     T3CODE_PORT=13990 T3CODE_DISABLE_AUTO_UPDATE=true \
     USER="$USER" SHELL=/bin/zsh TMPDIR="$TMPDIR" PATH="$PATH" \
     "$try/T3 Code (Beta).app/Contents/MacOS/T3 Code (Beta)" --use-mock-keychain
   ```

   `T3CODE_HOME` alone is not enough. A packaged app keeps its window profile in `~/Library/Application Support/t3code-v2` whatever `T3CODE_HOME` says, and so shares it with the installed app. Provider logins live in the real home folder, so the test app does not find them: set `HOME` and `CFFIXED_USER_HOME` to the real one in the environment of a provider instance.

3. Quit the installed app. If the [background service](../user/background-service.md) runs on this Mac, remove it with `t3 service uninstall` and add it again after the update with `t3 service install`. Agents inside T3 Code stop with it, so an agent that runs there has to leave this step and the next two to the person. This must print nothing:

   ```sh
   lsof ~/.t3/userdata/statev2.sqlite
   ```

4. Back up the data:

   ```sh
   cp -R ~/.t3/userdata ~/.t3/userdata-backup-$(date +%Y-%m-%d-%H%M)
   ```

   An older app refuses a database that a newer one has upgraded. The backup together with the old DMG is the only way back.

5. Open the DMG and drag **T3 Code (Beta)** to Applications. The build has no developer signature, so macOS may ask once whether the app can use the keychain entry of the official one.

A build made this way has no update feed, so it does not replace itself with an official release. The app must not contain `Contents/Resources/app-update.yml`. The fork and the official app share their name, app id, and `~/.t3/userdata`: installing an official release by hand replaces the fork, and Factory with it.
