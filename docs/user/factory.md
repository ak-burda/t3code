# Factory

Factory (Labs) takes one task from plan to reviewed code. A **planner** reads the code and writes a plan. After you approve it, an **implementer** builds it and commits the work, and a **code reviewer** checks the commits. If the review finds a blocking problem, the implementer fixes it and a new review starts.

It suits a task that is big enough to need a plan. For a quick change, a normal thread is faster and uses less.

## Before you start

- Turn on **Settings → Labs → Workflows** on the machine that will do the work. Factory runs as a [workflow](./workflows.md).
- Use a project that is a single Git repository. Projects with [several repositories or a custom worktree layout](./multi-repo-projects.md) are not supported.

## Start a run

In a new thread, turn on **Factory** in the composer, describe the task, and send it. **New factory run** in the command palette opens a new thread with Factory already on.

You can start a run and follow its progress card on web and desktop. In the mobile app, the thread looks like a normal thread, and you can answer the run's questions under **Workflows**.

Every run gets its own worktree and branch. The planner works in your thread. The implementer and the reviewers get threads of their own, which you can open from the run. They use the permission mode you chose for your thread, so an agent may stop and wait for your permission.

## Choose models and instructions

Under **Settings → Labs → Factory** you can give each role its own model and extra instructions, for example how long a plan should be or what the reviewer should look at first. A role without a model uses the project's default model. These settings apply to every project on that machine, and only to new runs.

To use other models for one run, open **Models** in the composer while Factory is on.

A run has at least three agents at work, and every extra round adds another turn of the implementer and another review. All of it counts toward the usage limits of the providers you choose.

## Approve the plan

Nothing is built until you answer:

- **Approve** builds the plan as it is written. Messages you sent in the chat after the plan are not part of it.
- **Request changes** sends your text to the planner, which writes a new plan and asks again.
- **Stop** ends the run.

## When the work does not pass

Factory also checks the branch itself. Missing commits, uncommitted changes, or work on the wrong branch lead to another round, just like a blocking finding. Minor findings do not. They are listed at the end.

After three rounds without a pass, or when the implementer is blocked, or when the worktree changes after the review, the planner writes how the work stands and you decide:

- **Keep going** allows up to three more rounds. You can add guidance for the implementer.
- **Accept as is** finishes the run and lists what is still open.
- **Stop** ends the run.

## Pause, resume, cancel

A run survives a restart of the server. If an agent fails, hits a usage limit, or is cut off by the restart, the run pauses. Fix the cause and choose **Resume**. **Cancel run** stops the agents for good.

A stopped or cancelled run cannot be resumed, but its branch and commits stay. Archiving or deleting the thread cancels a run that has not ended.

## Get the result

The planner ends the run with a summary in your thread. The work is committed on the run's branch in its worktree. Factory does not push it or open a pull request, so look at the changes and do that yourself when you are happy with them.

The planner and the reviewer are told not to change files, but nothing prevents them from doing so. A passed review is not a guarantee either. Read the diff before you merge it.
