import { parentPort } from 'node:worker_threads';
import {
  type FinishTask,
  finishPartition,
  type ResolveTask,
  resolvePartition,
  type SplitTask,
  splitBucket,
} from './stages.ts';

export type Task = SplitTask | ResolveTask | FinishTask;

function run(task: Task) {
  if (task.stage === 'split') return splitBucket(task);
  if (task.stage === 'resolve') return resolvePartition(task);
  return finishPartition(task);
}

parentPort?.on('message', async (task: Task) => {
  try {
    parentPort?.postMessage({ result: await run(task) });
  } catch (error) {
    parentPort?.postMessage({ error });
  }
});
