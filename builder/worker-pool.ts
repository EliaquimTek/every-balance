import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import type { Task } from './worker.ts';

/** Runs tasks on a fixed number of threads. The first failure stops everything. */
export class WorkerPool {
  readonly #workers: Worker[];

  constructor(threads: number) {
    this.#workers = Array.from(
      { length: threads },
      () => new Worker(new URL('./worker.ts', import.meta.url)),
    );
  }

  /** Returns the results in the order of the tasks. */
  async run<Result>(tasks: Task[], onResult: (done: number) => void = () => {}): Promise<Result[]> {
    const results = new Array<Result>(tasks.length);
    let next = 0;
    let done = 0;
    await Promise.all(
      this.#workers.map(async (worker) => {
        for (let index = next++; index < tasks.length; index = next++) {
          worker.postMessage(tasks[index]);
          const [message] = await once(worker, 'message');
          if (message.error) {
            next = tasks.length;
            throw message.error;
          }
          results[index] = message.result;
          onResult(++done);
        }
      }),
    );
    return results;
  }

  async close(): Promise<void> {
    await Promise.all(this.#workers.map((worker) => worker.terminate()));
  }
}
