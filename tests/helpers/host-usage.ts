import { readFileSync } from "node:fs";

const version = JSON.parse(readFileSync(new URL("../../node_modules/@earendil-works/pi-coding-agent/package.json", import.meta.url), "utf8")).version as string;
const [major, minor] = version.split(".").map(Number);

/**
 * Pi 1.8 exposes `pi.appendUsage()` to extensions. On such hosts a subagent's
 * native usage is a `usage` session entry attributed to the child model, and the
 * tool result itself carries no native usage. (SessionManager.appendUsage exists
 * since 1.6 for cache warming, so it is not a usable feature probe.)
 */
export const HOST_USAGE_ENTRIES = major! > 1 || (major === 1 && minor! >= 8);

/** Subagent usage entries recorded with pi.appendUsage(). */
export function subagentUsageEntries(entries: readonly unknown[]): any[] {
	return entries.filter((entry: any) => entry?.type === "usage" && entry.kind === "subagent");
}
