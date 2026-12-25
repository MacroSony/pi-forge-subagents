import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Check } from "typebox/value";
import type { AgentResponse } from "../src/contract/index.ts";
import { backgroundTasksFor } from "../src/runtime/background-tasks.ts";
import type { ForgeSubagentPreparedRun, ForgeSubagentRuntime } from "../src/runtime/subagent-runtime.ts";
import { registerForgeSubagentTool } from "../src/tool/forge-subagent.ts";

const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text } as any;

function response(id: string, patch: Record<string, unknown> = {}): AgentResponse {
	return { schemaVersion: 1, runId: id, requestId: "request", backendId: "pi-inprocess", model: { provider: "mock", id: "mock" },
		status: "completed", durationMs: 1, effectiveToolIds: ["read"], artifacts: [], output: { text: "REPORT", partial: false }, ...patch } as unknown as AgentResponse;
}

function fixture(t: any, config: Record<string, unknown> = {}) {
	const root = mkdtempSync(join(tmpdir(), "forge-batch-"));
	const global = join(root, "global");
	const cwd = join(root, "project");
	mkdirSync(global); mkdirSync(join(cwd, ".pi", "forge"), { recursive: true });
	const prior = process.env.PI_FORGE_GLOBAL_DIR;
	process.env.PI_FORGE_GLOBAL_DIR = global;
	writeFileSync(join(cwd, ".pi", "forge", "subagents.json"), JSON.stringify({
		allowAgentInvocationWithoutApproval: true,
		profiles: { "project:worker": { enabled: true, allowAgentModelOverrides: true }, "project:pinned": { enabled: true } },
		...config,
	}));
	const events: string[] = [];
	const prepares: Array<{ profileId: string; task: string; options: any }> = [];
	const launches: any[] = [];
	const dialogs: string[] = [];
	let next = 0;
	const state = { select: async (summary: string): Promise<string> => { dialogs.push(summary); return "Approve and run"; }, execute: response("fg"), startError: "" };
	const runtime = {
		backendIds: () => ["pi-inprocess"], descriptors: () => [],
		prepare: async (profileId: string, task: string, _ctx: unknown, options: any) => {
			prepares.push({ profileId, task, options });
			if (task.includes("BAD-PREPARE")) return { ok: false, diagnostics: [{ level: "error", code: "x", message: "prepare refused" }] };
			if (task.includes("THROW")) throw new Error("adapter exploded");
			return { ok: true, prepared: {
				request: { input: { text: task } }, preflight: {}, diagnostics: [], cwd: options.cwd ?? cwd,
				keepContext: options.keepContext, ...(options.continueId ? { continueId: options.continueId } : {}),
				plan: {
					runId: `t-${++next}`, profile: { profileId }, backendId: "pi-inprocess", model: options.model ?? { provider: "mock", id: "default" },
					thinkingLevel: options.thinkingLevel ?? "off", effectiveToolIds: ["read"], systemPrompt: "SYSTEM SECRET", messages: [],
					access: { level: "read-only", executionBoundary: "shared-user", mounts: [], process: false },
				},
			} as unknown as ForgeSubagentPreparedRun };
		},
		discard: async () => { events.push("discard"); },
		execute: async () => state.execute,
		start: async (run: ForgeSubagentPreparedRun) => {
			if (state.startError) throw new Error(state.startError);
			events.push(`start ${run.plan.runId}`);
			return { id: run.plan.runId, result: Promise.resolve(response(run.plan.runId)), cancel: async () => {} };
		},
		dispose: async () => {},
	} as unknown as ForgeSubagentRuntime;
	// Observe lifecycle boundaries without replacing the real batch bookkeeping.
	const manager = backgroundTasksFor(runtime);
	const launch = manager.launch.bind(manager);
	manager.launch = async (prepared, ctx, options) => { launches.push(options); return launch(prepared, ctx, options); };
	const begin = manager.beginBatch.bind(manager), end = manager.endBatch.bind(manager);
	manager.beginBatch = () => { events.push("begin"); return begin(); };
	manager.endBatch = (id) => { events.push(`end ${id}`); end(id); };
	let tool: any;
	const pi = { registerTool: (value: any) => { tool = value; } } as any;
	registerForgeSubagentTool(pi, runtime, { sessionProvider: () => ({}) as any });
	const ctx = {
		cwd, hasUI: true, isProjectTrusted: () => true,
		sessionManager: { getSessionId: () => "parent", getLeafId: () => "leaf", getBranch: () => [{ id: "leaf" }] },
		ui: { select: (summary: string) => state.select(summary), editor: async () => undefined, notify() {} },
		modelRegistry: { getAll: () => [], getAvailable: () => [] },
	} as any;
	t.after(() => {
		manager.clear();
		if (prior === undefined) delete process.env.PI_FORGE_GLOBAL_DIR; else process.env.PI_FORGE_GLOBAL_DIR = prior;
		rmSync(root, { recursive: true, force: true });
	});
	const call = async (params: any, signal?: AbortSignal, onUpdate?: (update: any) => void) => {
		assert.ok(Check(tool.parameters, params), "fixture params must satisfy the public schema");
		const result = await tool.execute("call", params, signal, onUpdate, ctx);
		assert.ok(Check(tool.outputSchema, result.structuredContent), JSON.stringify(result.structuredContent));
		assert.deepEqual(JSON.parse(JSON.stringify(result.structuredContent)), result.structuredContent, "structured output is plain JSON");
		return result;
	};
	return { call, cwd, ctx, state, events, prepares, launches, dialogs, manager, get tool() { return tool; } };
}

const render = (tool: any, result: any, expanded = false) => tool.renderResult(result, { expanded, isPartial: false }, theme).render(120).join("\n");

test("profiles may be entirely per row; never guess a missing profile or launch an unassigned row", async t => {
	const f = fixture(t);
	await assert.rejects(f.call({ task: "single" }), /requires profileId/);
	const result = await f.call({ tasks: [
		{ profileId: "worker", task: "first" }, { task: "no profile" }, { profileId: "project:worker", task: "third" },
	] });
	const rows = result.structuredContent.tasks;
	assert.deepEqual(rows.map((r: any) => r.status), ["running", "failed", "running"]);
	assert.deepEqual(f.prepares.map(r => r.task).sort(), ["first", "third"]);
	assert.equal(result.details.profileId, undefined);
	assert.equal(rows[1].profileId, undefined);
	assert.match(rows[1].error, /Missing profileId/);
	assert.equal(f.launches.length, 2);
});

test("batch shares top-level fields, applies item overrides and passes batch metadata to the manager", async (t) => {
	const f = fixture(t);
	const result = await f.call({
		profileId: "worker", model: "mock/shared", thinkingLevel: "low", timeoutMs: 60_000, keepContext: true,
		delivery: "batch", notifyOnComplete: false, title: "Review\u001b[31m sweep",
		tasks: [
			{ task: "PROMPT-ONE", title: "First" },
			{ task: "PROMPT-TWO", model: "mock/own", thinkingLevel: "high", timeoutMs: 120_000, keepContext: false, cwd: f.cwd },
			{ task: "PROMPT-THREE", profileId: "project:pinned" },
			{ task: "PROMPT-FOUR", continueId: "c-1" },
		],
	});
	const options = Object.fromEntries(f.prepares.map((entry) => [entry.task, entry.options]));
	assert.deepEqual(options["PROMPT-ONE"].model, { provider: "mock", id: "shared" });
	assert.equal(options["PROMPT-ONE"].thinkingLevel, "low");
	assert.equal(options["PROMPT-ONE"].timeoutMs, 60_000);
	assert.equal(options["PROMPT-ONE"].keepContext, true);
	assert.deepEqual(options["PROMPT-TWO"].model, { provider: "mock", id: "own" });
	assert.equal(options["PROMPT-TWO"].thinkingLevel, "high");
	assert.equal(options["PROMPT-TWO"].timeoutMs, 120_000);
	assert.equal(options["PROMPT-TWO"].keepContext, false);
	assert.equal(options["PROMPT-TWO"].cwd, f.cwd);
	// Shared run settings would make every continuation fail, so they are not forced onto one.
	assert.equal(options["PROMPT-FOUR"].continueId, "c-1");
	for (const key of ["model", "thinkingLevel", "timeoutMs", "cwd"]) assert.equal(key in options["PROMPT-FOUR"], false, key);

	// A shared override does not bypass the per-profile unattended model pin.
	const rows = result.structuredContent.tasks;
	assert.deepEqual(rows.map((row: any) => row.status), ["running", "running", "failed", "running"]);
	assert.match(rows[2].error, /pinned to the profile/);
	assert.equal(rows[2].profileId, "project:pinned");
	assert.equal(options["PROMPT-THREE"], undefined);
	assert.equal(rows[0].title, "First");
	assert.equal(rows[1].model, "mock/own");
	assert.match(result.structuredContent.batchId, /^b-/);
	assert.equal(result.details.title, "Review sweep");

	assert.equal(f.launches.length, 3);
	for (const launch of f.launches) {
		assert.equal(launch.batchId, result.structuredContent.batchId); assert.equal(launch.delivery, "batch");
		assert.equal(launch.notifyOnComplete, false); assert.equal(launch.unattended, true);
	}
	assert.equal(f.launches[0].title, "First");
	assert.equal("title" in f.launches[1], false, "the batch title is not copied onto items");
	assert.equal(f.events[0], "begin");
	assert.match(f.events.at(-1)!, /^end b-/);
	assert.equal(f.events.filter((event) => event.startsWith("end")).length, 1);
	assert.doesNotMatch(JSON.stringify(result), /PROMPT-|SYSTEM SECRET/);
	assert.match(result.content[0].text, /^Batch b-[a-z0-9-]+: 3\/4 background subagents launched\./);
});

test("item failures are isolated, grouped in text, and the batch is always unsealed", async (t) => {
	const f = fixture(t);
	const updates: any[] = [];
	const result = await f.call({ profileId: "worker", tasks: [
		{ task: "BAD-PREPARE" }, { task: "THROW" }, { task: "fine", title: "ok" }, { task: "x", profileId: "ghost" }, { task: "y", profileId: "ghost" },
		{ task: "a", continueId: "c-1" }, { task: "b", continueId: "c-1" },
	] }, undefined, (update) => updates.push(update));
	const rows = result.structuredContent.tasks;
	assert.deepEqual(rows.map((row: any) => row.status), ["failed", "failed", "running", "failed", "failed", "running", "failed"]);
	assert.match(rows[0].error, /prepare refused/);
	assert.equal(rows[0].warnings, undefined, "an error is not repeated as a warning");
	assert.match(rows[1].error, /adapter exploded/);
	assert.match(rows[6].error, /item #6 already continues c-1/);
	assert.ok(rows.every((row: any) => (row.id !== undefined) === (row.status === "running")));
	assert.match(result.content[0].text, /#4, #5 failed: .*not enabled/);
	assert.match(f.events.at(-1)!, /^end b-/);
	assert.equal(updates.length, 7);
	assert.ok(updates.every((update) => render(f.tool, update).length > 0));
	assert.equal(updates.at(0).details.tasks.length, 7);

	f.state.startError = "Background task limit reached";
	const none = await f.call({ profileId: "worker", tasks: [{ task: "one" }, { task: "two" }] });
	assert.match(none.content[0].text, /0\/2 background subagents launched/);
	assert.match(none.content[0].text, /#1, #2 failed: .*limit reached/);
	assert.doesNotMatch(none.content[0].text, /Collect with/);
	assert.match(f.events.at(-1)!, /^end b-/);
});

test("interactive batches approve every item separately, in input order", async (t) => {
	const f = fixture(t, { allowAgentInvocationWithoutApproval: false });
	let open = 0;
	f.state.select = async (summary) => {
		assert.equal(++open, 1, "one dialog at a time");
		await new Promise((resolve) => setTimeout(resolve, 2));
		open--;
		f.dialogs.push(/Task: (.*)/.exec(summary)![1]!);
		return summary.includes("second") ? "Reject" : "Approve and run";
	};
	const result = await f.call({ profileId: "worker", tasks: [{ task: "first" }, { task: "second" }, { task: "third" }] });
	assert.deepEqual(f.dialogs, ["first", "second", "third"]);
	assert.deepEqual(result.structuredContent.tasks.map((row: any) => row.status), ["running", "cancelled", "running"]);
	assert.match(result.structuredContent.tasks[1].error, /rejected by the human/);
	assert.ok(f.launches.every((launch) => launch.unattended === false));

	f.ctx.hasUI = false;
	const headless = await f.call({ profileId: "worker", tasks: [{ task: "first" }] });
	assert.equal(headless.structuredContent.tasks[0].status, "cancelled");
	assert.equal(f.launches.length, 2, "no launch without an available human approval");
});

test("cancelling the call stops further submissions but reports the ones already launched", async (t) => {
	const f = fixture(t, { allowAgentInvocationWithoutApproval: false });
	const controller = new AbortController();
	const result = await f.call({ profileId: "worker", tasks: [{ task: "first" }, { task: "second" }, { task: "third" }] }, controller.signal, () => controller.abort());
	assert.deepEqual(result.structuredContent.tasks.map((row: any) => row.status), ["running", "cancelled", "cancelled"]);
	assert.equal(f.prepares.length, 1);
	assert.match(result.content[0].text, /already launched keep running/);
	assert.match(f.events.at(-1)!, /^end b-/);
});

test("argument-shape errors are thrown before any batch or preparation starts", async (t) => {
	const f = fixture(t);
	const tasks = [{ task: "x" }];
	for (const [params, pattern] of [
		[{}, /Pass task for one subagent or tasks/],
		[{ task: "x", tasks }, /not both/],
		[{ tasks, background: false }, /always run in the background/],
		[{ tasks, continueId: "c-1" }, /individual items/],
		[{ task: "x", background: true, delivery: "batch" }, /requires tasks/],
	] as const) await assert.rejects(f.tool.execute("call", { profileId: "worker", ...params }, undefined, undefined, f.ctx), pattern);
	assert.equal(Check(f.tool.parameters, { profileId: "worker", tasks: [] }), false);
	assert.equal(Check(f.tool.parameters, { profileId: "worker", tasks: Array(33).fill({ task: "x" }) }), false);
	assert.equal(Check(f.tool.parameters, { profileId: "worker", tasks: Array(32).fill({ task: "x" }) }), true);
	assert.deepEqual(f.events, []); assert.equal(f.prepares.length, 0);
	// Pi renders thrown errors with empty details.
	assert.match(render(f.tool, { content: [{ type: "text", text: "not both" }], details: {} }), /not both/);
});

test("single calls keep their details and text and add structured output", async (t) => {
	const f = fixture(t);
	const done = await f.call({ profileId: "worker", task: "single prompt", title: "Label" });
	assert.equal(done.content[0].text, "REPORT");
	assert.equal(done.details.status, "completed"); assert.equal(done.details.task, "single prompt"); assert.equal(done.details.response.runId, "fg");
	assert.deepEqual(done.structuredContent, { status: "completed", profileId: "project:worker", title: "Label", model: "mock/default", thinkingLevel: "off", output: "REPORT", partial: false });
	assert.match(render(f.tool, done), /Label/);

	f.state.execute = response("fg", { status: "failed", output: undefined, error: { code: "backend.crash", message: "boom", retryable: false } });
	const failed = await f.call({ profileId: "worker", task: "x" });
	assert.equal(failed.structuredContent.status, "failed");
	assert.equal(failed.structuredContent.error, "boom"); assert.equal(failed.structuredContent.errorCode, "backend.crash");

	f.state.execute = response("fg", { status: "timed-out", output: { text: "half", partial: true }, reason: "deadline", enforcedTimeoutMs: 1000, effectiveToolIds: [] });
	const timedOut = await f.call({ profileId: "worker", task: "x" });
	assert.equal(timedOut.structuredContent.partial, true); assert.equal(timedOut.structuredContent.error, "deadline");
	assert.match(timedOut.structuredContent.warnings.join(), /no tools/);

	const refused = await f.call({ profileId: "ghost", task: "x" });
	assert.equal(refused.structuredContent.status, "failed");
	assert.equal(refused.structuredContent.error, refused.content[0].text);

	const launched = await f.call({ profileId: "worker", task: "x", background: true, title: "Bg", delivery: "report" });
	assert.equal(launched.structuredContent.status, "running");
	assert.equal(launched.structuredContent.id, launched.details.runId);
	assert.equal("error" in launched.structuredContent, false);
	assert.equal(f.launches[0].title, "Bg"); assert.equal(f.launches[0].delivery, "report"); assert.equal("batchId" in f.launches[0], false);
	await f.call({ profileId: "worker", task: "x", background: true });
	for (const key of ["title", "delivery", "batchId"]) assert.equal(key in f.launches[1], false, "omitted fields stay omitted for legacy behavior");
	assert.equal(f.events.includes("begin"), false);
});

test("batch renderer bounds collapsed rows, strips control sequences and tolerates sparse details", async (t) => {
	const f = fixture(t);
	const result = await f.call({ profileId: "worker", tasks: Array.from({ length: 12 }, (_, i) => ({ task: `t${i}`, title: `row-${i}\u001b]0;evil\u0007` })) });
	const collapsed = render(f.tool, result);
	assert.match(collapsed, /12\/12 background started/);
	assert.match(collapsed, /row-7/); assert.doesNotMatch(collapsed, /row-8|evil/); assert.match(collapsed, /4 more/);
	assert.match(render(f.tool, result, true), /row-11/);
	for (const width of [1, 8, 20]) assert.ok(f.tool.renderResult(result, { expanded: true, isPartial: false }, theme).render(width).length > 0);
	assert.doesNotThrow(() => render(f.tool, { content: [], details: { tasks: [{ status: "failed" }] } }, true));
});
