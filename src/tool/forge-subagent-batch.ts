import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { Container, Text } from "@earendil-works/pi-tui";
import { Type, type Static } from "typebox";
import { canonicalDelegationProfileId } from "../config/subagents.ts";
import type { SubagentDiagnostic } from "../contract/index.ts";
import type { BackgroundTaskStatus, ForgeBackgroundTasks } from "../runtime/background-tasks.ts";
import type { ForgeSubagentPreparedRun } from "../runtime/subagent-runtime.ts";
import type { SubagentExecutionDisplay } from "../ui/execution-display.ts";
import { plainSubagentText } from "../ui/plain-text.ts";
import type { ForgeSubagentToolDetails } from "./forge-subagent.ts";

export const MAX_BATCH_TASKS = 32;
const MAX_TITLE_CHARS = 100;
const MAX_ROW_ERROR_CHARS = 600;
const MAX_COLLAPSED_ROWS = 8;

export type ForgeSubagentDelivery = "silent" | "notify" | "report" | "batch";

type LaunchOptions = NonNullable<Parameters<ForgeBackgroundTasks["launch"]>[2]>;
/** The background-manager surface this tool launches through (see ForgeBackgroundTasks). */
export interface ForgeSubagentLaunchPort {
	launch(prepared: ForgeSubagentPreparedRun, ctx: ExtensionContext, options: LaunchOptions & {
		title?: string;
		batchId?: string;
		delivery?: ForgeSubagentDelivery;
	}): Promise<BackgroundTaskStatus>;
	/** Opens a batch that cannot settle until endBatch, even if its first tasks finish early. */
	beginBatch(): string;
	endBatch(batchId: string): void;
}

const launchFields = {
	profileId: Type.String(),
	title: Type.Optional(Type.String()),
	id: Type.Optional(Type.String({ description: "Background task id for forge_subagent_task; absent for foreground runs and failed launches." })),
	model: Type.Optional(Type.String({ description: "Selected provider/id." })),
	thinkingLevel: Type.Optional(Type.String()),
	error: Type.Optional(Type.String({ description: "Why the run failed, was cancelled, timed out or was not launched." })),
	warnings: Type.Optional(Type.Array(Type.String())),
};
const singleOutput = Type.Object({
	status: Type.Union((["running", "completed", "failed", "cancelled", "timed-out", "limit-reached"] as const).map((status) => Type.Literal(status)), { description: "running: launched in the background, no output yet." }),
	...launchFields,
	output: Type.Optional(Type.String({ description: "Child report." })),
	partial: Type.Optional(Type.Boolean({ description: "output is incomplete." })),
	errorCode: Type.Optional(Type.String()),
	continuationId: Type.Optional(Type.String({ description: "Retained child, usable as continueId." })),
});
const batchRow = Type.Object({
	status: Type.Union([Type.Literal("running"), Type.Literal("failed"), Type.Literal("cancelled")]),
	...launchFields,
});
const batchOutput = Type.Object({
	batchId: Type.String({ description: "Collect with forge_subagent_task." }),
	tasks: Type.Array(batchRow, { description: "Launch state in input order; check status per item." }),
});
/** Script-facing result: a single run, or a batch when `tasks` was passed. */
export const ForgeSubagentOutput = Type.Union([singleOutput, batchOutput]);
export type ForgeSubagentSingleOutput = Static<typeof singleOutput>;
export type ForgeSubagentBatchRow = Static<typeof batchRow>;
export type ForgeSubagentBatchOutput = Static<typeof batchOutput>;

/** Persisted for rendering/audit. Never contains the delegated prompts. */
export interface ForgeSubagentBatchDetails {
	batchId: string;
	background: true;
	profileId: string;
	title?: string;
	delivery?: ForgeSubagentDelivery;
	tasks: Array<Omit<ForgeSubagentBatchRow, "status"> & {
		/** "pending" only occurs in progress updates. */
		status: ForgeSubagentBatchRow["status"] | "pending";
		execution?: SubagentExecutionDisplay;
	}>;
}

export function isBatchDetails(details: unknown): details is ForgeSubagentBatchDetails {
	return typeof details === "object" && details !== null && Array.isArray((details as { tasks?: unknown }).tasks);
}

function clip(text: string, max: number): string {
	const chars = Array.from(text);
	return chars.length <= max ? text : `${chars.slice(0, max - 3).join("")}...`;
}

export function shortSubagentTitle(title: string | undefined): string | undefined {
	return title === undefined ? undefined : clip(plainSubagentText(title).replace(/\s+/g, " ").trim(), MAX_TITLE_CHARS) || undefined;
}

/** Diagnostics that explain the effective tool set, or its absence; an empty intersection otherwise looks like a model failure. */
export function surfacedDiagnostics(diagnostics: readonly SubagentDiagnostic[]): SubagentDiagnostic[] {
	return diagnostics.filter((diagnostic) => diagnostic.level !== "info" || diagnostic.code.startsWith("tools."));
}

/** `text` is the model-facing content; it is the error itself when no child response exists. */
export function singleOutputOf(details: ForgeSubagentToolDetails, text: string): ForgeSubagentSingleOutput {
	const { response, execution } = details;
	const launched = details.background === true && details.status === "running";
	const responseError = response && "error" in response ? response.error : undefined;
	const failure = !response ? (launched ? undefined : text)
		: responseError ? responseError.message
		: "reason" in response ? response.reason
		: "reachedLimit" in response ? `Limit reached: ${response.reachedLimit}.` : undefined;
	// Preparation errors already quote their diagnostics.
	const warnings = surfacedDiagnostics(details.diagnostics).map((diagnostic) => diagnostic.message)
		.filter((message) => !failure?.includes(message));
	if (response?.effectiveToolIds?.length === 0) warnings.push("The subagent ran with no tools.");
	// Every settled result carries a terminal status, or "running" for an accepted background launch.
	const status = (response?.status ?? (launched || details.status === "cancelled" ? details.status : "failed")) as ForgeSubagentSingleOutput["status"];
	return {
		status,
		profileId: details.profileId,
		...(details.title ? { title: details.title } : {}),
		...(launched && details.runId ? { id: details.runId } : {}),
		...(execution ? { model: `${execution.model.provider}/${execution.model.id}` } : {}),
		...(execution?.thinkingLevel !== undefined ? { thinkingLevel: execution.thinkingLevel } : {}),
		...(response?.output ? { output: response.output.text, partial: response.output.partial === true } : {}),
		...(failure !== undefined ? { error: failure } : {}),
		...(responseError?.code ? { errorCode: responseError.code } : {}),
		...(response?.continuationId ? { continuationId: response.continuationId } : {}),
		...(warnings.length ? { warnings } : {}),
	};
}

export interface BatchItem {
	profileId?: string;
	title?: string;
	continueId?: string;
}

export interface BatchRunOptions<T extends BatchItem> {
	items: readonly T[];
	profileId: string;
	title?: string;
	delivery?: ForgeSubagentDelivery;
	/** Interactive approvals: submit in input order, so dialogs appear in that order. */
	sequential: boolean;
	usageNote: string;
	manager: ForgeSubagentLaunchPort;
	signal?: AbortSignal;
	onUpdate?: (partial: AgentToolResult<ForgeSubagentBatchDetails>) => void;
	/** Prepare, approve and launch one item exactly like a single background call. */
	launch: (item: T, batchId: string) => Promise<{ details: ForgeSubagentToolDetails; text: string }>;
}

/** Submit every item independently: one rejected or failing item never affects the others. */
export async function launchSubagentBatch<T extends BatchItem>(options: BatchRunOptions<T>): Promise<AgentToolResult<ForgeSubagentBatchDetails>> {
	const { items, manager, signal } = options;
	const batchId = manager.beginBatch();
	try {
		const details: ForgeSubagentBatchDetails = {
			batchId, background: true, profileId: options.profileId,
			...(options.title ? { title: options.title } : {}),
			...(options.delivery ? { delivery: options.delivery } : {}),
			tasks: items.map((item) => ({ ...rowIdentity(item, options.profileId), status: "pending" as const })),
		};
		let settled = 0;
		const submit = async (item: T, index: number): Promise<void> => {
			const row = await launchRow(item, index, options, batchId);
			details.tasks[index] = row;
			settled++;
			options.onUpdate?.({
				content: [{ type: "text", text: `Submitted ${settled}/${items.length} subagents.` }],
				details: { ...details, tasks: [...details.tasks] },
			});
		};
		if (options.sequential) for (const [index, item] of items.entries()) await submit(item, index);
		else await Promise.all(items.map(submit));

		const tasks = details.tasks.map(({ execution: _execution, ...row }) => row as ForgeSubagentBatchRow);
		return {
			content: [{ type: "text", text: batchText(batchId, tasks, options.usageNote, signal?.aborted === true) }],
			details,
			structuredContent: { batchId, tasks } satisfies ForgeSubagentBatchOutput,
		};
	} finally {
		// Always unseal, so tasks that did launch can still settle the batch.
		manager.endBatch(batchId);
	}
}

function rowIdentity(item: BatchItem, sharedProfileId: string): { profileId: string; title?: string } {
	const title = shortSubagentTitle(item.title);
	return { profileId: canonicalDelegationProfileId(item.profileId ?? sharedProfileId), ...(title ? { title } : {}) };
}

async function launchRow<T extends BatchItem>(item: T, index: number, options: BatchRunOptions<T>, batchId: string): Promise<ForgeSubagentBatchDetails["tasks"][number]> {
	const identity = rowIdentity(item, options.profileId);
	if (options.signal?.aborted) return { ...identity, status: "cancelled", error: "Not launched: the invocation was cancelled." };
	const earlier = item.continueId ? options.items.findIndex((other) => other.continueId === item.continueId) : index;
	if (earlier !== index) return { ...identity, status: "failed", error: `Not launched: item #${earlier + 1} already continues ${item.continueId}.` };
	try {
		const { details, text } = await options.launch(item, batchId);
		const run = singleOutputOf(details, text);
		return {
			...identity,
			profileId: run.profileId,
			status: run.status === "running" || run.status === "cancelled" ? run.status : "failed",
			...(run.id ? { id: run.id } : {}),
			...(run.model ? { model: run.model } : {}),
			...(run.thinkingLevel !== undefined ? { thinkingLevel: run.thinkingLevel } : {}),
			...(run.error !== undefined ? { error: rowError(run.error) } : {}),
			...(run.warnings ? { warnings: run.warnings } : {}),
			...(details.execution ? { execution: details.execution } : {}),
		};
	} catch (error) {
		return { ...identity, status: "failed", error: rowError(error instanceof Error ? error.message : String(error)) };
	}
}

function rowError(message: string): string {
	return clip(plainSubagentText(message).trim(), MAX_ROW_ERROR_CHARS) || "Unknown error.";
}

function batchText(batchId: string, tasks: readonly ForgeSubagentBatchRow[], usageNote: string, aborted: boolean): string {
	const launched = tasks.filter((task) => task.id !== undefined).length;
	const lines = [`Batch ${batchId}: ${launched}/${tasks.length} background subagents launched.`];
	// Items failing for the same reason (e.g. a disabled profile) share one line.
	const failures = new Map<string, string[]>();
	for (const [index, task] of tasks.entries()) {
		const label = `#${index + 1}${task.title ? ` ${task.title}` : ""}`;
		if (task.id !== undefined) lines.push(`${label}: ${task.id}`);
		else {
			const reason = `${task.status}: ${task.error ?? "not launched"}`;
			failures.set(reason, [...(failures.get(reason) ?? []), label]);
		}
	}
	for (const [reason, labels] of failures) lines.push(`${labels.join(", ")} ${reason}`);
	if (aborted && launched) lines.push("The invocation was cancelled; tasks already launched keep running.");
	if (launched) lines.push(`Collect with forge_subagent_task action result and batchId ${batchId} or a task id; action cancel takes a task id. ${usageNote}`);
	return lines.join("\n");
}

export function renderSubagentBatch(details: ForgeSubagentBatchDetails, expanded: boolean, theme: Theme): Container {
	const tasks = details.tasks;
	const count = (status: string) => tasks.filter((task) => task.status === status).length;
	const pending = count("pending");
	const failed = count("failed");
	const cancelled = count("cancelled");
	const line = (text: string | undefined) => plainSubagentText(String(text ?? "")).replace(/\s+/g, " ").trim();
	const header = [
		`${count("running")}/${tasks.length} background started`,
		...(pending ? [`${pending} pending`] : []),
		...(failed ? [`${failed} failed`] : []),
		...(cancelled ? [`${cancelled} cancelled`] : []),
	].join(" · ");
	const container = new Container();
	container.addChild(new Text(theme.fg(failed ? "warning" : "accent", `↗ ${header}`) + theme.fg("dim", ` · ${line(details.batchId)}`), 0, 0));
	if (details.title) container.addChild(new Text(theme.fg("text", line(details.title)), 2, 0));
	const shown = expanded ? tasks : tasks.slice(0, MAX_COLLAPSED_ROWS);
	for (const [index, task] of shown.entries()) {
		const bad = task.status === "failed";
		const icon = bad ? "✗" : task.status === "running" ? "↗" : task.status === "pending" ? "●" : "○";
		const facts = [
			line(task.title) || line(task.profileId),
			...(task.id ? [line(task.id)] : []),
			...(expanded && task.title ? [line(task.profileId)] : []),
			...(expanded && task.model ? [`${line(task.model)} · thinking ${line(task.thinkingLevel ?? "unknown")}`] : []),
			...(task.id ? [] : [task.status]),
		].join(" · ");
		const error = task.error ? `: ${expanded ? line(task.error) : clip(line(task.error), 160)}` : "";
		container.addChild(new Text(theme.fg(bad ? "error" : "toolOutput", `${icon} #${index + 1} ${facts}${error}`), 2, 0));
		if (expanded) for (const warning of task.warnings ?? []) container.addChild(new Text(theme.fg("warning", line(warning)), 4, 0));
	}
	if (shown.length < tasks.length) container.addChild(new Text(theme.fg("dim", `… ${tasks.length - shown.length} more`), 2, 0));
	return container;
}
