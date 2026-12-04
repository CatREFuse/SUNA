import {AsyncLocalStorage} from 'node:async_hooks';

const traces = new AsyncLocalStorage();
export const monotonicMs = () => Number(process.hrtime.bigint()) / 1e6;
export const timingHeaders = () => {
  const id = traces.getStore();
  return id ? {'x-suna-stream-trace': id} : {};
};

// Async generators run on next(), including provider retries and cancellation.
export function tracedStream(id, next) {
  const iterator = traces.run(id, () => next()[Symbol.asyncIterator]());
  return {
    next: value => traces.run(id, () => iterator.next(value)),
    return: value => traces.run(id, () => iterator.return?.(value) ?? Promise.resolve({done:true, value})),
    [Symbol.asyncIterator]() { return this; },
  };
}

export function markHarnessDelta(first, chunk) {
  if (chunk?.type === 'tool-call-delta') {
    if (chunk.name) first.toolName ??= monotonicMs();
    if (chunk.argumentsDelta) first.toolArguments ??= monotonicMs();
  }
  if (chunk?.type === 'text-delta' && chunk.text) first.text ??= monotonicMs();
  if (chunk?.type === 'reasoning-delta' && chunk.text) first.reasoning ??= monotonicMs();
}
