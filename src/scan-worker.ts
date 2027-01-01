import { parentPort } from "node:worker_threads";
import { scanAll } from "./engine.ts";
import type { RuleBody } from "./engine.ts";

parentPort!.on("message", ({ rules, files }: { rules: RuleBody[]; files: [sha: string, path: string, source: string][] }) => {
  try {
    parentPort!.postMessage({ matches: files.map(([sha, path, source]) => [sha, scanAll(path, source, rules)]) });
  } catch (error) {
    parentPort!.postMessage({ error: (error as Error).message });
  }
});
