import type { AgentResponse } from "../contract/index.ts";
import { MAX_SUBAGENT_TIMEOUT_MS } from "../config/subagents.ts";

/** Make a timeout explicit: partial output alone does not tell the parent agent the run was cut off. */
export function timedOutNote(response: AgentResponse | undefined): string | undefined {
	if (response?.status !== "timed-out") return undefined;
	const limit = typeof response.enforcedTimeoutMs === "number" ? ` after ${response.enforcedTimeoutMs} ms` : "";
	return `Subagent timed out${limit} (best-effort host abort); any output shown is partial. Retry with a larger timeoutMs (max ${MAX_SUBAGENT_TIMEOUT_MS}) or a smaller task.`;
}
