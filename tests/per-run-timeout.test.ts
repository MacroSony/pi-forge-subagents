import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Model, SimpleStreamOptions, TranscriptContext } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream, createFauxCore, fauxAssistantMessage, fauxToolCall, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import type { ForgePrepareRequest, ForgePrepareResponse } from "@zihanw/pi-forge/subagent";
import { negotiateSubagentTools, subagentSourceProfileFingerprint, type AgentProfileSnapshot } from "../src/contract/index.ts";
import type { ForgeHostSession } from "../src/host/session.ts";
import { createForgeSubagentRuntime, type ForgeSubagentRuntime } from "../src/runtime/subagent-runtime.ts";
import { registerForgeSubagentTool, renderApprovalSummary } from "../src/tool/forge-subagent.ts";
import { timedOutNote } from "../src/tool/timeout-note.ts";

process.env.PI_FORGE_GLOBAL_FORGE_DIR = join(tmpdir(), `pi-forge-subagents-timeout-global-${process.pid}`);

test("forge_subagent forwards a per-run timeoutMs, defaults to the profile timeout, and rejects out-of-range values", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "forge-tool-timeout-"));
	mkdirSync(join(cwd, ".pi/forge"), { recursive: true });
	// Model overrides stay disabled: a per-run timeout does not need that opt-in.
	writeFileSync(join(cwd, ".pi/forge/subagents.json"), JSON.stringify({
		allowAgentInvocationWithoutApproval: true,
		allowAgentModelOverrides: false,
		profiles: { "project:worker": { enabled: true, backend: "pi-inprocess", timeoutMs: 900_000 } },
	}));
	const runs: any[] = [];
	let tool: any;
	const runtime: ForgeSubagentRuntime = {
		backendIds: () => ["pi-inprocess"], descriptors: () => [],
		prepare: async (_profile, _task, _ctx, options) => { runs.push(options); return { ok: false, diagnostics: [] }; },
		discard: async () => {}, execute: async () => { throw new Error("not reached"); }, dispose: async () => {},
	};
	registerForgeSubagentTool({ registerTool: (definition: any) => { tool = definition; } } as any, runtime, { sessionProvider: () => ({}) as any });
	const ctx = { cwd, hasUI: false, isProjectTrusted: () => true } as any;
	const invoke = (params: any) => tool.execute("call", { profileId: "worker", task: "task", ...params }, undefined, undefined, ctx);
	try {
		assert.equal(tool.parameters.properties.timeoutMs.minimum, 1_000);
		assert.equal(tool.parameters.properties.timeoutMs.maximum, 3_600_000);

		await invoke({});
		assert.equal(runs.at(-1).timeoutMs, undefined, "omitted timeoutMs lets the runtime pick the retained-child or profile timeout");

		const result = await invoke({ timeoutMs: 2_700_000 });
		assert.equal(runs.at(-1).timeoutMs, 2_700_000, "an explicit timeoutMs overrides the profile timeout");
		assert.equal(runs.at(-1).unattended, true);
		assert.deepEqual(result.details.requested, { timeoutMs: 2_700_000 });

		await invoke({ timeoutMs: 3_600_000 });
		assert.equal(runs.at(-1).timeoutMs, 3_600_000, "the one-hour maximum is accepted");

		const count = runs.length;
		for (const bad of [999, 3_600_001, 1_500.5, 0]) {
			const rejected = await invoke({ timeoutMs: bad });
			assert.equal(rejected.details.status, "failed");
			assert.match(JSON.stringify(rejected.content), /Invalid timeoutMs/);
		}
		assert.equal(runs.length, count, "invalid timeouts never reach preparation");
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("renderApprovalSummary shows the sealed plan timeout", () => {
	const prepared = {
		plan: {
			profile: { profileId: "project:worker", promptStackId: null },
			model: { provider: "p", id: "m" }, thinkingLevel: "low", backendId: "pi-inprocess",
			systemPrompt: "system", messages: [], effectiveToolIds: [],
			limits: { timeoutMs: { value: 1_800_000, enforcement: "best-effort" } },
			access: { level: "read-only", executionBoundary: "in-process", process: false, mounts: [] },
			executionFingerprint: "execution", conversationFingerprint: "conversation",
		},
	} as any;
	assert.match(renderApprovalSummary(prepared, "task"), /Timeout: 1800000 ms \(best-effort\)/);
});

test("timedOutNote only marks timed-out responses and names the enforced limit", () => {
	assert.equal(timedOutNote(undefined), undefined);
	assert.equal(timedOutNote({ status: "completed" } as any), undefined);
	const note = timedOutNote({ status: "timed-out", enforcedTimeoutMs: 1_000 } as any)!;
	assert.match(note, /^Subagent timed out after 1000 ms/);
	assert.match(note, /partial/);
	assert.match(note, /timeoutMs \(max 3600000\)/);
});

const PROVIDER = "pi-forge-timeout-fixture";
const API = "pi-forge-timeout-api";
const MODEL_ID = "timeout-model";

function snapshotFor(): AgentProfileSnapshot {
	const snapshot: AgentProfileSnapshot = {
		schemaVersion: 1, profileId: "project:worker",
		profile: { schemaVersion: 1, type: "pi-forge.agent-profile", id: "worker", model: { provider: PROVIDER, id: MODEL_ID }, thinkingLevel: "medium", promptStack: null },
		promptStackId: null, promptStack: null, dependencies: [],
		profileFingerprint: `sha256:v1:${"0".repeat(64)}`, promptStackFingerprint: null,
	};
	snapshot.profileFingerprint = subagentSourceProfileFingerprint(snapshot.profile);
	return snapshot;
}

/** The child request never answers; it only ends when the host aborts it. */
function stallUntilAborted(model: Model<any>, options?: SimpleStreamOptions) {
	const stream = createAssistantMessageEventStream();
	const finish = () => {
		const message = {
			role: "assistant" as const, content: [], api: model.api, provider: model.provider, model: model.id,
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			stopReason: "aborted" as const, errorMessage: "aborted by host", timestamp: Date.now(),
		};
		stream.push({ type: "error", reason: "aborted", error: message } as any);
		stream.end(message as any);
	};
	if (options?.signal?.aborted) finish();
	else options?.signal?.addEventListener("abort", finish, { once: true });
	return stream;
}

test("a real in-process child is cut off at the per-run timeout and the parent is told it timed out", async () => {
	const faux = createFauxCore({ api: API, provider: PROVIDER, models: [{ id: MODEL_ID, name: "timeout fixture", reasoning: true }] });
	faux.setResponses([
		fauxAssistantMessage(fauxToolCall("forge_subagent", { profileId: "project:worker", task: "Never finishes.", timeoutMs: 1_000 }, { id: "parent-tool-call" })),
		fauxAssistantMessage("Parent saw the timeout."),
	]);
	let calls = 0;
	const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, allowModelNetwork: false });
	modelRuntime.registerProvider(PROVIDER, {
		api: API, baseUrl: "https://timeout.invalid", apiKey: "synthetic-key",
		// Call 2 is the nested child; the parent's two turns use the faux script.
		streamSimple: (model: Model<any>, context: TranscriptContext, options?: SimpleStreamOptions) => (++calls === 2 ? stallUntilAborted(model, options) : faux.streamSimple(model, context, options)),
		models: [{ id: MODEL_ID, name: "timeout fixture", reasoning: true, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 32_000, maxTokens: 4_000 }],
	});

	const cwd = mkdtempSync(join(tmpdir(), "pi-forge-timeout-"));
	mkdirSync(join(cwd, ".pi", "forge"), { recursive: true });
	// The profile allows a full minute; the per-run value must win.
	writeFileSync(join(cwd, ".pi", "forge", "subagents.json"), JSON.stringify({
		allowAgentInvocationWithoutApproval: true,
		profiles: { "project:worker": { enabled: true, backend: "pi-inprocess", timeoutMs: 60_000 } },
	}), "utf8");
	const snapshot = snapshotFor();
	const hostSession = {
		resolveProfile: async () => ({ snapshot }),
		prepare: async (request: ForgePrepareRequest) => {
			const negotiation = negotiateSubagentTools(request.backend.toolCatalog as never, undefined, { level: request.access.level, network: request.access.network, allowProcess: request.access.allowProcess } as never);
			const response: ForgePrepareResponse = {
				profileId: "project:worker", model: request.backend.model, thinkingLevel: "medium",
				systemPrompt: "You are a nested synthetic worker.",
				messages: [{ role: "user", content: [{ type: "text", text: request.task.text }], protectedTask: true, source: "delegated-task" }],
				effectiveToolIds: negotiation.effectiveToolIds, effectiveToolNames: negotiation.effectiveToolNames,
				diagnostics: negotiation.diagnostics, profileSnapshot: snapshot, preparedAt: "2026-11-21T00:00:00.000Z",
			};
			return response;
		},
	} as unknown as ForgeHostSession;
	const runtime = createForgeSubagentRuntime(() => hostSession, {});
	const sessionManager = SessionManager.create(cwd, join(cwd, "sessions"));
	const resourceLoader = new DefaultResourceLoader({
		cwd, agentDir: join(cwd, "agent"), noSkills: true, noPromptTemplates: true, noThemes: true,
		systemPrompt: "You are the parent synthetic agent.",
		extensionFactories: [(pi) => { registerForgeSubagentTool(pi, runtime, { sessionProvider: () => hostSession }); }],
	});
	await resourceLoader.reload();

	let session: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;
	try {
		session = (await createAgentSession({
			cwd, agentDir: join(cwd, "agent"), modelRuntime, model: faux.getModel(), thinkingLevel: "medium",
			resourceLoader, sessionManager, settingsManager: SettingsManager.inMemory({ compaction: { enabled: false } }),
			tools: ["forge_subagent"],
		})).session;
		const started = Date.now();
		await session.prompt("Delegate and report.");
		await session.waitForIdle();
		const elapsed = Date.now() - started;

		assert.equal(calls, 3, "parent turn, stalled child, parent final turn");
		assert.ok(elapsed >= 900, `the child must run until the timeout (elapsed ${elapsed} ms)`);
		assert.ok(elapsed < 20_000, `the 1 s per-run timeout must win over the 60 s profile timeout (elapsed ${elapsed} ms)`);

		const toolResult = (sessionManager.getEntries().find((entry: any) => entry.type === "message" && entry.message?.role === "toolResult") as any)?.message;
		assert.ok(toolResult, "the forge_subagent result is persisted");
		assert.equal(toolResult.details.status, "timed-out");
		assert.equal(toolResult.details.response?.enforcedTimeoutMs, 1_000);
		assert.deepEqual(toolResult.details.requested, { timeoutMs: 1_000 });
		assert.match(toolResult.content[0].text, /^Subagent timed out after 1000 ms/, toolResult.content[0].text);
		assert.match(session.getLastAssistantText() ?? "", /Parent saw the timeout/);
	} finally {
		session?.dispose();
		await runtime.dispose();
		modelRuntime.unregisterProvider(PROVIDER);
		rmSync(cwd, { recursive: true, force: true });
	}
});
