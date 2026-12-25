import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Type } from "typebox";
import { createFauxCore, fauxAssistantMessage, fauxToolCall, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { createAgentSession, createCodemodeExtension, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { backgroundTasksFor } from "../src/runtime/background-tasks.ts";
import { registerForgeSubagentTaskTool } from "../src/tool/forge-subagent-task.ts";
import { mapForgeSubagentUsage } from "../src/tool/forge-subagent-usage.ts";
import { appendSubagentUsageEntry } from "../src/tool/native-usage.ts";
import { getSubagentUsageReceipts, registerForgeSubagentUsageBridge } from "../src/usage/receipts.ts";
import { HOST_USAGE_ENTRIES, subagentUsageEntries } from "./helpers/host-usage.ts";

const usage = { tokens: { input: 11, output: 7, cacheRead: 5, cacheWrite: 2, total: 25 }, requests: { total: 1, cacheKnown: 1, usageKnown: 1 }, cost: { amount: 0.5, currency: "USD", breakdown: { input: 0.25, output: 0.125, cacheRead: 0.0625, cacheWrite: 0.0625 } } };

/** Scripted parent on the real SDK: launch three finished tasks, then run one codemode script. */
async function run(code: string, usageEntries: boolean) {
	const cwd = mkdtempSync(join(tmpdir(), "forge-inbox-sdk-"));
	const provider = "forge-inbox-faux"; const api = "forge-inbox-faux-api";
	const faux = createFauxCore({ api, provider, models: [{ id: "m" }] });
	faux.setResponses([fauxAssistantMessage(fauxToolCall("launch_fixture", {}, { id: "launch" })), fauxAssistantMessage(fauxToolCall("codemode", { code }, { id: "root" })), fauxAssistantMessage("done")]);
	const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, allowModelNetwork: false });
	modelRuntime.registerProvider(provider, { api, baseUrl: "https://faux.invalid", apiKey: "synthetic", models: [{ id: "m", name: "m", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 32000, maxTokens: 4000 }], streamSimple: faux.streamSimple as any });
	const runtime: any = {
		start: async (prepared: any) => ({ id: prepared.plan.runId, cancel: async () => {}, result: Promise.resolve({ runId: `resp-${prepared.plan.runId}`, model: { provider: "child", id: "model" }, status: "completed", durationMs: 1, usage: structuredClone(usage), output: { text: `OUT-${prepared.plan.runId}`, partial: false } }) }),
	};
	const manager = backgroundTasksFor(runtime);
	const sessionManager = SessionManager.create(cwd, join(cwd, "sessions"));
	const loader = new DefaultResourceLoader({ cwd, agentDir: join(cwd, "agent"), noSkills: true, noPromptTemplates: true, noThemes: true, systemPrompt: "Synthetic", extensionFactories: [createCodemodeExtension({ models: false }), (pi) => {
		registerForgeSubagentTaskTool(pi, runtime, () => ({}) as any);
		registerForgeSubagentUsageBridge(pi);
		pi.registerTool({ name: "launch_fixture", label: "Launch", description: "Launch fixture tasks", parameters: Type.Object({}), execute: async (_id, _params, _signal, _update, ctx) => {
			const batchId = manager.beginBatch();
			for (const id of ["t1", "t2", "t3"]) await manager.launch({ plan: { runId: id, profile: { profileId: "project:worker" } }, cwd, diagnostics: [] } as any, ctx, {
				batchId, recordUsage: (response, profileId) => usageEntries && appendSubagentUsageEntry(pi, response.model, mapForgeSubagentUsage(response.usage).native, profileId, ctx.sessionManager),
			});
			manager.endBatch(batchId);
			await new Promise((resolve) => setTimeout(resolve, 0));
			return { content: [{ type: "text", text: "launched" }], details: {} };
		} });
	}] });
	await loader.reload();
	let session: any;
	try {
		session = (await createAgentSession({ cwd, agentDir: join(cwd, "agent"), modelRuntime, model: faux.getModel(), thinkingLevel: "off", resourceLoader: loader, sessionManager, settingsManager: SettingsManager.inMemory({ compaction: { enabled: false } }), tools: ["codemode", "forge_subagent_task", "launch_fixture"] })).session;
		await session.prompt("go"); await session.waitForIdle();
		const entries = SessionManager.open(sessionManager.getSessionFile()!).getBranch();
		const root = entries.map((entry: any) => entry.message).find((message: any) => message?.role === "toolResult" && message.toolName === "codemode");
		return { root, entries, stats: session.getSessionStats() };
	} finally { session?.dispose(); manager.clear(); modelRuntime.unregisterProvider(provider); rmSync(cwd, { recursive: true, force: true }); }
}

const script = `
const inbox = await tools.forge_subagent_task({ action: "inbox" });
const [bulk, single] = await Promise.all([tools.forge_subagent_task({ action: "result", batchId: inbox.tasks[0].batchId }), tools.forge_subagent_task({ action: "result", id: "t1" })]);
const again = await tools.forge_subagent_task({ action: "result", ids: ["t1", "t2", "nope"] });
text(JSON.stringify({ inbox: inbox.tasks.map((t) => t.id), bulk: bulk.tasks.map((t) => t.output), credited: [...bulk.tasks, ...single.tasks, ...again.tasks].filter((t) => t.usageCredited).length, again: again.tasks.map((t) => t.status) }));`;

for (const usageEntries of HOST_USAGE_ENTRIES ? [true, false] : [false]) test(`real SDK script reads structured results; repeated bulk/single collection counts usage once (${usageEntries ? "usage entries" : "legacy tool-result usage"})`, async () => {
	const { root, entries, stats } = await run(script, usageEntries);
	const content = JSON.stringify(root.content);
	assert.equal(root.isError, false, content);
	const out = JSON.parse(root.content.map((part: any) => part.text ?? "").join("\n").match(/\{"inbox".*\}/)![0]);
	assert.deepEqual(out, { inbox: ["t1", "t2", "t3"], bulk: ["OUT-t1", "OUT-t2", "OUT-t3"], credited: 3, again: ["completed", "completed", "unavailable"] });
	assert.deepEqual(getSubagentUsageReceipts(entries).map((r) => r.taskId), ["t1", "t2", "t3"]);
	assert.deepEqual(root.details.forgeNestedUsage, { schemaVersion: 1, requests: 3, input: 33, output: 21, cacheRead: 15, cacheWrite: 6 });
	assert.equal(subagentUsageEntries(entries).length, usageEntries ? 3 : 0);
	assert.equal(root.usage?.totalTokens, usageEntries ? undefined : 75);
	assert.equal(stats.cost, 1.5);
});
