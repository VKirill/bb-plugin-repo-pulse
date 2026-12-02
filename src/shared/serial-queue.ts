type SerialQueueLogger = {
  error?: (message: string, meta?: Record<string, unknown>) => void;
};

export function createSerialQueue(logger?: SerialQueueLogger): {
  run<T>(fn: () => Promise<T>): Promise<T>;
  drain(): Promise<void>;
} {
  let queue: Promise<unknown> = Promise.resolve();
  function run<T>(fn: () => Promise<T>): Promise<T> {
    const next = queue.then(() => fn());
    queue = next.catch((error: unknown) => {
      try {
        logger?.error?.("Serial queue task failed", {
          errorType: error instanceof Error ? error.name : typeof error,
        });
      } catch {}
    });
    return next;
  }
  async function drain(): Promise<void> {
    await queue;
  }
  return { run, drain };
}
