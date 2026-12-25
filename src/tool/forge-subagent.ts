import type { AgentToolResult, AgentToolUpdateCallback } from "@earendil-works/pi-agent-core";
import { Text } from "@earendil-works/pi-tui";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import type { AgentResponse, SubagentDiagnostic } from "../contract/index.ts";
import type { ForgeSubagentPreparedRun, ForgeSubagentRuntime, SubagentBackendExecutionUpdate } from "../runtime/subagent-runtime.ts";
import { ForgeSubagentOutput, isBatchDetails, launchSubagentBatch, MAX_BATCH_TASKS, renderSubagentBatch, shortSubagentTitle, singleOutputOf, surfacedDiagnostics, type ForgeSubagentBatchDetails } from "./forge-subagent-batch.ts";
import { mapForgeSubagentResponseUsage } from "./forge-subagent-usage.ts";
import { appendSubagentUsageEntry, hostRecordsUsageEntries } from "./native-usage.ts";
import { timedOutNote } from "./timeout-note.ts";
import type { ForgeNestedUsage } from "@zihanw/pi-forge/subagent";
import { canonicalDelegationProfileId, isValidSubagentTimeoutMs, loadForgeSubagentSettings, MAX_SUBAGENT_TIMEOUT_MS, MIN_SUBAGENT_TIMEOUT_MS, profileAuthorizationHint, resolveSubagentProfilePolicy } from "../config/subagents.ts";
import type { ForgeHostSession } from "../host/session.ts";
import { backgroundTasksFor } from "../runtime/background-tasks.ts";
import { withSubagentDialog } from "../ui/dialog-gate.ts";
import { snapshotSubagentExecution, type SubagentExecutionDisplay } from "../ui/execution-display.ts";
import { renderSubagentCard } from "../ui/subagent-card.ts";
import { plainSubagentText } from "../ui/plain-text.ts";

const APPROVE = "Approve and run";
const VIEW_FULL_PROMPT = "View full prompt";
const REJECT = "Reject";
const MAX_PROGRESS_ITEMS = 100;
const MAX_RENDER_PROGRESS_LINES = 8;

const thinkingLevelType = [Type.Literal("off"), Type.Literal("minimal"), Type.Literal("low"), Type.Literal("medium"), Type.Literal("high"), Type.Literal("xhigh"), Type.Literal("max")] as const;

const ForgeSubagentBatchItem = Type.Object({
	task: Type.String({ minLength: 1 }),
	title: Type.Optional(Type.String({ minLength: 1 })),
	profileId: Type.Optional(Type.String({ minLength: 1 })),
	model: Type.Optional(Type.String({ minLength: 1 })),
	thinkingLevel: Type.Optional(Type.Union([...thinkingLevelType])),
	timeoutMs: Type.Optional(Type.Integer({ minimum: MIN_SUBAGENT_TIMEOUT_MS, maximum: MAX_SUBAGENT_TIMEOUT_MS })),
	cwd: Type.Optional(Type.String({ minLength: 1 })),
	keepContext: Type.Optional(Type.Boolean()),
	continueId: Type.Optional(Type.String({ minLength: 1 })),
});

const ForgeSubagentParameters = Type.Object({
	cwd: Type.Optional(Type.String({ minLength: 1, description: "Unattended: inside the parent cwd or an allowedWorkingDirectories root." })),
	keepContext: Type.Optional(Type.Boolean({ description: "Retain full in-process history until release or parent shutdown." })),
	continueId: Type.Optional(Type.String({ minLength: 1, description: "Same parent, profile, model, thinking, tools, cwd and timeout only." })),
	background: Type.Optional(Type.Boolean({ description: "Return a task id immediately. Parent shutdown cancels work." })),
	notifyOnComplete: Type.Optional(Type.Boolean({ description: "False suppresses any delivery. True cannot override human settings." })),
	profileId: Type.Optional(Type.String({ minLength: 1, description: "Required for one task; optional batch default when each item specifies its own profileId." })),
	task: Type.Optional(Type.String({ minLength: 1, description: "One task. Mutually exclusive with tasks." })),
	tasks: Type.Optional(Type.Array(ForgeSubagentBatchItem, { minItems: 1, maxItems: MAX_BATCH_TASKS, description: "Independent background launches. Rows override shared fields; continuations inherit their original model, thinking, cwd and timeout." })),
	title: Type.Optional(Type.String({ minLength: 1, description: "Task or batch label. Rows can have their own titles." })),
	delivery: Type.Optional(Type.Union([Type.Literal("silent"), Type.Literal("notify"), Type.Literal("report"), Type.Literal("batch")], { description: "Background: silent, notify per task (default), report inline if allowed and short (else notify), or one batch notice after all tasks finish." })),
	backend: Type.Optional(Type.String({ minLength: 1, description: "Interactive approval only." })),
	model: Type.Optional(Type.String({ minLength: 1, description: "provider/id; omit for profile or retained default." })),
	thinkingLevel: Type.Optional(Type.Union([...thinkingLevelType], { description: "Use only a supported level." })),
	timeoutMs: Type.Optional(Type.Integer({ minimum: MIN_SUBAGENT_TIMEOUT_MS, maximum: MAX_SUBAGENT_TIMEOUT_MS, description: "Best-effort abort in ms; defaults to profile. Omit on continuation to keep original timeout." })),
});

type ForgeSubagentParams = Static<typeof ForgeSubagentParameters>;
type ForgeSubagentRunParams = Omit<ForgeSubagentParams, "task" | "tasks"> & { task: string; profileId: string; batchId?: string };

/** Shared fields under item overrides. A retained child already fixes its run settings, so shared ones do not apply to it. */
function batchItemParams(params: ForgeSubagentParams, item: Static<typeof ForgeSubagentBatchItem>, batchId: string): ForgeSubagentRunParams {
	const { task: _task, tasks: _tasks, title: _title, model, thinkingLevel, timeoutMs, cwd, ...shared } = params;
	const runSettings = item.continueId ? {} : { model, thinkingLevel, timeoutMs, cwd };
	const overrides = Object.fromEntries(Object.entries(item).filter(([, value]) => value !== undefined)) as typeof item;
	const profileId = overrides.profileId ?? shared.profileId;
	if (!profileId?.trim()) throw new Error("Missing profileId: set it on the batch or this task.");
	return { ...shared, ...runSettings, ...overrides, profileId, background: true, batchId };
}

/** Argument-shape errors fail the call itself, like Pi's own schema validation. */
function assertCallShape(params: ForgeSubagentParams): void {
	if (params.tasks === undefined) {
		if (params.task === undefined) throw new Error("Pass task for one subagent or tasks for a background batch.");
		if (!params.profileId?.trim()) throw new Error("A single task requires profileId.");
		if (params.delivery === "batch") throw new Error('delivery "batch" requires tasks; use notify, report or silent for a single task.');
		return;
	}
	if (params.task !== undefined) throw new Error("Pass either task or tasks, not both.");
	if (params.tasks.length < 1 || params.tasks.length > MAX_BATCH_TASKS) throw new Error(`tasks must contain 1 to ${MAX_BATCH_TASKS} items.`);
	if (params.background === false) throw new Error("tasks always run in the background; omit background or pass true.");
	if (params.continueId !== undefined) throw new Error("With tasks, set continueId on individual items.");
}

export type ForgeSubagentModelOverride = { provider: string; id: string };
export const FORGE_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export function isForgeThinkingLevel(value: unknown): value is typeof FORGE_THINKING_LEVELS[number] {
	return typeof value === "string" && (FORGE_THINKING_LEVELS as readonly string[]).includes(value);
}

export function parseForgeSubagentModel(value: string): { ok: true; model: ForgeSubagentModelOverride } | { ok: false; error: string } {
	const trimmed = value.trim();
	if (!trimmed) return { ok: false, error: "model must be a non-empty provider/id string." };
	const separator = trimmed.indexOf("/");
	if (separator <= 0) return { ok: false, error: "model must use provider/id format." };
	const provider = trimmed.slice(0, separator).trim();
	const id = trimmed.slice(separator + 1).trim();
	if (!provider || !id) return { ok: false, error: "model must use provider/id format with non-empty provider and id." };
	return { ok: true, model: { provider, id } };
}

export interface ForgeSubagentApprovalReceipt {
	required: boolean;
	approved: boolean;
	viewedFullPrompt: boolean;
	source: "none" | "human" | "trusted-project-config";
	executionFingerprint?: string;
	approvedAt?: string;
}

export interface ForgeSubagentToolDetails {
	status: "preparing" | "prepared" | "awaiting-approval" | "cancelled" | "running" | "completed" | "failed" | "timed-out" | "limit-reached";
	profileId: string;
	task: string;
	/** Explicit caller-supplied label only. */
	title?: string;
	approval: ForgeSubagentApprovalReceipt;
	diagnostics: SubagentDiagnostic[];
	progress: SubagentBackendExecutionUpdate[];
	response?: AgentResponse;
	execution?: SubagentExecutionDisplay;
	/** Explicit call choices are requested until preparation resolves selection. */
	requested?: { model?: string; thinkingLevel?: string; timeoutMs?: number };
	runId?: string;
	background?: boolean;
	cwd?: string;
	/** Optional v1 nested model-usage receipt consumed by the main Forge host. */
	forgeNestedUsage?: ForgeNestedUsage;
	/** True when this result credits the run's usage (set when it was recorded as a Pi usage entry). */
	usageCredited?: boolean;
	/** "session-entry": native usage was recorded with pi.appendUsage() instead of on this tool result. */
	nativeUsage?: "session-entry";
}

export interface ForgeSubagentApprovalResult {
	approved: boolean;
	viewedFullPrompt: boolean;
}

export interface ForgeSubagentToolRegistrationOptions {
	sessionProvider: () => ForgeHostSession | undefined;
	backendModel?: { provider: string; id: string };
	thinkingLevel?: string;
	/** Optional dynamic tool-description summary; returned refresh callback re-registers when it changes. */
	summarize?: (ctx: ExtensionContext) => string | Promise<string | undefined> | undefined;
}

function toolContent(text: string): AgentToolResult<ForgeSubagentToolDetails>["content"] {
	return [{ type: "text", text }];
}

function textContent(result: AgentToolResult<unknown>): string {
	if (!Array.isArray(result.content)) return "";
	return result.content.filter((part) => part.type === "text").map((part) => part.text).join("\n");
}

function renderDiagnostics(diagnostics: readonly SubagentDiagnostic[]): string {
	if (diagnostics.length === 0) return "No diagnostics.";
	return diagnostics.map((diagnostic) => `${diagnostic.level.toUpperCase()}: ${diagnostic.message}`).join("\n");
}

export function renderApprovalSummary(prepared: ForgeSubagentPreparedRun, task: string): string {
	const plan = prepared.plan;
	const lines = [
		`Subagent approval: ${plan.profile.profileId}`,
		`Task: ${task}`,
		`Target cwd: ${prepared.cwd ?? "(parent workspace)"}`,
		`Context: ${prepared.continueId ? `continue ${prepared.continueId}` : prepared.keepContext ? "retain new in-process child" : "one-shot"}`,
		`Backend: ${plan.backendId}`,
		`Model: ${plan.model.provider}/${plan.model.id}`,
		`Thinking: ${plan.thinkingLevel}`,
		...(plan.limits?.timeoutMs ? [`Timeout: ${plan.limits.timeoutMs.value} ms (${plan.limits.timeoutMs.enforcement})`] : []),
		`Prompt stack: ${plan.profile.promptStackId ?? "(none)"}`,
		`System prompt chars: ${plan.systemPrompt.length}`,
		`Messages: ${plan.messages.length}`,
		`Effective tools: ${plan.effectiveToolIds.length}`,
		`Access: ${plan.access.level} (${plan.access.executionBoundary})`,
		`Workspace mounts: ${plan.access.mounts.map((mount) => `${mount.workspaceHandle}:${mount.mode}`).join(", ") || "none"}`,
		`Process: ${plan.access.process ? "allowed" : "denied"}`,
		`Execution fingerprint: ${plan.executionFingerprint}`,
		`Conversation fingerprint: ${plan.conversationFingerprint}`,
	];
	return lines.map(plainSubagentText).join("\n");
}

function renderFullPrompt(prepared: ForgeSubagentPreparedRun, task: string): string {
	return [
		renderApprovalSummary(prepared, task),
		"",
		"--- SYSTEM PROMPT ---",
		prepared.plan.systemPrompt,
		"",
		"--- MESSAGES ---",
		...prepared.plan.messages.map((message, index) => `[${index}] ${message.role}: ${typeof message.content === "string" ? message.content : JSON.stringify(message.content)}`),
	].map(plainSubagentText).join("\n");
}

export function requestForgeSubagentApproval(
	prepared: ForgeSubagentPreparedRun,
	task: string,
	ctx: ExtensionContext,
	signal?: AbortSignal,
): Promise<ForgeSubagentApprovalResult> {
	return withSubagentDialog(ctx.ui, async () => {
		let viewedFullPrompt = false;
		while (!signal?.aborted) {
			const choice = await ctx.ui.select(renderApprovalSummary(prepared, task), [APPROVE, VIEW_FULL_PROMPT, REJECT], { signal });
			if (choice === VIEW_FULL_PROMPT) {
				viewedFullPrompt = true;
				await ctx.ui.editor("Subagent approval details (view only; edits are ignored)", renderFullPrompt(prepared, task));
				continue;
			}
			return { approved: choice === APPROVE, viewedFullPrompt };
		}
		return { approved: false, viewedFullPrompt };
	});
}

export function registerForgeSubagentTool(
	pi: ExtensionAPI,
	runtime: ForgeSubagentRuntime,
	options: ForgeSubagentToolRegistrationOptions,
): (ctx: ExtensionContext, isCurrent?: () => boolean) => Promise<void> {
	let lastSummary: string | undefined;

	const backgroundUsageNote = () => hostRecordsUsageEntries(pi)
		? "Usage is recorded at completion. Use result unless a complete report arrives."
		: "Collect once with result to record usage, even if a report arrives.";

	/** One prepared, approved and executed (or launched) run; batch items use the same path. */
	async function runOne(params: ForgeSubagentRunParams, signal: AbortSignal | undefined, onUpdate: AgentToolUpdateCallback<ForgeSubagentToolDetails> | undefined, ctx: ExtensionContext): Promise<AgentToolResult<ForgeSubagentToolDetails>> {
		const canonicalProfileId = canonicalDelegationProfileId(params.profileId);
		const title = shortSubagentTitle(params.title);
		const settings = loadForgeSubagentSettings(ctx);
		const approvalRequired = !settings.allowAgentInvocationWithoutApproval;
		const configDiagnostics = settings.warnings.map((message): SubagentDiagnostic => ({ level: "warning", code: "host.config", message }));
		const baseDetails: ForgeSubagentToolDetails = {
			status: "preparing",
			profileId: canonicalProfileId,
			task: params.task,
			...(title ? { title } : {}),
			approval: { required: approvalRequired, approved: false, viewedFullPrompt: false, source: approvalRequired ? "none" : "trusted-project-config" },
			diagnostics: configDiagnostics,
			progress: [],
			...((params.model !== undefined || params.thinkingLevel !== undefined || params.timeoutMs !== undefined) ? { requested: {
				...(params.model !== undefined ? { model: params.model } : {}),
				...(params.thinkingLevel !== undefined ? { thinkingLevel: params.thinkingLevel } : {}),
				...(params.timeoutMs !== undefined ? { timeoutMs: params.timeoutMs } : {}),
			} } : {}),
		};

		let modelOverride: ForgeSubagentModelOverride | undefined;
		if (params.model !== undefined) {
			const parsedModel = parseForgeSubagentModel(params.model);
			if (!parsedModel.ok) {
				return {
					content: toolContent(`Invalid model override: ${parsedModel.error}`),
					details: { ...baseDetails, status: "failed" },
				};
			}
			modelOverride = parsedModel.model;
		}

		if (params.thinkingLevel !== undefined && !isForgeThinkingLevel(params.thinkingLevel)) {
			return { content: toolContent(`Invalid thinkingLevel. Use one of: ${FORGE_THINKING_LEVELS.join(", ")}.`), details: { ...baseDetails, status: "failed" } };
		}
		if (params.timeoutMs !== undefined && !isValidSubagentTimeoutMs(params.timeoutMs)) {
			return { content: toolContent(`Invalid timeoutMs: use an integer from ${MIN_SUBAGENT_TIMEOUT_MS} to ${MAX_SUBAGENT_TIMEOUT_MS} milliseconds.`), details: { ...baseDetails, status: "failed" } };
		}

		const session = options.sessionProvider();
		if (!session) {
			return { content: toolContent("pi-forge-subagents: no Forge host session (start a session first)."), details: { ...baseDetails, status: "failed" } };
		}
		const retained = params.continueId ? runtime.continuationInfo?.(params.continueId, ctx) : undefined;
		const policy = resolveSubagentProfilePolicy(settings, canonicalProfileId, approvalRequired ? (params.backend ?? retained?.backendId) : undefined);
		if (!policy.enabled) {
			const hint = profileAuthorizationHint(settings, canonicalProfileId);
			return {
				content: toolContent(`Pi Forge agent profile "${params.profileId}" is not enabled for subagent delegation.${hint ? ` ${hint}` : ""}`),
				details: { ...baseDetails, status: "failed" },
			};
		}
		if (!approvalRequired && (modelOverride || params.thinkingLevel !== undefined) && !policy.allowAgentModelOverrides) {
			return {
				content: toolContent("Subagent invocation was not run: unattended invocation is pinned to the profile/configured model and thinking level. Enable allowAgentModelOverrides in trusted subagent configuration or use an interactively approved run."),
				details: {
					...baseDetails,
					status: "failed",
					approval: { required: false, approved: false, viewedFullPrompt: false, source: "trusted-project-config" },
				},
			};
		}
		if (!approvalRequired && params.backend && params.backend !== policy.backend.id) {
			return {
				content: toolContent(`Subagent invocation was not run: unattended invocation is pinned to the configured backend "${policy.backend.id}". To use "${params.backend}", run interactively or change the trusted subagent configuration.`),
				details: {
					...baseDetails,
					status: "failed",
					approval: { required: false, approved: false, viewedFullPrompt: false, source: "trusted-project-config" },
				},
			};
		}
		if (params.backend && !runtime.backendIds().includes(params.backend)) {
			return {
				content: toolContent(`Unknown backend: ${params.backend}. Registered backends: ${runtime.backendIds().join(", ") || "none"}.`),
				details: { ...baseDetails, status: "failed" },
			};
		}
		if (approvalRequired && !ctx.hasUI) {
			return {
				content: toolContent("Subagent invocation was not run: interactive human approval is unavailable."),
				details: { ...baseDetails, status: "cancelled" },
			};
		}

		onUpdate?.({ content: toolContent("Preparing the exact subagent prompt; provider transport is still closed."), details: baseDetails });
		let prepared: ForgeSubagentPreparedRun | undefined;
		let latestDetails = baseDetails;
		try {
			const preparation = await runtime.prepare(canonicalProfileId, params.task, ctx, {
				backendId: policy.backend.id,
				// Omitted: the runtime uses a retained child's timeout, else the profile timeout.
				...(params.timeoutMs !== undefined ? { timeoutMs: params.timeoutMs } : {}),
				unattended: !approvalRequired,
				...(params.cwd !== undefined ? { cwd: params.cwd } : {}),
				...(params.continueId ? { continueId: params.continueId } : {}),
				keepContext: Boolean(params.keepContext || params.continueId),
				...(modelOverride ? { model: modelOverride } : {}),
				...(params.thinkingLevel !== undefined ? { thinkingLevel: params.thinkingLevel } : {}),
			});
			if (!preparation.ok) {
				const diagnostics = [...configDiagnostics, ...preparation.diagnostics];
				return {
					content: toolContent(`Subagent preparation failed:\n${renderDiagnostics(diagnostics)}`),
					details: { ...baseDetails, status: "failed", diagnostics },
				};
			}
			prepared = preparation.prepared;
			const preparedDetails: ForgeSubagentToolDetails = {
				...baseDetails,
				status: approvalRequired ? "awaiting-approval" : "prepared",
				execution: snapshotSubagentExecution(prepared, params.background ? "background" : "foreground"),
				diagnostics: [...configDiagnostics, ...prepared.diagnostics],
			};
			latestDetails = preparedDetails;
			onUpdate?.({
				content: toolContent(approvalRequired ? "The exact plan is ready and awaiting human approval." : "The exact plan is ready; approval bypassed by trusted-project configuration."),
				details: preparedDetails,
			});

			const approval = approvalRequired
				? await requestForgeSubagentApproval(prepared, params.task, ctx, signal)
				: { approved: true, viewedFullPrompt: false };
			if (!approval.approved) {
				await runtime.discard(prepared);
				prepared = undefined;
				return {
					content: toolContent("Subagent invocation was rejected by the human before provider transport."),
					details: { ...preparedDetails, status: "cancelled", approval: { required: true, approved: false, viewedFullPrompt: approval.viewedFullPrompt, source: "none" } },
				};
			}

			const approvedAt = new Date().toISOString();
			const progress: SubagentBackendExecutionUpdate[] = [];
			const running: ForgeSubagentToolDetails = {
				...preparedDetails,
				status: "running",
				approval: {
					required: approvalRequired,
					approved: true,
					viewedFullPrompt: approval.viewedFullPrompt,
					source: approvalRequired ? "human" : "trusted-project-config",
					// Structured audit receipt, not emitted in model-facing content.
					executionFingerprint: prepared.plan.executionFingerprint,
					approvedAt,
				},
				progress,
			};
			latestDetails = running;
			if (signal?.aborted) throw new DOMException("Invocation cancelled before launch.", "AbortError");
			if (params.background) {
				const launched = await backgroundTasksFor(runtime).launch(prepared, ctx, {
					notifyOnComplete: params.notifyOnComplete,
					...(title ? { title } : {}),
					...(params.batchId ? { batchId: params.batchId } : {}),
					...(params.delivery ? { delivery: params.delivery } : {}),
					unattended: !approvalRequired,
					requiresModelOverridePermission: Boolean(modelOverride || params.thinkingLevel !== undefined),
					// Pi 1.8+: credit usage when the task ends, so uncollected/cancelled runs are not lost.
					recordUsage: (response, profileId) => appendSubagentUsageEntry(pi, response.model, mapForgeSubagentResponseUsage(response).native, profileId, ctx.sessionManager),
				});
				prepared = undefined;
				return {
					content: toolContent(`Background subagent launched: ${launched.id}. Use forge_subagent_task with action status/result/cancel and this id. ${backgroundUsageNote()}`),
					details: { ...running, status: "running", runId: launched.id, background: true, cwd: launched.cwd },
				};
			}
			onUpdate?.({ content: toolContent("Subagent running."), details: running });
			const response = await runtime.execute(prepared, ctx, signal, (update) => {
				progress.push(structuredClone(update));
				if (progress.length > MAX_PROGRESS_ITEMS) progress.splice(0, progress.length - MAX_PROGRESS_ITEMS);
				onUpdate?.({ content: toolContent(update.message), details: { ...running, progress: [...progress] } });
			});
			const ranWithNoTools = prepared.plan.effectiveToolIds.length === 0;
			prepared = undefined;
			try { runtime.takeReport?.(response.runId); } catch { /* Report disposal must not lose the final usage receipt. */ }
			const mappedUsage = mapForgeSubagentResponseUsage(response);
			// Pi 1.8+: record the child's usage under its own model; the result then carries no native usage.
			const usageEntryRecorded = appendSubagentUsageEntry(pi, response.model, mappedUsage.native, running.profileId, ctx.sessionManager);
			const finalDetails: ForgeSubagentToolDetails = {
				...running,
				status: response.status,
				progress: [...progress],
				response,
				...(mappedUsage.nested ? { forgeNestedUsage: mappedUsage.nested } : {}),
				...(usageEntryRecorded ? { usageCredited: true, nativeUsage: "session-entry" as const } : {}),
			};
			// Unattended runs have no approval dialog, so surface the plan
			// diagnostics that explain the effective tool set (or its absence)
			// directly in the tool result; otherwise a silent empty tool
			// intersection looks like a model failure.
			const notes: string[] = [];
			if (response.continuationId) notes.push(`Retained child: ${response.continuationId}. Continue with the same profile and continueId; release with forge_subagent_task action release.`);
			if (ranWithNoTools) {
				notes.push("Warning: the subagent ran with NO tools. The intersection of the prompt-stack tool policy, the backend tool catalog, and the access preset was empty.");
			}
			const surfaced = surfacedDiagnostics(finalDetails.diagnostics);
			if (surfaced.length > 0) {
				notes.push(`Preparation diagnostics:\n${renderDiagnostics(surfaced)}`);
			}
			const outputText = response.status === "failed"
				? `Subagent failed: ${JSON.stringify(response.error ?? {})}`
				: response.output?.text ?? `(no output; final status: ${response.status})`;
			const timeoutNote = timedOutNote(response);
			return {
				content: toolContent([...(timeoutNote ? [timeoutNote] : []), outputText, ...notes].join("\n\n")),
				details: finalDetails,
				...(mappedUsage.native && !usageEntryRecorded ? { usage: mappedUsage.native } : {}),
			};
		} catch (error) {
			if (prepared) await runtime.discard(prepared).catch(() => undefined);
			if (signal?.aborted || (error instanceof Error && error.name === "AbortError")) {
				return { content: toolContent("Subagent invocation was cancelled."), details: { ...latestDetails, status: "cancelled" } };
			}
			const message = error instanceof Error ? error.message : String(error);
			return { content: toolContent(`Subagent invocation failed: ${message}`), details: { ...latestDetails, status: "failed" } };
		}
	}

	function register(embedded?: string) {
		pi.registerTool({
			name: "forge_subagent",
			label: "Forge Subagent",
			description: forgeSubagentToolDescription(embedded),
			parameters: ForgeSubagentParameters,
			executionMode: "parallel",
			outputSchema: ForgeSubagentOutput,
			async execute(_toolCallId, params, signal, onUpdate, ctx): Promise<AgentToolResult<ForgeSubagentToolDetails | ForgeSubagentBatchDetails>> {
				assertCallShape(params);
				if (params.tasks) {
					const title = shortSubagentTitle(params.title);
					return launchSubagentBatch({
						items: params.tasks,
						...(params.profileId ? { profileId: canonicalDelegationProfileId(params.profileId) } : {}),
						...(title ? { title } : {}),
						...(params.delivery ? { delivery: params.delivery } : {}),
						sequential: !loadForgeSubagentSettings(ctx).allowAgentInvocationWithoutApproval,
						usageNote: backgroundUsageNote(),
						manager: backgroundTasksFor(runtime),
						signal, onUpdate,
						launch: async (item, batchId) => {
							// No onUpdate: single-run updates carry the prompt.
							const result = await runOne(batchItemParams(params, item, batchId), signal, undefined, ctx);
							return { details: result.details, text: textContent(result) };
						},
					});
				}
				const result = await runOne({ ...params, task: params.task!, profileId: params.profileId! }, signal, onUpdate, ctx);
				return { ...result, structuredContent: singleOutputOf(result.details, textContent(result)) };
			},

			renderCall(_args, theme) {
				// Pi retains the call block after completion: dynamic task/selection belongs in the result only.
				return new Text(theme.fg("toolTitle", theme.bold("forge subagent")), 0, 0);
			},

			renderResult(result, { expanded, isPartial }, theme) {
				const details = result.details;
				if (isBatchDetails(details)) return renderSubagentBatch(details, expanded, theme);
				// Thrown argument errors have empty details.
				if (!Array.isArray(details?.progress)) return new Text(plainSubagentText(textContent(result) || "(no subagent result)"), 0, 0);
				const output = textContent(result) || details.response?.output?.text;
				const expandedProgress = details.progress.filter((update) => plainSubagentText(update.message).trim() !== plainSubagentText(output ?? "").trim());
				return renderSubagentCard({
					profileId: details.profileId, title: expanded ? undefined : details.title ?? details.task, status: details.status,
					execution: details.execution, response: details.response,
					launchEvent: details.background === true && details.status === "running" && !details.response,
					live: isPartial, output,
					progress: details.progress.at(-1)?.message,
					requested: details.requested,
					warnings: [
						...details.diagnostics.filter((d) => d.level !== "info"),
						...(details.response?.effectiveToolIds?.length === 0 ? [{ level: "warning" as const, code: "tools.none", message: "The subagent ran with NO tools. The intersection of the prompt-stack tool policy, the backend tool catalog, and the access preset was empty." }] : []),
					],
					details: [
						`Approval: ${approvalText(details.approval)}`,
						...(details.approval.executionFingerprint ? [`Execution fingerprint: ${details.approval.executionFingerprint}`] : []),
						...(details.approval.approvedAt ? [`Approved at: ${details.approval.approvedAt}`] : []),
						...(details.execution ? [`Run: ${details.execution.runId}`, `Mode: ${details.execution.mode}`, `Context: ${details.execution.contextMode}`, `Backend: ${details.execution.backendId}`, `Cwd: ${details.execution.cwd ?? "(parent workspace)"}`] : []),
						...(details.title ? [`Title: ${details.title}`] : []),
						`─── Delegated task ───\n${details.task}`,
						...(expandedProgress.length ? ["─── Live progress ───", ...expandedProgress.slice(-MAX_RENDER_PROGRESS_LINES).map((u) => `${u.phase}: ${u.message}`)] : []),
						...(details.diagnostics.some((d) => d.level === "info") ? [`─── Diagnostics ───\n${renderDiagnostics(details.diagnostics.filter((d) => d.level === "info"))}`] : []),
					],
				}, expanded, theme);
			},
		});
	}

	async function refresh(ctx: ExtensionContext, isCurrent: () => boolean = () => true): Promise<void> {
		if (!isCurrent()) return;
		let summary: string | undefined;
		let failed = false;
		try {
			summary = await options.summarize?.(ctx);
		} catch {
			failed = true;
			summary = undefined;
		}
		// A session may have shut down/replaced while the catalog lookup was pending.
		if (!isCurrent()) return;
		// Keep the last good embedded summary when a transient catalog failure occurs.
		if (failed && lastSummary !== undefined) return;
		if (summary === lastSummary) return;
		lastSummary = summary;
		register(summary);
	}

	register(undefined);
	return refresh;
}

function forgeSubagentToolDescription(embedded?: string): string {
	const lines = [
		"Delegate one task or a background batch. Use forge_subagent_task for inbox, results, cancellation and release.",
		embedded ? "Profiles below; use forge_subagent_profiles with verbose:true for details." : "Use forge_subagent_profiles first unless the user specified a profile ID.",
		"Each item needs human approval unless trusted settings allow unattended invocation. Unattended model/thinking overrides need allowAgentModelOverrides; no fallback or clamping.",
		"Backend tools are restricted, not necessarily sandboxed. pi-bwrap-write modifies the selected workspace. Handles expire with the parent session.",
		"Messages require notifyOnComplete; inline output also requires allowReportDelivery. Verify reports and do not repeat rejected requests.",
	].join(" ");
	return embedded ? `${lines}\n\n${embedded}` : lines;
}

function approvalText(approval: ForgeSubagentApprovalReceipt): string {
	if (!approval.approved) return approval.required ? "not approved" : "not executed";
	if (approval.source === "trusted-project-config") return "per-run approval bypassed by trusted-project config";
	return `approved${approval.viewedFullPrompt ? " after full-prompt review" : ""}`;
}
