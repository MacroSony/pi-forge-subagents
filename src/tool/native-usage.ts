import type { ForgeNativePiUsage } from "./forge-subagent-usage.ts";

/** Pi 1.8+ `pi.appendUsage()` record; older hosts do not have the method. */
interface HostUsageRecord {
	kind: string;
	provider: string;
	model: string;
	usage: ForgeNativePiUsage;
	note?: string;
}

type HostWithAppendUsage = { appendUsage?: (record: HostUsageRecord) => void };

/** Whether the host records model-attributed usage entries (Pi 1.8+). */
export function hostRecordsUsageEntries(pi: unknown): boolean {
	return typeof (pi as HostWithAppendUsage | undefined)?.appendUsage === "function";
}

/**
 * Record a child run's native usage as a Pi usage entry attributed to the child's
 * own provider/model, so `/session` shows it under that model instead of the
 * generic tool bucket. Returns true only when the host accepted the entry; the
 * caller must then leave the tool result's own `usage` unset, or Pi would count
 * the run twice. On older hosts, or if the host rejects the entry, it returns
 * false and the caller keeps the tool-result usage path.
 */
export function appendSubagentUsageEntry(
	pi: unknown,
	model: { provider?: unknown; id?: unknown } | undefined,
	usage: ForgeNativePiUsage | undefined,
	profileId: string | undefined,
): boolean {
	const append = (pi as HostWithAppendUsage | undefined)?.appendUsage;
	if (typeof append !== "function" || !usage) return false;
	const provider = typeof model?.provider === "string" && model.provider ? model.provider : undefined;
	const id = typeof model?.id === "string" && model.id ? model.id : undefined;
	if (!provider || !id) return false;
	try {
		append.call(pi, {
			kind: "subagent",
			provider,
			model: id,
			usage: structuredClone(usage),
			...(profileId ? { note: `forge_subagent ${profileId}` } : {}),
		});
		return true;
	} catch {
		return false;
	}
}
