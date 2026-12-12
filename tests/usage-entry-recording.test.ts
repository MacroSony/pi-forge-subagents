import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AgentResponse } from "../src/contract/index.ts";
import { backgroundTasksFor, ForgeBackgroundTasks, shutdownBackgroundTasks } from "../src/runtime/background-tasks.ts";
import type { ForgeSubagentPreparedRun, ForgeSubagentRunHandle, ForgeSubagentRuntime } from "../src/runtime/subagent-runtime.ts";
import { registerForgeSubagentTaskTool } from "../src/tool/forge-subagent-task.ts";
import { mapForgeSubagentUsage } from "../src/tool/forge-subagent-usage.ts";
import { appendSubagentUsageEntry, hostRecordsUsageEntries } from "../src/tool/native-usage.ts";

const usage = { tokens: { input: 10, output: 20, cacheRead: 3, cacheWrite: 1, total: 34 }, requests: { total: 1, cacheKnown: 1, usageKnown: 1 }, cost: { amount: 0.5, currency: "USD", breakdown: { input: 0.2, output: 0.2, cacheRead: 0.05, cacheWrite: 0.05 } } };
const native = mapForgeSubagentUsage(usage).native!;

function ctxFor(sessionId = "session-1"): ExtensionContext {
	return { cwd: "/parent", sessionManager: { getSessionId: () => sessionId, getLeafId: () => "leaf-1", getBranch: () => [{ id: "leaf-1" }] } } as unknown as ExtensionContext;
}
function prepared(id: string): ForgeSubagentPreparedRun {
	return { plan: { runId: id, profile: { profileId: "project:worker" }, backendId: "pi-inprocess", model: { provider: "p", id: "m" }, thinkingLevel: "high" }, cwd: "/target", diagnostics: [] } as unknown as ForgeSubagentPreparedRun;
}
function response(runId: string, status: AgentResponse["status"] = "completed"): AgentResponse {
	return { schemaVersion: 1, requestId: `req-${runId}`, runId, backendId: "pi-inprocess", model: { provider: "child-provider", id: "child-model" }, status, durationMs: 1, effectiveToolIds: [], artifacts: [], output: { text: `OUT-${runId}` }, usage: structuredClone(usage), ...(status === "cancelled" ? { reason: "cancelled" } : {}) } as unknown as AgentResponse;
}
function gatedRuntime() {
	const gates = new Map<string, (r: AgentResponse) => void>();
	const runtime = {
		backendIds: () => ["pi-inprocess"], descriptors: () => [], prepare: async () => ({ ok: false, diagnostics: [] }), discard: async () => undefined,
		execute: async () => { throw new Error("unused"); }, dispose: async () => undefined,
		start: async (p: ForgeSubagentPreparedRun): Promise<ForgeSubagentRunHandle> => ({ id: p.plan.runId, result: new Promise<AgentResponse>((resolve) => gates.set(p.plan.runId, resolve)), cancel: async () => undefined }),
	} as unknown as ForgeSubagentRuntime;
	return { runtime, gates };
}
const tick = () => new Promise((r) => setTimeout(r, 0));

test("appendSubagentUsageEntry records the child model and a copy of native usage; older hosts and failures fall back", () => {
	assert.equal(hostRecordsUsageEntries({}), false);
	assert.equal(appendSubagentUsageEntry({}, { provider: "a", id: "b" }, native, "project:worker"), false, "Pi < 1.8 has no appendUsage");
	const records: any[] = [];
	const pi = { appendUsage(record: any) { records.push(record); } };
	assert.equal(hostRecordsUsageEntries(pi), true);
	assert.equal(appendSubagentUsageEntry(pi, { provider: "a", id: "b" }, undefined, "project:worker"), false, "no complete native usage: nothing to record");
	assert.equal(appendSubagentUsageEntry(pi, { provider: "", id: "b" }, native, "project:worker"), false, "no child model: keep the tool-result path");
	assert.equal(appendSubagentUsageEntry({ appendUsage() { throw new Error("session closed"); } }, { provider: "a", id: "b" }, native, undefined), false);
	assert.equal(records.length, 0);
	assert.equal(appendSubagentUsageEntry(pi, { provider: "openai-codex", id: "gpt-6.3-astra" }, native, "global:inspector"), true);
	assert.deepEqual(records, [{ kind: "subagent", provider: "openai-codex", model: "gpt-6.3-astra", usage: native, note: "forge_subagent global:inspector" }]);
	assert.notStrictEqual(records[0].usage, native, "the host gets its own copy");
});

test("background usage is recorded once when the task ends, before and without result collection", async () => {
	const { runtime, gates } = gatedRuntime();
	const manager = new ForgeBackgroundTasks(runtime);
	const ctx = ctxFor();
	const calls: Array<[string, string]> = [];
	const recordUsage = (r: AgentResponse, profileId: string) => { calls.push([r.runId, profileId]); return true; };
	await manager.launch(prepared("run-a"), ctx, { recordUsage });
	await manager.launch(prepared("run-never-collected"), ctx, { recordUsage });
	await tick();
	assert.deepEqual(calls, [], "nothing is recorded while running");
	gates.get("run-a")!(response("run-a"));
	gates.get("run-never-collected")!(response("run-never-collected", "cancelled"));
	await tick();
	assert.deepEqual(calls, [["run-a", "project:worker"], ["run-never-collected", "project:worker"]], "recorded at task end, collected or not, cancelled included");
	const first = manager.result(ctx, "run-a");
	assert.equal(first.creditUsage, true); assert.equal(first.nativeUsageRecorded, true);
	const second = manager.result(ctx, "run-a");
	assert.equal(second.creditUsage, false); assert.equal(calls.length, 2, "collection never records again");
});

test("background completion after a parent-session change records nothing; a failing recorder keeps the collection path", async () => {
	const { runtime, gates } = gatedRuntime();
	const manager = new ForgeBackgroundTasks(runtime);
	const ctx = ctxFor();
	let calls = 0;
	await manager.launch(prepared("run-stale"), ctx, { recordUsage: () => { calls++; return true; } });
	manager.clear();
	gates.get("run-stale")!(response("run-stale"));
	await tick();
	assert.equal(calls, 0, "a result for a session that is gone is not written into the new one");

	await manager.launch(prepared("run-throws"), ctx, { recordUsage: () => { throw new Error("host closed"); } });
	gates.get("run-throws")!(response("run-throws"));
	await tick();
	assert.equal(manager.result(ctx, "run-throws").nativeUsageRecorded, false);
});

test("forge_subagent_task result attaches native usage only when it was not already recorded at task end", async () => {
	for (const recorded of [true, false]) {
		const { runtime, gates } = gatedRuntime();
		let tool: any;
		registerForgeSubagentTaskTool({ registerTool: (t: any) => { tool = t; } } as any, runtime, () => ({}) as any);
		const ctx = ctxFor();
		await backgroundTasksFor(runtime).launch(prepared("run-x"), ctx, { recordUsage: () => recorded });
		gates.get("run-x")!(response("run-x"));
		await tick();
		const result = await tool.execute("call", { action: "result", id: "run-x" }, undefined, undefined, ctx);
		assert.equal(result.details.usageCredited, true);
		assert.deepEqual(result.details.forgeNestedUsage, mapForgeSubagentUsage(usage).nested, "Forge receipts are unchanged");
		if (recorded) {
			assert.equal(result.usage, undefined, "already recorded as a usage entry: no double count");
			assert.equal(result.details.nativeUsage, "session-entry");
		} else {
			assert.deepEqual(result.usage, native, "older hosts keep the tool-result usage");
			assert.equal(result.details.nativeUsage, undefined);
		}
	}
});

test("an error thrown after the host wrote the entry does not cause a second, tool-result count", () => {
	// Pi appends the entry, then a session listener throws from the synchronous notification.
	const entries = new Map<string, any>([["leaf-0", { type: "message", id: "leaf-0", parentId: null }]]);
	let leaf = "leaf-0";
	let n = 0;
	const append = (entry: any) => { const id = `e${++n}`; entries.set(id, { ...entry, id, parentId: leaf }); leaf = id; };
	const session = { getLeafId: () => leaf, getEntry: (id: string) => entries.get(id) };
	const writesThenThrows = { appendUsage(record: any) { append({ type: "usage", ...record }); throw new Error("listener failed"); } };
	assert.equal(appendSubagentUsageEntry(writesThenThrows, { provider: "a", id: "b" }, native, "project:worker", session), true, "already in the session");
	const listenerAppendsThenThrows = { appendUsage(record: any) { append({ type: "usage", ...record }); append({ type: "custom", customType: "listener" }); throw new Error("listener failed"); } };
	assert.equal(appendSubagentUsageEntry(listenerAppendsThenThrows, { provider: "a", id: "b" }, native, "project:worker", session), true, "found behind the listener's own entry");
	const throwsFirst = { appendUsage() { throw new Error("not written"); } };
	assert.equal(appendSubagentUsageEntry(throwsFirst, { provider: "a", id: "b" }, native, "project:worker", session), false, "nothing appended");
	const writesOtherThenThrows = { appendUsage() { append({ type: "usage", kind: "cache_warm", provider: "a", model: "b", usage: native }); throw new Error("x"); } };
	assert.equal(appendSubagentUsageEntry(writesOtherThenThrows, { provider: "a", id: "b" }, native, "project:worker", session), false, "a different entry is not ours");
	assert.equal(appendSubagentUsageEntry(writesThenThrows, { provider: "a", id: "b" }, native, "project:worker"), false, "no session view: an error counts as not written");

	const empty = new Map<string, any>(); let emptyLeaf: string | null = null;
	const emptySession = { getLeafId: () => emptyLeaf, getEntry: (id: string) => empty.get(id) };
	const firstEntry = { appendUsage(record: any) { empty.set("u1", { type: "usage", id: "u1", parentId: null, ...record }); emptyLeaf = "u1"; throw new Error("x"); } };
	assert.equal(appendSubagentUsageEntry(firstEntry, { provider: "a", id: "b" }, native, "project:worker", emptySession), true, "works as the first entry of a session");
});

test("shutdown drains running children into the closing session, then ignores later completions", async () => {
	const { runtime, gates } = gatedRuntime();
	const manager = new ForgeBackgroundTasks(runtime);
	const ctx = ctxFor();
	const recorded: string[] = [];
	const recordUsage = (r: AgentResponse) => { recorded.push(r.runId); return true; };
	await manager.launch(prepared("run-drained"), ctx, { recordUsage });
	await manager.launch(prepared("run-late"), ctx, { recordUsage });
	manager.beginShutdown();
	await assert.rejects(manager.launch(prepared("run-new"), ctx, { recordUsage }), /shutting down/);
	gates.get("run-drained")!(response("run-drained", "cancelled"));
	await tick(); await tick();
	assert.deepEqual(recorded, ["run-drained"], "a run cancelled by the drain still records usage in the closing session");
	manager.clear();
	gates.get("run-late")!(response("run-late"));
	await tick();
	assert.deepEqual(recorded, ["run-drained"], "after clear, nothing is written");
	await manager.launch(prepared("run-next-session"), ctx, { recordUsage });
	assert.equal(manager.status(ctx, "run-next-session")[0]!.status, "running", "clear() reopens the manager for the next session");
});

test("shutdownBackgroundTasks: drain cancellations record in the closing session, then the table is cleared even if draining fails", async () => {
	const { runtime, gates } = gatedRuntime();
	const manager = new ForgeBackgroundTasks(runtime);
	const ctx = ctxFor();
	const recorded: string[] = [];
	const order: string[] = [];
	const recordUsage = (r: AgentResponse) => { recorded.push(r.runId); return true; };
	await manager.launch(prepared("run-a"), ctx, { recordUsage });
	await manager.launch(prepared("run-b"), ctx, { recordUsage });
	await shutdownBackgroundTasks(manager, {
		beforeDrain: () => { order.push("teardown"); },
		drain: async () => {
			order.push("drain");
			await assert.rejects(manager.launch(prepared("run-x"), ctx), /shutting down/, "closed before teardown and drain");
			gates.get("run-a")!(response("run-a", "cancelled")); // the drain cancels it
		},
	});
	assert.deepEqual(order, ["teardown", "drain"]);
	assert.deepEqual(recorded, ["run-a"], "the cancelled run's usage landed before the table was cleared");
	gates.get("run-b")!(response("run-b"));
	await tick();
	assert.deepEqual(recorded, ["run-a"], "a run ending after shutdown is not recorded");

	await manager.launch(prepared("run-c"), ctx, { recordUsage });
	await assert.rejects(shutdownBackgroundTasks(manager, { drain: async () => { throw new Error("drain failed"); } }), /drain failed/);
	gates.get("run-c")!(response("run-c"));
	await tick();
	assert.deepEqual(recorded, ["run-a"], "cleared even when draining throws");
});
