import { parentPort } from "node:worker_threads";
import { scan } from "./engine.ts";
import type { RuleBody } from "./engine.ts";

parentPort!.on("message", ({ rule, files }: { rule: RuleBody; files: [sha: string, path: string, source: string][] }) => {
  try {
    parentPort!.postMessage({ matches: files.map(([sha, path, source]) => [sha, scan(path, source, rule)]) });
  } catch (error) {
    parentPort!.postMessage({ error: (error as Error).message });
  }
});
