import { isFactoryHomeThreadId } from "@t3tools/contracts/factory";
import { expect, it } from "vite-plus/test";

import { factoryStartAttempt } from "./factory.ts";

it("keeps a factory start's ids until something in it changes", () => {
  let count = 0;
  const newId = () => `id-${++count}`;
  const first = factoryStartAttempt(undefined, "task", newId);
  expect(isFactoryHomeThreadId(first.homeThreadId)).toBe(true);
  expect(factoryStartAttempt(first, "task", newId)).toBe(first);

  const changed = factoryStartAttempt(first, "another task", newId);
  expect(changed.commandId).not.toBe(first.commandId);
  expect(changed.homeThreadId).not.toBe(first.homeThreadId);
  expect(changed.messageId).not.toBe(first.messageId);
});
