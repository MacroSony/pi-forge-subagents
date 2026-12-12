import { isDeepStrictEqual } from "node:util";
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

/** The parent session's read-only view, used only to check whether a failed append was written anyway. */
export interface UsageEntrySessionView {
	getLeafId?: () => string | null;
	getEntry?: (id: string) => unknown;
}

/** Whether the host records model-attributed usage entries (Pi 1.8+). */
export function hostRecordsUsageEntries(pi: unknown): boolean {
	return typeof (pi as HostWithAppendUsage | undefined)?.appendUsage === "function";
}

/**
 * Record a child run's native usage as a Pi usage entry attributed to the child's
 * own provider/model, so `/session` shows it under that model instead of the
 * generic tool bucket. Returns true when the entry is in the session; the caller
 * must then leave the tool result's own `usage` unset, or Pi would count the run
 * twice. Returns false on older hosts or when nothing was written, and the caller
 * keeps the tool-result usage path.
 *
 * Pi appends the entry and then notifies session listeners synchronously, so a
 * throwing listener can surface an error after the entry was written (possibly
 * after appending entries of its own). When the session view is available, such
 * an error is resolved by finding the entry appended directly after the
 * pre-append leaf; without it, an error counts as "not written".
 */
export function appendSubagentUsageEntry(
	pi: unknown,
	model: { provider?: unknown; id?: unknown } | undefined,
	usage: ForgeNativePiUsage | undefined,
	profileId: string | undefined,
	session?: UsageEntrySessionView,
): boolean {
	const append = (pi as HostWithAppendUsage | undefined)?.appendUsage;
	if (typeof append !== "function" || !usage) return false;
	const provider = typeof model?.provider === "string" && model.provider ? model.provider : undefined;
	const id = typeof model?.id === "string" && model.id ? model.id : undefined;
	if (!provider || !id) return false;
	const record: HostUsageRecord = {
		kind: "subagent",
		provider,
		model: id,
		usage: structuredClone(usage),
		...(profileId ? { note: `forge_subagent ${profileId}` } : {}),
	};
	const leafBefore = readLeaf(session);
	try {
		append.call(pi, structuredClone(record));
		return true;
	} catch {
		return wasWritten(session, leafBefore, record);
	}
}

function readLeaf(session: UsageEntrySessionView | undefined): string | null | undefined {
	try { return session?.getLeafId?.(); } catch { return undefined; }
}

/**
 * Walk back from the current leaf to the pre-append leaf: our entry is the one
 * whose parent is the pre-append leaf. Listeners may have appended further
 * entries before throwing, so the final leaf alone is not enough.
 */
function wasWritten(session: UsageEntrySessionView | undefined, leafBefore: string | null | undefined, record: HostUsageRecord): boolean {
	if (leafBefore === undefined || typeof session?.getEntry !== "function") return false;
	try {
		let id = session.getLeafId?.() ?? null;
		for (let steps = 0; id && id !== leafBefore && steps < MAX_WALK; steps++) {
			const entry = session.getEntry(id) as Record<string, unknown> | undefined;
			if (!entry) return false;
			const parentId = (entry.parentId ?? null) as string | null;
			if (parentId === leafBefore) return isOurEntry(entry, record);
			id = parentId;
		}
		return false;
	} catch {
		return false;
	}
}

const MAX_WALK = 256;

function isOurEntry(entry: Record<string, unknown>, record: HostUsageRecord): boolean {
	return entry.type === "usage" && entry.kind === record.kind && entry.provider === record.provider &&
		entry.model === record.model && entry.note === record.note && isDeepStrictEqual(entry.usage, record.usage);
}
