import { homedir } from "node:os";
import { join } from "node:path";

export function resolveAgentDir(env: NodeJS.ProcessEnv = process.env): string {
  const raw = typeof env.PI_CODING_AGENT_DIR === "string" ? env.PI_CODING_AGENT_DIR.trim() : "";
  const home = (typeof env.HOME === "string" && env.HOME.length > 0 ? env.HOME : undefined) ?? homedir();
  if (!raw) return join(home, ".pi", "agent");
  if (raw === "~") return home;
  if (raw.startsWith("~/") || raw.startsWith("~\\")) return join(home, raw.slice(2));
  return raw;
}
