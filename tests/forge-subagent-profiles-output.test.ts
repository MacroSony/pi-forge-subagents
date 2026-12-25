import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createFauxCore, fauxAssistantMessage, fauxToolCall, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { createAgentSession, createCodemodeExtension, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import type { ForgeProfileSummary } from "@zihanw/pi-forge/subagent";
import { Value } from "typebox/value";
import type { ForgeHostSession } from "../src/host/session.ts";
import { ForgeSubagentProfilesOutputSchema, registerForgeSubagentProfilesTool, type ForgeSubagentProfilesOutput } from "../src/tool/forge-subagent-profiles.ts";

const LONG = `Reviews patches. ${"detail ".repeat(100)}END`;

function hostProfile(profileId: string, extra: Partial<ForgeProfileSummary> = {}): ForgeProfileSummary {
	return { profileId, scope: "project", model: { provider: "test", id: "vendor/model-x" }, thinkingLevel: "high", promptStack: null, usable: true, diagnostics: [], ...extra };
}

/** Workspace with its own global Forge directory, so the user's settings are never read. */
function workspace(t: TestContext, config: unknown): string {
	const cwd = mkdtempSync(join(tmpdir(), "forge-profiles-output-"));
	const previous = process.env.PI_FORGE_GLOBAL_DIR;
	process.env.PI_FORGE_GLOBAL_DIR = join(cwd, "global");
	t.after(() => {
		if (previous === undefined) delete process.env.PI_FORGE_GLOBAL_DIR;
		else process.env.PI_FORGE_GLOBAL_DIR = previous;
		rmSync(cwd, { recursive: true, force: true });
	});
	mkdirSync(join(cwd, ".pi", "forge"), { recursive: true });
	writeFileSync(join(cwd, ".pi", "forge", "subagents.json"), JSON.stringify(config));
	return cwd;
}

interface RunOptions { config?: unknown; profiles?: ForgeProfileSummary[]; list?: () => Promise<ForgeProfileSummary[]>; connected?: boolean; active?: string[]; ctx?: Record<string, unknown>; params?: unknown }

async function run(t: TestContext, options: RunOptions) {
	const cwd = workspace(t, options.config ?? {});
	let tool: any;
	const pi = { registerTool: (definition: any) => { tool = definition; }, getActiveTools: () => options.active ?? ["forge_subagent"] } as any;
	const session = { listProfiles: options.list ?? (async () => options.profiles ?? []) } as unknown as ForgeHostSession;
	registerForgeSubagentProfilesTool(pi, () => options.connected === false ? undefined : session);
	const result = await tool.execute("call", "params" in options ? options.params : {}, undefined, undefined, { cwd, hasUI: true, isProjectTrusted: () => true, ...options.ctx });
	const data = result.structuredContent as ForgeSubagentProfilesOutput;
	assert.deepEqual([...Value.Errors(ForgeSubagentProfilesOutputSchema, data)], [], "structured output matches the declared schema");
	assert.deepEqual(JSON.parse(JSON.stringify(data)), data, "structured output is plain JSON without undefined fields");
	return { tool, result, data, text: result.content[0].text as string };
}

const enabled = (...ids: string[]) => Object.fromEntries(ids.map((id) => [`project:${id}`, { enabled: true }]));

test("default text states shared settings once and only per-profile differences", async (t) => {
	const profiles = [
		hostProfile("worker", { name: "Worker", description: LONG, promptStack: "worker-stack" }),
		hostProfile("writer", { diagnostics: [{ level: "warning", message: "stack is deprecated" }, { level: "info", message: "loaded from cache" }] }),
		hostProfile("broken", { usable: false, diagnostics: [{ level: "error", message: "missing prompt stack" }] }),
		hostProfile("secret"),
	];
	const options: RunOptions = {
		config: {
			allowAgentInvocationWithoutApproval: true,
			backend: "pi-inprocess",
			timeoutMs: 120_000,
			profiles: { ...enabled("worker", "broken"), "project:writer": { enabled: true, backend: "pi-bwrap-write", timeoutMs: 900_000, allowAgentModelOverrides: true } },
		},
		profiles,
	};
	const concise = await run(t, options);
	const lines = concise.text.split("\n");
	const block = (id: string) => {
		const start = lines.findIndex((line) => line.startsWith(`- project:${id}`));
		assert.notEqual(start, -1, `${id} is listed`);
		const rest = lines.slice(start + 1).findIndex((line) => !line.startsWith("  "));
		return lines.slice(start, rest === -1 ? undefined : start + 1 + rest).join("\n");
	};
	assert.match(concise.text, /2 ready, 1 unavailable/);
	assert.match(concise.text, /Approval: unattended; runs may contact the provider without per-run human approval/);
	assert.match(concise.text, /Defaults unless noted: backend pi-inprocess; timeout 120000 ms/);
	assert.match(block("worker"), /Worker: Reviews patches/);
	assert.match(block("worker"), /test\/vendor\/model-x; thinking high; model\/thinking overrides not allowed/);
	assert.doesNotMatch(block("worker"), /backend|timeout|END|worker-stack/);
	assert.match(block("writer"), /backend pi-bwrap-write; timeout 900000 ms; model\/thinking overrides allowed/);
	assert.match(block("writer"), /Warnings: stack is deprecated/);
	assert.doesNotMatch(concise.text, /loaded from cache|secret/);
	assert.match(block("broken"), /\[unavailable\]/);
	assert.match(block("broken"), /Unavailable because: missing prompt stack/);
	assert.match(concise.text, /use verbose:true/);

	const verbose = await run(t, { ...options, params: { verbose: true } });
	assert.match(verbose.text, /END/);
	assert.match(verbose.text, /stack: worker-stack/);
	assert.match(verbose.text, /backend pi-bwrap-write \(project\)/);
	assert.match(verbose.text, /Warnings: stack is deprecated/);
	assert.match(verbose.text, /cost and which provider receives prompt data/);
	assert.ok(concise.text.length < verbose.text.length / 2, `${concise.text.length} vs ${verbose.text.length}`);
	assert.deepEqual(verbose.data, concise.data, "verbose changes only the text");
	assert.deepEqual(verbose.result.details, concise.result.details);
});

test("structured output carries effective settings and complete profile data", async (t) => {
	const { data, result } = await run(t, {
		config: { allowAgentInvocationWithoutApproval: true, allowAgentModelOverrides: true, profiles: { ...enabled("worker"), "project:pinned": { enabled: true, allowAgentModelOverrides: false, timeoutMs: 5_000 } } },
		profiles: [hostProfile("worker", { description: LONG }), hostProfile("pinned")],
	});
	assert.deepEqual(data.defaults, { backend: { id: "pi-subprocess-readonly", source: "built-in" }, timeout: { milliseconds: 60_000, source: "built-in" } });
	assert.deepEqual(data.delivery, { notifications: false, reports: false });
	assert.equal(data.profiles[0]!.description, LONG);
	assert.deepEqual(data.profiles[1], {
		id: "project:pinned", status: "ready", model: { provider: "test", id: "vendor/model-x" }, thinkingLevel: "high", promptStack: null,
		backend: { id: "pi-subprocess-readonly", source: "built-in" }, timeout: { milliseconds: 5_000, source: "project" },
		allowAgentModelOverrides: false, modelOverrides: "not-allowed", diagnostics: [],
	});
	assert.equal(data.profiles[0]!.modelOverrides, "allowed");
	assert.deepEqual(Object.keys(result.details).sort(), ["approvalMode", "configWarnings", "defaultBackend", "delivery", "invocationToolAvailable", "profiles", "status", "timeout"]);
});

test("interactive mode reports overrides as needing approval whatever the unattended grant", async (t) => {
	const options: RunOptions = { config: { profiles: { "project:a": { enabled: true, allowAgentModelOverrides: true }, "project:b": { enabled: true } } }, profiles: [hostProfile("a"), hostProfile("b")] };
	const withUi = await run(t, options);
	assert.deepEqual(withUi.data.profiles.map((p) => [p.allowAgentModelOverrides, p.modelOverrides]), [[true, "requires-approval"], [false, "requires-approval"]]);
	assert.match(withUi.text, /every run, including model\/thinking overrides, needs human approval/);
	assert.doesNotMatch(withUi.text, /overrides (not )?allowed/);

	for (const params of [{}, { verbose: true }]) {
		const headless = await run(t, { ...options, params, ctx: { hasUI: false } });
		assert.equal(headless.data.approvalUiAvailable, false);
		assert.match(headless.text, /no human approval UI is available here, so forge_subagent runs will be refused/);
	}
});

test("config warnings and an inactive forge_subagent stay visible in default text", async (t) => {
	const { text, data } = await run(t, { active: [], config: { profiles: { ...enabled("worker", "missing"), "project:bad": 1 } }, profiles: [hostProfile("worker")] });
	assert.equal(data.invocationToolAvailable, false);
	assert.match(text, /forge_subagent is not in the active tools/);
	assert.equal(data.configWarnings.length, 2);
	for (const warning of data.configWarnings) assert.ok(text.includes(`Configuration warning: ${warning}`));

	const empty = await run(t, { config: { profiles: enabled("missing") } });
	assert.match(empty.text, /No profiles are enabled/);
	assert.match(empty.text, /project:missing" does not match any host profile/);
	assert.deepEqual(empty.data.profiles, []);
});

test("disabled discovery is structured, with the reason and no invented defaults", async (t) => {
	const untrusted = await run(t, { ctx: { isProjectTrusted: () => false }, profiles: [hostProfile("worker")] });
	const disconnected = await run(t, { connected: false });
	const failed = await run(t, { config: { timeoutMs: 5_000 }, list: async () => { throw new Error("catalog offline"); } });
	for (const { data, text } of [untrusted, disconnected, failed]) {
		assert.equal(data.status, "disabled");
		assert.equal(data.message, text);
		assert.deepEqual(data.profiles, []);
	}
	assert.equal(untrusted.data.defaults, undefined);
	assert.equal(disconnected.data.defaults, undefined);
	assert.equal(failed.data.defaults?.timeout.milliseconds, 5_000);
	assert.match(failed.text, /catalog offline/);
});

test("older hosts: missing params, hasUI and optional catalog fields are tolerated", async (t) => {
	const sparse = { profileId: "worker", scope: "project", model: { provider: "test", id: "m" }, thinkingLevel: "off", usable: false } as unknown as ForgeProfileSummary;
	const { text, data, result } = await run(t, { params: undefined, ctx: { hasUI: undefined }, config: { profiles: enabled("worker") }, profiles: [sparse] });
	assert.equal(data.approvalUiAvailable, true);
	assert.equal(data.profiles[0]!.promptStack, null);
	assert.deepEqual(data.profiles[0]!.diagnostics, []);
	assert.match(text, /Unavailable because: profile resolution failed/);
	assert.equal(result.details.status, "completed");
});

test("a real codemode script receives the structured profiles; a direct call keeps text and details", async (t) => {
	const cwd = workspace(t, { allowAgentInvocationWithoutApproval: true, profiles: enabled("worker") });
	const provider = "forge-profiles-faux";
	const api = "forge-profiles-faux-api";
	const faux = createFauxCore({ api, provider, models: [{ id: "m" }] });
	const code = `const r = await tools.forge_subagent_profiles({}); return r.profiles.map((p) => [p.id, p.model.provider + "/" + p.model.id, p.timeout.milliseconds, p.modelOverrides].join("|")).join(",");`;
	faux.setResponses([
		fauxAssistantMessage(fauxToolCall("codemode", { code }, { id: "script" })),
		fauxAssistantMessage(fauxToolCall("forge_subagent_profiles", { verbose: true }, { id: "direct" })),
		fauxAssistantMessage("done"),
	]);
	const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, allowModelNetwork: false });
	modelRuntime.registerProvider(provider, {
		api, baseUrl: "https://faux.invalid", apiKey: "synthetic", streamSimple: (model, context, options) => faux.streamSimple(model, context, options),
		models: [{ id: "m", name: "m", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 32_000, maxTokens: 4_000 }],
	});
	const agentDir = join(cwd, "agent");
	const resourceLoader = new DefaultResourceLoader({
		cwd, agentDir, noSkills: true, noPromptTemplates: true, noThemes: true, systemPrompt: "Synthetic",
		extensionFactories: [createCodemodeExtension({ models: false }), (pi) => registerForgeSubagentProfilesTool(pi, () => ({ listProfiles: async () => [hostProfile("worker")] }) as unknown as ForgeHostSession)],
	});
	await resourceLoader.reload();
	const sessionManager = SessionManager.inMemory(cwd);
	const { session } = await createAgentSession({
		cwd, agentDir, modelRuntime, model: faux.getModel(), thinkingLevel: "off", resourceLoader, sessionManager,
		settingsManager: SettingsManager.inMemory({ compaction: { enabled: false } }), tools: ["codemode", "forge_subagent_profiles"],
	});
	try {
		await session.prompt("List the profiles.");
		await session.waitForIdle();
		const results = sessionManager.getEntries().flatMap((entry: any) => entry.type === "message" && entry.message.role === "toolResult" ? [entry.message] : []);
		assert.deepEqual(results.map((message) => [message.toolName, message.isError]), [["codemode", false], ["forge_subagent_profiles", false]]);
		assert.match(results[0].content.map((part: any) => part.text).join("\n"), /project:worker\|test\/vendor\/model-x\|60000\|not-allowed/);
		assert.match(results[1].content[0].text, /Unattended model\/thinking overrides: not allowed/);
		assert.equal(results[1].details.profiles[0].id, "project:worker");
	} finally {
		session.dispose();
		modelRuntime.unregisterProvider(provider);
	}
});


test("a host-resolvable profile with a missing default model is diagnosed before launch without checking credentials", async t => {
	const calls: string[] = [];
	const registry = { find(provider: string, id: string) { calls.push(`${provider}/${id}`); return undefined; }, getAvailable() { throw new Error("do not probe auth"); } };
	const opts = { config: { profiles: enabled("worker") }, profiles: [hostProfile("worker"), hostProfile("other")], ctx: { modelRegistry: registry } };
	const result = await run(t, opts);
	assert.deepEqual(calls, ["test/vendor/model-x"]);
	assert.equal(result.data.profiles[0]!.status, "unavailable");
	assert.match(result.text, /0 ready, 1 unavailable/);
	assert.match(result.text, /Default model test\/vendor\/model-x is not in this host's model catalog/);
	assert.equal(result.data.profiles[0]!.diagnostics[0]!.field, "model");
	const known = await run(t, { ...opts, ctx: { modelRegistry: { find: () => ({}) } } });
	assert.equal(known.data.profiles[0]!.status, "ready");
	const broken = await run(t, { ...opts, ctx: { modelRegistry: { find: () => { throw new Error("diagnostic not for display"); } } } });
	assert.match(broken.text, /Could not check the default model/);
	assert.doesNotMatch(broken.text, /diagnostic not for display/);
});
