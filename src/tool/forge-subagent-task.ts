import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Container, Text } from "@earendil-works/pi-tui";
import type { AgentResponse } from "../contract/index.ts";
import { renderSubagentCard } from "../ui/subagent-card.ts";
import { plainSubagentText } from "../ui/plain-text.ts";
import { Type } from "typebox";
import type { ForgeHostSession } from "../host/session.ts";
import { backgroundTasksFor, type ForgeBackgroundTasks, type ForgeContinuationSummary } from "../runtime/background-tasks.ts";
import type { ForgeSubagentRuntime } from "../runtime/subagent-runtime.ts";
import { mapForgeSubagentResponseUsage } from "./forge-subagent-usage.ts";
import { collectedText, collectTasks, contextRows, errorText, isActive, resultRow, taskResultText, taskRow, TaskToolOutput, type CollectedTask, type InboxTaskStatus } from "./forge-subagent-collect.ts";

/** Batch inbox owned by the background-task manager. */
interface InboxPort {
	/** Launch-branch-visible tasks that still need attention: active, or ready and uncollected. */
	inbox(ctx: ExtensionContext, batchId?: string): InboxTaskStatus[];
}

const MAX_IDS = 32;
type Action = TaskToolOutput["action"];
interface Selection { action: Action; id?: string; ids?: string[]; batchId?: string }

/** Reject ambiguous selections before anything is claimed. */
function checkSelection({ action, id, ids, batchId }: Selection): void {
	if (ids !== undefined && action !== "result") throw new Error("ids applies only to result.");
	if (batchId !== undefined && action !== "result" && action !== "inbox") throw new Error("batchId applies only to result and inbox.");
	if (action === "inbox") {
		if (id) throw new Error("inbox takes an optional batchId, not an id; use status for one task.");
		return;
	}
	if (action === "result") {
		const given = [id, ids, batchId].filter((value) => value !== undefined).length;
		if (given === 0) throw new Error("result requires an id, ids or batchId.");
		if (given > 1) throw new Error("result takes exactly one of id, ids or batchId.");
		if (ids && (ids.length < 1 || ids.length > MAX_IDS)) throw new Error(`ids must list 1 to ${MAX_IDS} tasks.`);
		if (ids && new Set(ids).size !== ids.length) throw new Error("ids must be unique.");
	}
	if (action !== "status" && action !== "contexts" && !id && !ids && !batchId) throw new Error(`${action} requires an id.`);
}

/** Management itself never starts inference or claims usage during read-only inspection. */
export function registerForgeSubagentTaskTool(
	pi: ExtensionAPI,
	runtime: ForgeSubagentRuntime,
	sessionProvider: () => ForgeHostSession | undefined,
): void {
	pi.registerTool({
		name: "forge_subagent_task",
		label: "Forge Subagent Task",
		description: "Inspect same-parent background tasks (status, optional id), list tasks still running or waiting for collection (inbox, optional batchId; read-only), collect finished results and their usage once (result with one of: id, ids for up to 32 tasks, or batchId for every ready uncollected task of a batch; running tasks are never collected), cancel a task (cancel, run id), or list retained contexts (contexts: profile/model/thinking/cwd only, no output or usage claim), or release retained in-process context (release, continuation id or finished background task id; running tasks must be cancelled first). Result collection requires the launch branch or its descendant. Background completion notifications are controlled at launch and by the human notifyOnComplete setting; this management tool does not schedule them. Handles expire on parent session shutdown/reload.",
		parameters: Type.Object({
			action: Type.Union([Type.Literal("status"), Type.Literal("inbox"), Type.Literal("result"), Type.Literal("cancel"), Type.Literal("release"), Type.Literal("contexts")]),
			id: Type.Optional(Type.String({ minLength: 1, description: "Run id for status/result/cancel, continuation or finished task id for release; ignored by contexts." })),
			ids: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1, maxItems: MAX_IDS, description: "Unique run ids to collect together; result only. A failing id does not affect the others." })),
			batchId: Type.Optional(Type.String({ minLength: 1, description: "Batch id for inbox, or for result to collect its ready uncollected tasks." })),
		}),
		outputSchema: TaskToolOutput,
		executionMode: "parallel",
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const { action, batchId } = params;
			const structured = (output: Omit<TaskToolOutput, "action">): TaskToolOutput => ({ action, ...output });
			try {
				if (!sessionProvider()) throw new Error("No Forge host session.");
				checkSelection(params);
				const manager = backgroundTasksFor(runtime) as ForgeBackgroundTasks & InboxPort;
				if (action === "release") {
					const released = await manager.release(ctx, params.id!);
					const receipt = { continuationId: released.continuationId, ...(released.taskId ? { taskId: released.taskId } : {}) };
					return { content: [{ type: "text", text: `Released retained child ${released.continuationId}${released.taskId ? ` (task ${released.taskId})` : ""}.` }], details: { action, id: params.id, ...receipt }, structuredContent: structured({ tasks: [], released: receipt }) };
				}
				if (action === "contexts") {
					const contexts = manager.contexts(ctx);
					return { content: [{ type: "text", text: contexts.map((c) => `${c.id}: ${c.profileId} ${c.model.provider}/${c.model.id} thinking=${c.thinkingLevel} cwd=${c.cwd}`).join("\n") || "No retained contexts in this parent session." }], details: { action, contexts }, structuredContent: structured({ tasks: [], contexts: contextRows(contexts) }) };
				}
				if (action === "cancel") {
					const task = await manager.cancel(ctx, params.id!);
					return { content: [{ type: "text", text: `${task.id}: ${task.status}. Use result to collect any partial output/usage.` }], details: { action, task }, structuredContent: structured({ tasks: [taskRow(task)] }) };
				}
				if (action === "status") {
					const tasks = manager.status(ctx, params.id);
					return { content: [{ type: "text", text: tasks.map((task) => `${task.id}: ${task.status} (${task.profileId})${task.collected ? " [collected]" : ""}${task.continuationId ? ` [retained: ${task.continuationId}]` : ""}`).join("\n") || "No background tasks in this parent session." }], details: { action, tasks }, structuredContent: structured({ tasks: tasks.map(taskRow) }) };
				}
				const batch = batchId ? { batchId } : {};
				if (action === "inbox") {
					const tasks = manager.inbox(ctx, batchId);
					const ready = tasks.filter((task) => !isActive(task)).length;
					const lines = tasks.map((task) => `${task.id}: ${task.status} (${task.profileId})${task.title ? ` ${task.title}` : ""}${task.batchId ? ` [batch: ${task.batchId}]` : ""}`);
					const text = tasks.length ? `${ready} ready, ${tasks.length - ready} active.\n${lines.join("\n")}${ready ? "\nCollect ready tasks with result and ids or batchId." : ""}`
						: `Nothing running or waiting for collection${batchId ? ` in batch ${batchId}` : ""}.`;
					return { content: [{ type: "text", text }], details: { action, ...batch, tasks }, structuredContent: structured({ ...batch, tasks: tasks.map(taskRow) }) };
				}
				if (params.id === undefined) {
					const listed = batchId ? manager.inbox(ctx, batchId) : [];
					const pending = listed.filter(isActive).map((task) => task.id);
					const ids = params.ids ?? listed.filter((task) => !isActive(task) && !task.collected).map((task) => task.id);
					const { native, ...collection } = collectTasks(ids, (id) => manager.result(ctx, id));
					const { results } = collection;
					const done = results.filter((item) => item.task?.collected).length;
					const text = [
						results.length ? `Collected ${done} of ${results.length} task${results.length === 1 ? "" : "s"}${batchId ? ` from batch ${batchId}` : ""}.` : `No ready uncollected tasks in batch ${batchId}.`,
						...results.map((item) => `## ${item.id}: ${item.task?.status ?? "unavailable"}${item.task?.title ? ` - ${item.task.title}` : ""}\n${collectedText(item)}`),
						...(pending.length ? [`Still active, not collected: ${pending.join(", ")}`] : []),
					].join("\n\n");
					return {
						content: [{ type: "text", text }],
						details: { action, ...batch, ...collection, ...(pending.length ? { pending } : {}) },
						structuredContent: structured({ ...batch, tasks: results.map(resultRow), ...(pending.length ? { pending } : {}) }),
						...(native ? { usage: native } : {}),
					};
				}
				const collected = manager.result(ctx, params.id);
				const mapped = collected.creditUsage ? mapForgeSubagentResponseUsage(collected.response) : {};
				const response = collected.response;
				return {
					content: [{ type: "text", text: taskResultText(collected.task, response) }],
					details: {
						action, task: collected.task, response,
						usageCredited: collected.creditUsage,
						...(mapped.nested ? { forgeNestedUsage: mapped.nested } : {}),
						...(collected.nativeUsageRecorded ? { nativeUsage: "session-entry" as const } : {}),
					},
					structuredContent: structured({ tasks: [resultRow({ id: params.id, task: collected.task, response, usageCredited: collected.creditUsage })] }),
					// Pi 1.8+ already recorded native usage when the task ended; attaching it here would double-count.
					...(mapped.native && !collected.nativeUsageRecorded ? { usage: mapped.native } : {}),
				};
			} catch (error) {
				const message = errorText(error);
				return { content: [{ type: "text", text: `Subagent task operation failed: ${message}` }], details: { action, status: "failed" }, structuredContent: structured({ tasks: [], status: "failed", error: message }) };
			}
		},
		renderCall(args, theme) {
			return new Text(`${theme.fg("toolTitle", theme.bold("forge subagent task "))}${theme.fg("accent", plainSubagentText(`${args.action}${args.ids?.length ? ` ${args.ids.length} tasks` : args.batchId ? ` ${args.batchId}` : ""}`))}`, 0, 0);
		},
		renderResult(result, { expanded, isPartial }, theme) {
			const text = plainSubagentText(result.content.filter((part) => part.type === "text").map((part) => part.text).join("\n"));
			const details = result.details as { action?: string; tasks?: InboxTaskStatus[]; task?: InboxTaskStatus; results?: CollectedTask[]; response?: AgentResponse; usageCredited?: boolean; contexts?: ForgeContinuationSummary[]; status?: string } | undefined;
			// A failed management operation is not a task: no profile/model/thinking line to invent.
			if (details?.status === "failed") return new Text(`${theme.fg("error", "✗")} ${theme.fg("error", theme.bold("failed"))}\n${theme.fg("error", text)}`, 0, 0);
			if (!details) return new Text(theme.fg("toolOutput", text), 0, 0);
			// Several collected results are the same card repeated; each keeps its own output and usage claim.
			const rows = Array.isArray(details.results) ? details.results.map((item) => ({ ...item, text: collectedText(item) }))
				: (details.tasks ?? (details.task ? [details.task] : [])).map((task) => ({ id: task.id, task, response: details.response, usageCredited: details.usageCredited, text, error: undefined }));
			if (rows.length) {
				const container = new Container();
				for (const [index, { id, task, response, usageCredited, text: output, error }] of rows.entries()) {
					if (index) container.addChild({ render: () => [""], invalidate() {} });
					if (!task) {
						container.addChild(new Text(`${theme.fg("error", "✗")} ${theme.fg("error", plainSubagentText(`${id}: ${error ?? "unavailable"}`))}`, 0, 0));
						continue;
					}
					container.addChild(renderSubagentCard({
						profileId: task.profileId, title: task.title, status: task.status, execution: task.execution,
						collected: task.collected, live: isPartial,
						response: details.action === "result" ? response : undefined,
						noNewUsageCredited: details.action === "result" && Boolean(response) && usageCredited === false,
						output: details.action === "result" ? (expanded || response ? output : task.error ?? "Result not yet available.") : undefined,
						warnings: task.error ? [{ level: task.status === "failed" ? "error" : "warning", code: "task.error", message: task.error }] : undefined,
						details: [`Task: ${task.id}`, ...(task.batchId ? [`Batch: ${task.batchId}`] : []), ...(task.execution ? [`Backend: ${task.execution.backendId}`, `Context: ${task.execution.contextMode}`] : []), ...(task.cwd ? [`Cwd: ${task.cwd}`] : []), ...(task.continuationId ? [`Retained child: ${task.continuationId}`] : [])],
					}, expanded, theme));
				}
				return container;
			}
			if (details.contexts?.length) return new Text(details.contexts.map((context) =>
				plainSubagentText(`${context.profileId} · ${context.model.provider}/${context.model.id} · thinking ${context.thinkingLevel ?? "unknown"}${expanded ? `\nContext: ${context.id} · retained\nBackend: ${context.backendId}\nCwd: ${context.cwd}` : ""}`)
			).join("\n\n"), 0, 0);
			return new Text(text, 0, 0);
		},
	});
}
