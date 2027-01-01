import { availableParallelism } from "node:os";
import { Worker } from "node:worker_threads";
import type { Match, RuleBody } from "./engine.ts";

type Job = {
  message: { rules: RuleBody[]; files: [sha: string, path: string, source: string][] };
  done: (matches: [string, Match[][]][]) => void;
  fail: (error: Error) => void;
};

// Half the cores, so the computer stays usable.
const SIZE = Math.max(1, Math.floor(availableParallelism() / 2));
const queue: Job[] = [];
const idle: Worker[] = [];
let started = 0;

const running = new Map<Worker, Job>();

/** Scans a batch of files with every rule on a shared pool of threads. */
export function scanBatch(rules: RuleBody[], files: Job["message"]["files"]): Promise<[string, Match[][]][]> {
  return new Promise((done, fail) => {
    queue.push({ message: { rules, files }, done, fail });
    if (!idle.length && started < SIZE) idle.push(start());
    pump();
  });
}

function start(): Worker {
  started++;
  const worker = new Worker(new URL(import.meta.url.endsWith(".ts") ? "./scan-worker.ts" : "./scan-worker.js", import.meta.url));
  worker.on("message", (reply) => {
    const job = running.get(worker)!;
    running.delete(worker);
    worker.unref(); // an idle thread must not keep the process alive
    idle.push(worker);
    if (reply.error) job.fail(new Error(reply.error));
    else job.done(reply.matches);
    pump();
  });
  worker.on("error", (error) => {
    started--;
    running.get(worker)?.fail(error as Error);
    running.delete(worker);
    if (queue.length && !running.size) idle.push(start());
    pump();
  });
  return worker;
}

function pump(): void {
  while (queue.length && idle.length) {
    const worker = idle.pop()!;
    const job = queue.shift()!;
    running.set(worker, job);
    worker.ref();
    worker.postMessage(job.message);
  }
}
