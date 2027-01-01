import { spawn } from "node:child_process";

export interface Usage {
  calls: number;
  input: number;
  output: number;
  usd: number;
}

export type Ask = (system: string, prompt: string) => Promise<{ text: string; usage: Usage }>;

export function addUsage(total: Usage, more: Usage): void {
  for (const key of ["calls", "input", "output", "usd"] as const) total[key] += more[key];
}

/** Reads the first JSON object in a reply, ignoring any text around it. */
export function parseJson(text: string): any {
  const from = text.indexOf("{");
  let depth = 0;
  let quoted = false;
  for (let i = from; from >= 0 && i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === "\\") i++;
      else if (c === '"') quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return JSON.parse(text.slice(from, i + 1));
  }
  throw new Error("the reply held no complete JSON object");
}

/**
 * Uses the Claude Code CLI, so there is no API key to manage. Tools are off:
 * a hostile diff can at worst produce a bad rule, which then fails verification.
 */
export const askClaude: Ask = (system, prompt) =>
  new Promise((resolve, reject) => {
    const child = spawn("claude", [
      "-p", "--model", process.env.BUGSCAR_MODEL ?? "sonnet", "--output-format", "json",
      "--tools", "", "--strict-mcp-config", "--setting-sources", "",
      "--no-session-persistence", "--system-prompt", system,
    ], { stdio: ["pipe", "pipe", "pipe"], timeout: 180_000 });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (err += chunk));
    child.on("error", reject);
    child.on("close", () => {
      try {
        const reply = JSON.parse(out);
        if (reply.is_error) throw new Error(reply.result);
        const u = reply.usage;
        resolve({
          text: reply.result,
          usage: {
            calls: 1,
            input: u.input_tokens + u.cache_creation_input_tokens + u.cache_read_input_tokens,
            output: u.output_tokens,
            usd: reply.total_cost_usd,
          },
        });
      } catch (error) {
        reject(new Error(`claude failed: ${err || out.slice(0, 300) || error}`));
      }
    });
    child.stdin.on("error", () => {});
    child.stdin.end(prompt);
  });
