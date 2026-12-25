import assert from "node:assert/strict";
import test from "node:test";
import { Value } from "typebox/value";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AgentResponse } from "../src/contract/index.ts";
import { backgroundTasksFor, type BackgroundTaskStatus } from "../src/runtime/background-tasks.ts";
import type { ForgeSubagentPreparedRun, ForgeSubagentRunHandle, ForgeSubagentRuntime } from "../src/runtime/subagent-runtime.ts";
import { TaskToolOutput } from "../src/tool/forge-subagent-collect.ts";
import { registerForgeSubagentTaskTool } from "../src/tool/forge-subagent-task.ts";
import { mapForgeSubagentUsage } from "../src/tool/forge-subagent-usage.ts";
import { getSubagentUsageReceipts, registerForgeSubagentUsageBridge } from "../src/usage/receipts.ts";
import { recordedUsageTaskIds, renderSubagentUsageReport, subagentUsageTasks } from "../src/usage/report.ts";

const usage = { tokens: { input: 10, output: 20, cacheRead: 3, cacheWrite: 1, total: 34 }, requests: { total: 1, cacheKnown: 1, usageKnown: 1 }, cost: { amount: 0.5, currency: "USD", breakdown: { input: 0.25, output: 0.125, cacheRead: 0.0625, cacheWrite: 0.0625 } } };
const native = mapForgeSubagentUsage(usage).native!;
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function ctxFor(leafId = "leaf-1", sessionId = "session-1"): ExtensionContext {
	return { cwd: "/parent", sessionManager: { getSessionId: () => sessionId, getLeafId: () => leafId, getBranch: () => [{ id: leafId }] } } as unknown as ExtensionContext;
}
function response(runId: string, extra: Record<string, unknown> = {}): AgentResponse {
	return { schemaVersion: 1, requestId: `req-${runId}`, runId: `resp-${runId}`, backendId: "pi-inprocess", model: { provider: "p", id: "m" }, status: "completed", durationMs: 1, effectiveToolIds: [], artifacts: [], output: { text: `OUT-${runId}`, partial: false }, usage: structuredClone(usage), ...extra } as unknown as AgentResponse;
}

/** Real manager; only the batch inbox is a fixture, so this file does not depend on the manager's own batch bookkeeping. */
function harness() {
	const gates = new Map<string, (value: AgentResponse) => void>();
	const runtime = {
		backendIds: () => ["pi-inprocess"], descriptors: () => [], prepare: async () => ({ ok: false, diagnostics: [] }), discard: async () => undefined,
		execute: async () => { throw new Error("unused"); }, dispose: async () => undefined,
		listContinuations: () => [{ id: "c1", profileId: "project:worker", backendId: "pi-inprocess", cwd: "/target", model: { provider: "p", id: "m" }, thinkingLevel: "high" }],
		releaseContinuation: async () => undefined,
		start: async (p: ForgeSubagentPreparedRun): Promise<ForgeSubagentRunHandle> => ({ id: p.plan.runId, result: new Promise((resolve) => gates.set(p.plan.runId, resolve)), cancel: async () => undefined }),
	} as unknown as ForgeSubagentRuntime;
	const manager = backgroundTasksFor(runtime);
	const batches = new Map<string, string>();
	const inboxCalls: unknown[] = [];
	(manager as any).inbox = (ctx: ExtensionContext, batchId?: string): BackgroundTaskStatus[] => {
		inboxCalls.push(batchId);
		return manager.status(ctx).filter((task) => !task.collected && (!batchId || batches.get(task.id) === batchId))
			.map((task) => ({ ...task, ...(batches.has(task.id) ? { batchId: batches.get(task.id) } : {}) }));
	};
	let tool: any;
	registerForgeSubagentTaskTool({ registerTool: (value: unknown) => { tool = value; } } as any, runtime, () => ({}) as any);
	const launch = async (id: string, options: { batchId?: string; ctx?: ExtensionContext; recorded?: boolean } = {}) => {
		if (options.batchId) batches.set(id, options.batchId);
		await manager.launch({
			plan: { runId: id, profile: { profileId: "project:worker" }, backendId: "pi-inprocess", model: { provider: "p", id: "m" }, thinkingLevel: "high" },
			request: { input: { text: `Title ${id}` } }, cwd: "/target", diagnostics: [],
		} as unknown as ForgeSubagentPreparedRun, options.ctx ?? ctxFor(), { recordUsage: () => options.recorded ?? false });
	};
	const finish = async (id: string, extra?: Record<string, unknown>) => { gates.get(id)!(response(id, extra)); await tick(); };
	const call = async (params: unknown, ctx = ctxFor()) => {
		const result = await tool.execute("call", params, undefined, undefined, ctx);
		assert.ok(Value.Check(TaskToolOutput, result.structuredContent), JSON.stringify([...Value.Errors(TaskToolOutput, result.structuredContent)]));
		assert.deepEqual(JSON.parse(JSON.stringify(result.structuredContent)), result.structuredContent, "structured output is plain JSON");
		return result;
	};
	return { manager, launch, finish, call, inboxCalls, tool: () => tool };
}
const entry = (result: any) => ({ type: "message", message: { role: "toolResult", toolName: "forge_subagent_task", details: result.details } });
const collected = (h: ReturnType<typeof harness>) => h.manager.status(ctxFor()).filter((task) => task.collected).map((task) => task.id);

test("inbox lists active and ready tasks, narrows by batch, and claims nothing", async () => {
	const h = harness();
	await h.launch("t1", { batchId: "b-1" }); await h.launch("t2", { batchId: "b-1" }); await h.launch("t3");
	await h.finish("t1");
	const all = await h.call({ action: "inbox" });
	assert.deepEqual(all.structuredContent.tasks.map((t: any) => [t.id, t.status, t.collected, t.batchId]), [["t1", "completed", false, "b-1"], ["t2", "running", false, "b-1"], ["t3", "running", false, undefined]]);
	assert.match(all.content[0].text, /^1 ready, 2 active\./);
	const batch = await h.call({ action: "inbox", batchId: "b-1" });
	assert.deepEqual(batch.structuredContent.tasks.map((t: any) => t.id), ["t1", "t2"]);
	assert.equal(batch.structuredContent.batchId, "b-1");
	assert.deepEqual(h.inboxCalls, [undefined, "b-1"]);
	assert.doesNotMatch(JSON.stringify([all, batch]), /OUT-|"usage"/);
	assert.deepEqual(collected(h), []);
	assert.match((await h.call({ action: "inbox", batchId: "b-none" })).content[0].text, /Nothing running or waiting for collection in batch b-none/);
});

test("result ids isolates unknown, other-branch and running tasks, and claims only what it returns", async () => {
	const h = harness();
	await h.launch("good"); await h.launch("bad"); await h.launch("busy"); await h.launch("elsewhere", { ctx: ctxFor("leaf-2") });
	await h.finish("good"); await h.finish("elsewhere");
	await h.finish("bad", { status: "failed", error: { code: "backend.crash", message: "boom" }, output: { text: "HALF", partial: true } });
	const result = await h.call({ action: "result", ids: ["missing", "good", "busy", "elsewhere", "bad"] });
	assert.deepEqual(result.structuredContent.tasks.map((t: any) => [t.id, t.status, t.collected, t.usageCredited]), [
		["missing", "unavailable", false, false], ["good", "completed", true, true], ["busy", "running", false, false], ["elsewhere", "unavailable", false, false], ["bad", "failed", true, true],
	]);
	const [missing, good, busy, elsewhere, bad] = result.structuredContent.tasks;
	assert.match(missing.error, /Unknown background task/); assert.match(elsewhere.error, /launch branch/);
	assert.equal(good.output, "OUT-good"); assert.equal(good.partial, false); assert.equal(busy.output, undefined);
	assert.deepEqual([bad.output, bad.partial, bad.error, bad.errorCode], ["HALF", true, "boom", "backend.crash"]);
	assert.doesNotMatch(JSON.stringify(result), /OUT-elsewhere/);
	assert.match(result.content[0].text, /^Collected 2 of 5 tasks\./);
	assert.deepEqual(collected(h).sort(), ["bad", "good"]);
	assert.deepEqual(getSubagentUsageReceipts([entry(result)]).map((r) => r.taskId), ["good", "bad"]);
	// Neither skipped task lost its claim.
	assert.equal((await h.call({ action: "result", id: "elsewhere" }, ctxFor("leaf-2"))).details.usageCredited, true);
	await h.finish("busy");
	assert.equal((await h.call({ action: "result", ids: ["busy"] })).details.usageCredited, true);
});

test("result batchId collects ready uncollected tasks and reports the rest as pending", async () => {
	const h = harness();
	for (const id of ["t1", "t2", "t3"]) await h.launch(id, { batchId: "b-1" });
	await h.launch("other", { batchId: "b-2" });
	await h.finish("t1"); await h.finish("t2"); await h.finish("other");
	await h.call({ action: "result", id: "t1" });
	const first = await h.call({ action: "result", batchId: "b-1" });
	assert.deepEqual(first.structuredContent.tasks.map((t: any) => t.id), ["t2"]);
	assert.deepEqual(first.structuredContent.pending, ["t3"]);
	const none = await h.call({ action: "result", batchId: "b-1" });
	assert.deepEqual(none.structuredContent.tasks, []); assert.equal(none.usage, undefined); assert.equal(none.details.usageCredited, false);
	assert.match(none.content[0].text, /No ready uncollected tasks in batch b-1\.\n\nStill active, not collected: t3/);
	assert.deepEqual(collected(h).sort(), ["t1", "t2"]);
});

test("ambiguous or invalid selections fail before anything is claimed", async () => {
	const h = harness();
	await h.launch("t1"); await h.finish("t1");
	for (const params of [
		{ action: "result" }, { action: "result", id: "t1", ids: ["t1"] }, { action: "result", id: "t1", batchId: "b-1" }, { action: "result", ids: ["t1", "t1"] }, { action: "result", ids: [] },
		{ action: "result", ids: Array.from({ length: 33 }, (_, i) => `t${i}`) }, { action: "cancel", ids: ["t1"] }, { action: "cancel", batchId: "b-1" }, { action: "status", batchId: "b-1" }, { action: "inbox", id: "t1" },
	]) {
		const result = await h.call(params);
		assert.equal(result.details.status, "failed", JSON.stringify(params)); assert.equal(result.structuredContent.status, "failed"); assert.ok(result.structuredContent.error);
	}
	assert.deepEqual(collected(h), []);
	const { parameters } = h.tool();
	assert.equal(Value.Check(parameters, { action: "result", ids: Array.from({ length: 32 }, (_, i) => `t${i}`) }), true);
	assert.equal(Value.Check(parameters, { action: "result", ids: Array.from({ length: 33 }, (_, i) => `t${i}`) }), false);
});

test("native usage is summed once for legacy hosts and never repeated for host-recorded runs", async () => {
	const h = harness();
	await h.launch("old1"); await h.launch("old2"); await h.launch("entry", { recorded: true });
	for (const id of ["old1", "old2", "entry"]) await h.finish(id);
	const first = await h.call({ action: "result", ids: ["old1", "old2", "entry"] });
	assert.deepEqual(first.usage, { input: 20, output: 40, cacheRead: 6, cacheWrite: 2, totalTokens: 68, cost: { input: 0.5, output: 0.25, cacheRead: 0.125, cacheWrite: 0.125, total: 1 } });
	assert.deepEqual(first.details.results.map((item: any) => item.nativeUsage), [undefined, undefined, "session-entry"]);
	assert.deepEqual(first.details.forgeNestedUsage, { schemaVersion: 1, requests: 3, input: 30, output: 60, cacheRead: 9, cacheWrite: 3 });
	assert.equal(getSubagentUsageReceipts([entry(first)]).length, 3);
	for (const again of [await h.call({ action: "result", ids: ["old1", "old2", "entry"] }), await h.call({ action: "result", id: "old1" })]) {
		assert.equal(again.usage, undefined); assert.equal(again.details.usageCredited, false); assert.equal(again.details.forgeNestedUsage, undefined);
		assert.match(again.content[0].text, /OUT-old1/, "output stays readable");
		assert.equal(getSubagentUsageReceipts([entry(first), entry(again)]).length, 3);
	}
	await h.launch("only", { recorded: true }); await h.finish("only");
	assert.equal((await h.call({ action: "result", ids: ["only"] })).usage, undefined);
	assert.equal(native.totalTokens, 34);
});

test("a run without readable usage is reported as unknown, not hidden in a total", async () => {
	const h = harness();
	await h.launch("known"); await h.launch("legacy"); await h.launch("invalid");
	await h.finish("known"); await h.finish("legacy", { usage: undefined }); await h.finish("invalid", { usage: { tokens: { input: -1, output: 0, total: 0 } } });
	const result = await h.call({ action: "result", ids: ["known", "legacy", "invalid"] });
	assert.deepEqual(result.details.forgeSubagentUsageUnknown, ["legacy", "invalid"]);
	assert.equal(result.details.forgeNestedUsage, undefined);
	assert.deepEqual(result.usage, native, "known native usage is still credited");
	const entries = [entry(result)];
	assert.deepEqual(recordedUsageTaskIds(entries), ["known", "legacy", "invalid"]);
	const report = renderSubagentUsageReport(entries);
	assert.match(report, /p\/m: requests:1 input:10/); assert.match(report, /Historical\/unreadable records: 2/);
	assert.match(subagentUsageTasks(entries).find((task) => task.id === "known")!.label, /Title known · project:worker · p\/m · thinking:high/);

	// The same facts survive a script wrapper through the bridge.
	const handlers = new Map<string, any>();
	const dispose = registerForgeSubagentUsageBridge({ on: (name: string, handler: any) => { handlers.set(name, handler); } } as any);
	const apply = (event: any) => ({ ...event, ...handlers.get("tool_result")(event, { sessionManager: { getSessionId: () => "s" } }) });
	const child = apply({ toolName: "forge_subagent_task", toolCallId: "root/1", parentToolCallId: "root", details: result.details });
	assert.equal(child.details.forgeNestedUsage, undefined);
	const root = apply({ toolName: "codemode", toolCallId: "root", details: {} });
	assert.deepEqual(root.details.forgeSubagentUsageUnknown, ["legacy", "invalid"]); assert.equal(root.details.forgeNestedUsage, undefined);
	assert.deepEqual(recordedUsageTaskIds([{ type: "message", message: { ...root, role: "toolResult" } }]), ["known", "legacy", "invalid"]);
	const next = apply({ toolName: "codemode", toolCallId: "root2", details: { keep: true } });
	assert.deepEqual(next.details, { keep: true }, "unknown ids do not leak into another call");
	dispose();
});

test("existing actions and single results also return structured output with their old details", async () => {
	const h = harness();
	await h.launch("t1"); await h.launch("t2");
	assert.deepEqual((await h.call({ action: "status", id: "t1" })).structuredContent, { action: "status", tasks: [{ id: "t1", status: "running", collected: false, profileId: "project:worker", title: "Title t1", model: { provider: "p", id: "m" } }] });
	assert.equal((await h.call({ action: "cancel", id: "t2" })).structuredContent.tasks[0].id, "t2");
	assert.equal((await h.call({ action: "contexts", id: "ignored" })).structuredContent.contexts[0].id, "c1");
	assert.deepEqual((await h.call({ action: "release", id: "c1" })).structuredContent, { action: "release", tasks: [], released: { continuationId: "c1" } });
	await h.finish("t1", { status: "timed-out", reason: "deadline", enforcedTimeoutMs: 5, output: { text: "HALF", partial: true } });
	const single = await h.call({ action: "result", id: "t1" });
	assert.equal(single.details.task.id, "t1"); assert.equal(single.details.response.output.text, "HALF"); assert.equal(single.details.results, undefined); assert.deepEqual(single.usage, native);
	const row = single.structuredContent.tasks[0];
	assert.deepEqual([row.output, row.partial, row.reason, row.usageCredited], ["HALF", true, "deadline", true]);
	assert.match((await h.call({ action: "result", id: "nope" })).structuredContent.error, /Unknown background task/);
});

test("multi-task results render one card per task and sanitize untrusted text", async () => {
	const h = harness();
	await h.launch("t1"); await h.finish("t1", { output: { text: "\x1b]0;evil\x07CLEAN", partial: false } });
	const result = await h.call({ action: "result", ids: ["t1", "gone"] });
	const theme = { fg: (_: string, text: string) => text, bold: (text: string) => text } as any;
	const text = h.tool().renderResult(result, { expanded: false, isPartial: false }, theme).render(100).join("\n");
	assert.match(text, /CLEAN/); assert.match(text, /✗ gone: Unknown background task/); assert.doesNotMatch(text, /evil|\x1b/);
	assert.match(h.tool().renderCall({ action: "result", ids: ["a", "b"] }, theme).render(100).join(""), /result 2 tasks/);
});
