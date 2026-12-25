import { Type, type Static } from "typebox";
import type { AgentResponse } from "../contract/index.ts";
import type { BackgroundTaskResult, BackgroundTaskStatus, ForgeContinuationSummary } from "../runtime/background-tasks.ts";
import { aggregateSubagentUsage, subagentUsageReceipt, type ForgeSubagentUsageEnvelope, type ForgeSubagentUsageReceipt } from "../usage/receipts.ts";
import { mapForgeSubagentResponseUsage, type ForgeNativePiUsage } from "./forge-subagent-usage.ts";
import { timedOutNote } from "./timeout-note.ts";

/** Batch fields are supplied by the background-task manager; older snapshots omit them. */
export type InboxTaskStatus = BackgroundTaskStatus & { batchId?: string; delivered?: boolean };

const TaskRow = Type.Object({
	id: Type.String(),
	status: Type.Enum(["starting", "running", "completed", "failed", "cancelled", "timed-out", "limit-reached", "unavailable"], { description: "unavailable: this id could not be read here (see error); nothing was collected." }),
	collected: Type.Boolean(),
	profileId: Type.Optional(Type.String()),
	title: Type.Optional(Type.String()),
	batchId: Type.Optional(Type.String()),
	delivered: Type.Optional(Type.Boolean()),
	continuationId: Type.Optional(Type.String()),
	model: Type.Optional(Type.Object({ provider: Type.String(), id: Type.String() })),
	output: Type.Optional(Type.String({ description: "Child output; action result only." })),
	partial: Type.Optional(Type.Boolean({ description: "True when output was cut off by a non-completed ending." })),
	error: Type.Optional(Type.String()),
	errorCode: Type.Optional(Type.String()),
	reason: Type.Optional(Type.String({ description: "Why a cancelled, timed-out or limit-reached run ended." })),
	usageCredited: Type.Optional(Type.Boolean({ description: "Action result only: whether this call claimed the run's usage." })),
});

/** What scripts receive for every action. Human text stays in `content`. */
export const TaskToolOutput = Type.Object({
	action: Type.Enum(["status", "inbox", "result", "cancel", "release", "contexts"]),
	tasks: Type.Array(TaskRow, { description: "status/inbox: matching tasks; result: one row per requested or ready task; cancel: the task. Empty for contexts/release." }),
	batchId: Type.Optional(Type.String()),
	pending: Type.Optional(Type.Array(Type.String(), { description: "result by batchId: ids still running, not collected." })),
	contexts: Type.Optional(Type.Array(Type.Object({
		id: Type.String(), profileId: Type.String(), backendId: Type.String(), cwd: Type.String(),
		model: Type.Object({ provider: Type.String(), id: Type.String() }), thinkingLevel: Type.Optional(Type.String()),
	}))),
	released: Type.Optional(Type.Object({ continuationId: Type.String(), taskId: Type.Optional(Type.String()) })),
	status: Type.Optional(Type.Literal("failed", { description: "Set only when the whole operation failed." })),
	error: Type.Optional(Type.String()),
});
export type TaskRow = Static<typeof TaskRow>;
export type TaskToolOutput = Static<typeof TaskToolOutput>;

/** One requested id of a multi-task collection, as persisted in details. */
export interface CollectedTask {
	id: string;
	task?: InboxTaskStatus;
	response?: AgentResponse;
	usageCredited: boolean;
	nativeUsage?: "session-entry";
	/** This id could not be read (unknown, other branch, evicted); nothing was claimed. */
	error?: string;
}

export function isActive(task: Pick<BackgroundTaskStatus, "status">): boolean {
	return task.status === "starting" || task.status === "running";
}
export function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** Metadata only: never output or usage. */
export function taskRow(task: InboxTaskStatus): TaskRow {
	const model = task.execution?.model;
	return {
		id: task.id, status: task.status, collected: task.collected, profileId: task.profileId,
		...(task.title ? { title: task.title } : {}),
		...(task.batchId ? { batchId: task.batchId } : {}),
		...(task.delivered !== undefined ? { delivered: task.delivered } : {}),
		...(task.continuationId ? { continuationId: task.continuationId } : {}),
		...(model ? { model: { provider: model.provider, id: model.id } } : {}),
		...(task.error ? { error: task.error } : {}),
	};
}

export function resultRow(item: CollectedTask): TaskRow {
	if (!item.task) return { id: item.id, status: "unavailable", collected: false, ...(item.error ? { error: item.error } : {}), usageCredited: false };
	const response = item.response;
	const reason = response && ("reason" in response ? response.reason : response.status === "limit-reached" ? response.reachedLimit : undefined);
	return {
		...taskRow(item.task),
		...(response?.output ? { output: response.output.text, partial: response.status !== "completed" } : {}),
		...(response?.status === "failed" && response.error ? { error: response.error.message, errorCode: response.error.code } : {}),
		...(reason ? { reason } : {}),
		usageCredited: item.usageCredited,
	};
}

export function contextRows(contexts: readonly ForgeContinuationSummary[]): NonNullable<TaskToolOutput["contexts"]> {
	return contexts.map((c) => ({
		id: c.id, profileId: c.profileId, backendId: c.backendId, cwd: c.cwd,
		model: { provider: c.model.provider, id: c.model.id }, ...(c.thinkingLevel ? { thinkingLevel: c.thinkingLevel } : {}),
	}));
}

/** Model-facing text for one task; identical for single and multi-task collection. */
export function taskResultText(task: InboxTaskStatus, response: AgentResponse | undefined): string {
	if (!response) return `${task.id}: ${task.status}${task.error ? `\n${task.error}` : ". Result not yet available."}`;
	const timeoutNote = timedOutNote(response);
	return `${timeoutNote ? `${timeoutNote}\n\n` : ""}${response.output?.text ?? `Subagent ${response.status}.`}${response.status === "failed" ? `\n${JSON.stringify(response.error)}` : ""}${task.continuationId ? `\nRetained child: ${task.continuationId}` : response.continuationId ? "\nRetained context has been released or expired." : ""}`;
}
export function collectedText(item: CollectedTask): string {
	return item.task ? taskResultText(item.task, item.response) : `Not collected: ${item.error ?? "unavailable"}`;
}

export interface MultiCollection {
	results: CollectedTask[];
	/** At least one run's usage was claimed by this call. */
	usageCredited: boolean;
	forgeSubagentUsage?: ForgeSubagentUsageEnvelope;
	/** Claimed task ids whose usage could not be read; they are in no total. */
	forgeSubagentUsageUnknown?: string[];
	forgeNestedUsage?: ReturnType<typeof aggregateSubagentUsage>;
	/** Sum for hosts without usage entries; runs already recorded by the host are left out. */
	native?: ForgeNativePiUsage;
}

/**
 * Collect several tasks. Each claim is independent: one unreadable id never
 * blocks, claims or loses another. Accounting runs after all claims and must
 * not throw, or already claimed usage would vanish.
 */
export function collectTasks(ids: readonly string[], claim: (id: string) => BackgroundTaskResult): MultiCollection {
	const receipts: ForgeSubagentUsageReceipt[] = [];
	const unknown: string[] = [];
	const natives: ForgeNativePiUsage[] = [];
	const results = ids.map((id): CollectedTask => {
		let collected: BackgroundTaskResult;
		try { collected = claim(id); } catch (error) { return { id, usageCredited: false, error: errorText(error) }; }
		const { task, response, creditUsage, nativeUsageRecorded } = collected;
		if (creditUsage && response) {
			const receipt = subagentUsageReceipt(task, response);
			if (receipt) receipts.push(receipt); else unknown.push(id);
			const { native } = mapForgeSubagentResponseUsage(response);
			if (native && !nativeUsageRecorded) natives.push(native);
		}
		return { id, task, ...(response ? { response } : {}), usageCredited: creditUsage, ...(nativeUsageRecorded ? { nativeUsage: "session-entry" as const } : {}) };
	});
	// A standard total is complete or absent; the per-run envelope keeps what is known.
	const nested = receipts.length && !unknown.length ? safeAggregate(receipts) : undefined;
	return {
		results,
		usageCredited: results.some((item) => item.usageCredited),
		...(receipts.length ? { forgeSubagentUsage: { schemaVersion: 1 as const, runs: receipts } } : {}),
		...(unknown.length ? { forgeSubagentUsageUnknown: unknown } : {}),
		...(nested ? { forgeNestedUsage: nested } : {}),
		...(natives.length ? { native: natives.reduce(addNative) } : {}),
	};
}

function safeAggregate(receipts: readonly ForgeSubagentUsageReceipt[]): ReturnType<typeof aggregateSubagentUsage> {
	try { return aggregateSubagentUsage(receipts); } catch { return undefined; }
}
function addNative(a: ForgeNativePiUsage, b: ForgeNativePiUsage): ForgeNativePiUsage {
	return {
		input: a.input + b.input, output: a.output + b.output,
		cacheRead: a.cacheRead + b.cacheRead, cacheWrite: a.cacheWrite + b.cacheWrite, totalTokens: a.totalTokens + b.totalTokens,
		cost: {
			input: a.cost.input + b.cost.input, output: a.cost.output + b.cost.output,
			cacheRead: a.cost.cacheRead + b.cost.cacheRead, cacheWrite: a.cost.cacheWrite + b.cost.cacheWrite, total: a.cost.total + b.cost.total,
		},
	};
}
