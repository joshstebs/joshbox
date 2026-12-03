import {AsyncLocalStorage} from 'node:async_hooks';

const retain = new AsyncLocalStorage<(promise: Promise<unknown>) => void>();

export function withWorkerLifetime<T>(waitUntil: (promise: Promise<unknown>) => void, run: () => T): T {
  return retain.run(waitUntil, run);
}

export function finishAfterDisconnect<T>(operation: Promise<T>): Promise<T> {
  retain.getStore()?.(operation.then(() => undefined, () => undefined));
  return operation;
}
