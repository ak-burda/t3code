import { CommandId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { FACTORY_HOME_THREAD_PREFIX } from "@t3tools/contracts/factory";

export interface FactoryStartAttempt {
  /** Everything the user sends, as one comparable text. */
  readonly content: string;
  readonly commandId: CommandId;
  readonly homeThreadId: ThreadId;
  readonly messageId: MessageId;
}

/**
 * The ids to start a factory run with. An unchanged start that is sent again keeps them, so the
 * server completes the earlier one or answers with its run instead of making a second thread.
 */
export function factoryStartAttempt(
  previous: FactoryStartAttempt | undefined,
  content: string,
  newId: () => string,
): FactoryStartAttempt {
  if (previous?.content === content) return previous;
  return {
    content,
    commandId: CommandId.make(newId()),
    homeThreadId: ThreadId.make(`${FACTORY_HOME_THREAD_PREFIX}${newId()}`),
    messageId: MessageId.make(newId()),
  };
}
