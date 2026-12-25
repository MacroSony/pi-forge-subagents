import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import type { ForgeProfileSummary } from "@zihanw/pi-forge/subagent";
import type { ForgeHostSession } from "../host/session.ts";
import { DEFAULT_SUBAGENT_TIMEOUT_MS, loadForgeSubagentSettings, MAX_SUBAGENT_TIMEOUT_MS, MIN_SUBAGENT_TIMEOUT_MS, resolveSubagentProfilePolicy, type ForgeSubagentSettings, type ResolvedSubagentProfilePolicy } from "../config/subagents.ts";

const MAX_VISIBLE_DESCRIPTION_CHARS = 1_000;
const MODEL_OVERRIDES_ALLOWED_TEXT = "allowed (permission only; nothing switches automatically). A run may pass model provider/id and/or thinkingLevel; omitted fields use the profile values above (or retained child settings when continuing). An unsupported model or thinking level is an error with no fallback. Overrides can change cost and which provider receives prompt data.";
const MODEL_OVERRIDES_DISALLOWED_TEXT = "not allowed for unattended calls; model/thinkingLevel parameters require interactive approval. Omitted fields use the profile defaults.";
const NO_APPROVAL_UI_TEXT = "Approval: interactive, but no human approval UI is available here, so forge_subagent runs will be refused.";
const CONCISE_DESCRIPTION_CHARS = 200;
const CONCISE_DIAGNOSTIC_CHARS = 300;
const ForgeSubagentProfilesParameters = Type.Object({
	verbose: Type.Optional(Type.Boolean({ description: "Longer text: full descriptions, prompt stacks, setting sources and permission notes. Structured output is always complete." })),
});

const BackendSchema = Type.Object({
	id: Type.String(),
	source: Type.String({ description: "Where the value comes from: project, global or built-in." }),
});
const TimeoutSchema = Type.Object({ milliseconds: Type.Number(), source: Type.String() });
const ProfileOutputSchema = Type.Object({
	id: Type.String({ description: "Scoped ID to pass as forge_subagent profileId." }),
	name: Type.Optional(Type.String()),
	description: Type.Optional(Type.String()),
	status: Type.Union([Type.Literal("ready"), Type.Literal("unavailable")]),
	model: Type.Object({ provider: Type.String(), id: Type.String() }, { description: "Model used when forge_subagent model is omitted; an override is written provider/id." }),
	thinkingLevel: Type.String(),
	promptStack: Type.Union([Type.String(), Type.Null()]),
	backend: BackendSchema,
	timeout: TimeoutSchema,
	allowAgentModelOverrides: Type.Boolean({ description: "Configured grant for unattended model/thinkingLevel overrides." }),
	modelOverrides: Type.Union([Type.Literal("allowed"), Type.Literal("requires-approval"), Type.Literal("not-allowed")], { description: "What a model/thinkingLevel override meets under the current approvalMode." }),
	diagnostics: Type.Array(Type.Object({ level: Type.String(), message: Type.String(), field: Type.Optional(Type.String()) })),
});
/** Script-facing result (`structuredContent`); independent of `verbose`. */
export const ForgeSubagentProfilesOutputSchema = Type.Object({
	status: Type.Union([Type.Literal("completed"), Type.Literal("disabled")]),
	message: Type.Optional(Type.String({ description: "Why discovery returned nothing; only with status disabled." })),
	invocationToolAvailable: Type.Boolean({ description: "Whether forge_subagent is in the active tools." }),
	approvalMode: Type.Union([Type.Literal("interactive"), Type.Literal("unattended-config")]),
	approvalUiAvailable: Type.Boolean({ description: "Whether a human can be asked here. Interactive runs are refused without it." }),
	delivery: Type.Optional(Type.Object({ notifications: Type.Boolean(), reports: Type.Boolean() }, { description: "Effective background notification and report opt-ins." })),
	defaults: Type.Optional(Type.Object({ backend: BackendSchema, timeout: TimeoutSchema }, { description: "Settings a profile gets unless it sets its own; each profile already lists its effective values." })),
	configWarnings: Type.Array(Type.String()),
	profiles: Type.Array(ProfileOutputSchema, { description: "Profiles enabled for delegation, including unavailable ones." }),
});
export type ForgeSubagentProfilesOutput = Static<typeof ForgeSubagentProfilesOutputSchema>;

export interface ForgeSubagentProfileSummary {
	id: string;
	name?: string;
	description?: string;
	model: { provider: string; id: string };
	thinkingLevel: string;
	promptStack: string | null;
	backend: { id: string; source: string };
	timeout: { milliseconds: number; source: string };
	/** Effective permission for agent-supplied single-run model (provider/id) and thinkingLevel overrides; not an automatic model switch. */
	allowAgentModelOverrides: boolean;
	status: "ready" | "unavailable";
	diagnostics: Array<{ level: string; message: string; field?: string }>;
}

export interface ForgeSubagentProfilesToolDetails {
	status: "completed" | "disabled";
	invocationToolAvailable: boolean;
	approvalMode: "interactive" | "unattended-config";
	delivery?: { notifications: boolean; reports: boolean };
	defaultBackend?: { id: string; source: string };
	timeout: { milliseconds: number; source: string };
	configWarnings: string[];
	profiles: ForgeSubagentProfileSummary[];
}

export function registerForgeSubagentProfilesTool(
	pi: ExtensionAPI,
	sessionProvider: () => ForgeHostSession | undefined,
): void {
	pi.registerTool({
		name: "forge_subagent_profiles",
		label: "Forge Subagent Profiles",
		description: [
			"List the Pi Forge agent profiles enabled for subagent delegation, with model, effective settings, permissions and approval mode.",
			"Use this before forge_subagent when the user has not already specified a profile ID.",
			"Makes no provider request.",
		].join(" "),
		parameters: ForgeSubagentProfilesParameters,
		// Ignored by hosts without structured tool output; they keep the text and details.
		outputSchema: ForgeSubagentProfilesOutputSchema,

		async execute(_toolCallId, params, _signal, _onUpdate, ctx): Promise<AgentToolResult<ForgeSubagentProfilesToolDetails>> {
			// Only an explicit false counts: some hosts do not report it.
			const approvalUiAvailable = ctx.hasUI !== false;
			const result = (text: string, details: ForgeSubagentProfilesToolDetails): AgentToolResult<ForgeSubagentProfilesToolDetails> => ({
				content: [{ type: "text", text }],
				details: structuredClone(details),
				structuredContent: profilesOutput(details, approvalUiAvailable, text) as AgentToolResult["structuredContent"],
			});
			if (!ctx.isProjectTrusted()) {
				return result(
					"Subagent profile discovery is disabled because the project is not trusted.",
					{
						status: "disabled",
						invocationToolAvailable: false,
						approvalMode: "interactive",
						timeout: { milliseconds: DEFAULT_SUBAGENT_TIMEOUT_MS, source: "built-in" },
						configWarnings: [],
						profiles: [],
					},
				);
			}

			const session = sessionProvider();
			if (!session) {
				return result(
					"Subagent profile discovery is unavailable because no pi-forge host session is connected.",
					{
						status: "disabled",
						invocationToolAvailable: false,
						approvalMode: "interactive",
						timeout: { milliseconds: DEFAULT_SUBAGENT_TIMEOUT_MS, source: "built-in" },
						configWarnings: [],
						profiles: [],
					},
				);
			}

			const settings = loadForgeSubagentSettings(ctx);
			const invocationToolAvailable = pi.getActiveTools().includes("forge_subagent");
			const delivery = { notifications: !!settings.notifyOnComplete, reports: !!settings.notifyOnComplete && !!settings.allowReportDelivery };
			const approvalMode = settings.allowAgentInvocationWithoutApproval ? "unattended-config" : "interactive";
			const defaultBackend = settings.backend
				? { id: settings.backend, source: settings.backendSource ?? "global" }
				: { id: "pi-subprocess-readonly", source: "built-in" as const };
			const timeout = { milliseconds: settings.timeoutMs, source: settings.timeoutSource };
			let summaries: ForgeSubagentProfileSummary[] = [];
			let configWarnings = [...settings.warnings];
			try {
				const profiles = await session.listProfiles();
				const hostIds = new Set(profiles.map(canonicalProfileId));
				for (const configuredKey of Object.keys(settings.profiles)) {
					if (settings.profiles[configuredKey]?.enabled !== true) continue;
					const matchingHostId = configuredKey.startsWith("project:") || configuredKey.startsWith("global:")
						? configuredKey
						: `project:${configuredKey}`;
					if (hostIds.has(matchingHostId)) continue;
					configWarnings.push(`pi-forge-subagents: configured profile key "${configuredKey}" does not match any host profile.`);
				}
				summaries = profiles.flatMap((profile) => {
					const canonicalId = canonicalProfileId(profile);
					const policy = resolveSubagentProfilePolicy(settings, canonicalId);
					return policy.enabled ? [summarizeProfile(profile, policy, ctx.modelRegistry)] : [];
				});
			} catch (error) {
				return result(
					`Subagent profile discovery failed: ${error instanceof Error ? error.message : String(error)}`,
					{
						status: "disabled",
						invocationToolAvailable,
						approvalMode,
						defaultBackend,
						timeout,
						configWarnings,
						profiles: [],
					},
				);
			}

			return result(
				(params?.verbose === true
					? renderProfileCatalog(summaries, invocationToolAvailable, approvalMode, configWarnings, defaultBackend, timeout, approvalUiAvailable)
					: renderProfileOverview(summaries, invocationToolAvailable, approvalMode, configWarnings, defaultBackend, timeout, approvalUiAvailable)) + `\nBackground: ${delivery.reports ? "notifications + reports allowed" : delivery.notifications ? "notifications only" : "silent (notifications disabled)"}.`,
				{
					status: "completed",
					delivery,
					invocationToolAvailable,
					approvalMode,
					defaultBackend,
					timeout,
					configWarnings,
					profiles: summaries,
				},
			);
		},
	});
}

export function canonicalProfileId(profile: ForgeProfileSummary): string {
	return profile.scope === "global" ? `global:${profile.profileId}` : `project:${profile.profileId}`;
}

export function summarizeProfile(
	profile: ForgeProfileSummary,
	policy: ResolvedSubagentProfilePolicy,
	registry?: Pick<ExtensionContext["modelRegistry"], "find">,
): ForgeSubagentProfileSummary {
	// Only a synchronous catalog lookup: no auth probes or provider calls. Availability
	// here describes the configured default, never a new grant or an override decision.
	const { provider, id } = profile.model;
	const diagnostics = structuredClone(profile.diagnostics ?? []);
	let missing = false;
	if (profile.usable && typeof registry?.find === "function") {
		try { missing = registry.find(provider, id) === undefined; }
		catch { diagnostics.push({ level: "warning", field: "model", message: "Could not check the default model against the local catalog." }); }
	}
	if (missing) diagnostics.push({ level: "error", field: "model", message: `Default model ${provider}/${id} is not in this host's model catalog. Check the profile or refresh the catalog; no automatic fallback.` });
	return {
		id: canonicalProfileId(profile),
		name: profile.name,
		description: profile.description,
		model: structuredClone(profile.model),
		thinkingLevel: profile.thinkingLevel,
		promptStack: profile.promptStack,
		backend: structuredClone(policy.backend),
		timeout: structuredClone(policy.timeout),
		allowAgentModelOverrides: policy.allowAgentModelOverrides === true,
		status: profile.usable && !missing ? "ready" : "unavailable",
		diagnostics,
	};
}

/** Whether an agent-supplied model/thinkingLevel override would run as is, need a human, or be rejected. */
function effectiveModelOverrides(
	profile: ForgeSubagentProfileSummary,
	approvalMode: ForgeSubagentProfilesToolDetails["approvalMode"],
): ForgeSubagentProfilesOutput["profiles"][number]["modelOverrides"] {
	if (approvalMode === "interactive") return "requires-approval";
	return profile.allowAgentModelOverrides ? "allowed" : "not-allowed";
}

/** Build the declared output field by field, so absent host fields are omitted instead of undefined. */
function profilesOutput(details: ForgeSubagentProfilesToolDetails, approvalUiAvailable: boolean, text: string): ForgeSubagentProfilesOutput {
	return {
		status: details.status,
		...(details.status === "disabled" ? { message: text } : {}),
		invocationToolAvailable: details.invocationToolAvailable,
		approvalMode: details.approvalMode,
		approvalUiAvailable,
		...(details.delivery ? { delivery: { ...details.delivery } } : {}),
		// Without a default backend the settings were never read, so there are no effective defaults to report.
		...(details.defaultBackend ? { defaults: { backend: { ...details.defaultBackend }, timeout: { ...details.timeout } } } : {}),
		configWarnings: [...details.configWarnings],
		profiles: details.profiles.map((profile) => ({
			id: profile.id,
			...(profile.name ? { name: profile.name } : {}),
			...(profile.description ? { description: profile.description } : {}),
			status: profile.status,
			model: { provider: profile.model.provider, id: profile.model.id },
			thinkingLevel: profile.thinkingLevel,
			promptStack: profile.promptStack ?? null,
			backend: { ...profile.backend },
			timeout: { ...profile.timeout },
			allowAgentModelOverrides: profile.allowAgentModelOverrides,
			modelOverrides: effectiveModelOverrides(profile, details.approvalMode),
			diagnostics: (profile.diagnostics ?? []).map(({ level, message, field }) => ({ level, message, ...(field ? { field } : {}) })),
		})),
	};
}

/** Default text: what is needed to pick a profile and call it. Shared settings are stated once. */
export function renderProfileOverview(
	profiles: readonly ForgeSubagentProfileSummary[],
	invocationToolAvailable: boolean,
	approvalMode: "interactive" | "unattended-config",
	configWarnings: readonly string[],
	defaultBackend: { id: string; source: string },
	timeout: { milliseconds: number; source: string },
	approvalUiAvailable = true,
): string {
	const ready = profiles.filter((profile) => profile.status === "ready");
	const lines = [
		profiles.length === 0
			? "No profiles are enabled for subagent delegation. Enable one with subagents.profiles.<id>.enabled: true."
			: `Subagent profiles: ${ready.length} ready, ${profiles.length - ready.length} unavailable.`,
		approvalMode === "unattended-config"
			? "Approval: unattended; runs may contact the provider without per-run human approval."
			: approvalUiAvailable
				? "Approval: interactive; every run, including model/thinking overrides, needs human approval."
				: NO_APPROVAL_UI_TEXT,
	];
	if (!invocationToolAvailable) lines.push("forge_subagent is not in the active tools; the tool policy must permit it first.");
	lines.push(...configWarnings.map((warning) => `Configuration warning: ${warning}`));
	if (profiles.length === 0) return lines.join("\n");
	lines.push(`Defaults unless noted: backend ${defaultBackend.id}; timeout ${timeout.milliseconds} ms.`);

	let truncated = false;
	const clip = (value: string, maxChars: number): string => {
		const text = compact(value);
		if (text.length > maxChars) truncated = true;
		return truncate(text, maxChars);
	};
	for (const profile of [...ready, ...profiles.filter((candidate) => candidate.status !== "ready")]) {
		const label = [profile.name ? compact(profile.name) : "", profile.description ? clip(profile.description, CONCISE_DESCRIPTION_CHARS) : ""].filter(Boolean).join(": ");
		lines.push(`- ${profile.id}${profile.status === "ready" ? "" : " [unavailable]"}${label ? ` — ${label}` : ""}`);
		const settings = [`${profile.model.provider}/${profile.model.id}`, `thinking ${profile.thinkingLevel}`];
		if (profile.backend.id !== defaultBackend.id) settings.push(`backend ${profile.backend.id}`);
		if (profile.timeout.milliseconds !== timeout.milliseconds) settings.push(`timeout ${profile.timeout.milliseconds} ms`);
		if (approvalMode === "unattended-config") settings.push(`model/thinking overrides ${profile.allowAgentModelOverrides ? "allowed" : "not allowed"}`);
		lines.push(`  ${settings.join("; ")}`);
		lines.push(...diagnosticLines(profile).map((line) => `  ${clip(line, CONCISE_DIAGNOSTIC_CHARS)}`));
	}
	if (truncated) lines.push("Some text was shortened; use verbose:true for more.");
	return lines.join("\n");
}

/** Reasons a profile is unavailable, and warnings on any profile. Info diagnostics stay in the data. */
function diagnosticLines(profile: ForgeSubagentProfileSummary): string[] {
	const messages = (level: string) => (profile.diagnostics ?? []).filter((diagnostic) => diagnostic.level === level).map((diagnostic) => diagnostic.message);
	const errors = messages("error");
	const warnings = messages("warning");
	return [
		...(profile.status === "unavailable" ? [`Unavailable because: ${errors.join("; ") || "profile resolution failed"}`] : errors.length > 0 ? [`Errors: ${errors.join("; ")}`] : []),
		...(warnings.length > 0 ? [`Warnings: ${warnings.join("; ")}`] : []),
	];
}

/** Verbose text. */
export function renderProfileCatalog(
	profiles: readonly ForgeSubagentProfileSummary[],
	invocationToolAvailable: boolean,
	approvalMode: "interactive" | "unattended-config" = "interactive",
	configWarnings: readonly string[] = [],
	defaultBackend?: { id: string; source: string },
	timeout?: { milliseconds: number; source: string },
	approvalUiAvailable = true,
): string {
	const noApprovalUi = approvalMode === "interactive" && !approvalUiAvailable ? [NO_APPROVAL_UI_TEXT] : [];
	if (profiles.length === 0) {
		return [
			`No Pi Forge agent profiles are enabled for subagent delegation. Parent invocation tool: ${invocationToolAvailable ? "active" : "inactive"}. Approval mode: ${approvalMode}.`,
			"Enable a profile explicitly with subagents.profiles.<id>.enabled: true.",
			...noApprovalUi,
			...(defaultBackend ? [`Default backend: ${defaultBackend.id} (${defaultBackend.source}).`] : []),
			...(timeout ? [`Timeout: ${timeout.milliseconds} ms (${timeout.source}; best-effort host abort).`] : []),
			...configWarnings.map((warning) => `Configuration warning: ${warning}`),
		].join("\n");
	}

	const ready = profiles.filter((profile) => profile.status === "ready");
	const unavailable = profiles.filter((profile) => profile.status === "unavailable");
	const lines = [
		`Pi Forge subagent profiles: ${ready.length} ready, ${unavailable.length} unavailable.`,
		`Parent invocation tool: ${invocationToolAvailable ? "active" : "inactive; the current tool policy must permit forge_subagent before the main agent can invoke a profile"}.`,
		approvalMode === "unattended-config"
			? "Approval mode: unattended-config; exact backend preflight still runs, but forge_subagent may contact the provider without per-run human approval."
			: "Approval mode: interactive; a ready profile still undergoes exact backend preflight and per-run human approval.",
		...noApprovalUi,
	];
	if (defaultBackend) lines.push(`Default backend: ${defaultBackend.id} (${defaultBackend.source}); the interactive forge_subagent backend parameter or /forge-agent --backend overrides it per run.`);
	if (timeout) lines.push(`Timeout: ${timeout.milliseconds} ms (${timeout.source}; best-effort host abort). Profile timeouts below are defaults; the forge_subagent timeoutMs parameter overrides them per run (${MIN_SUBAGENT_TIMEOUT_MS}-${MAX_SUBAGENT_TIMEOUT_MS} ms).`);
	if (configWarnings.length > 0) lines.push(...configWarnings.map((warning) => `Configuration warning: ${warning}`));

	if (ready.length > 0) {
		lines.push("", "Ready profiles:");
		for (const profile of ready) lines.push(...renderProfile(profile));
	}
	if (unavailable.length > 0) {
		lines.push("", "Unavailable profiles:");
		for (const profile of unavailable) lines.push(...renderProfile(profile));
	}

	return lines.join("\n");
}

function renderProfile(profile: ForgeSubagentProfileSummary): string[] {
	const title = `- ${profile.id}${profile.name ? ` — ${compact(profile.name)}` : ""}`;
	const description = profile.description ? truncate(compact(profile.description), MAX_VISIBLE_DESCRIPTION_CHARS) : "(no description provided)";
	return [
		title,
		`  Description: ${description}`,
		`  Model: ${profile.model.provider}/${profile.model.id}; thinking: ${profile.thinkingLevel}; stack: ${profile.promptStack ?? "none"}`,
		`  Unattended model/thinking overrides: ${profile.allowAgentModelOverrides ? MODEL_OVERRIDES_ALLOWED_TEXT : MODEL_OVERRIDES_DISALLOWED_TEXT}`,
		`  Execution: backend ${profile.backend.id} (${profile.backend.source}); timeout ${profile.timeout.milliseconds} ms (${profile.timeout.source}; best-effort host abort)`,
		...diagnosticLines(profile).map((line) => `  ${line}`),
	];
}

function compact(value: string): string {
	return value.replace(/\s+/g, " ").trim();
}

function truncate(value: string, maxChars: number): string {
	return value.length <= maxChars ? value : `${value.slice(0, Math.max(0, maxChars - 3))}...`;
}

const MAX_EMBEDDED_PROFILES = 8;
const MAX_EMBEDDED_SUMMARY_CHARS = 1_000;

export function renderEmbeddedSummaryText(summaries: readonly ForgeSubagentProfileSummary[]): string | undefined {
	if (summaries.length === 0) return undefined;
	const visible = summaries.slice(0, MAX_EMBEDDED_PROFILES);
	const lines = ["Enabled subagent profiles:"];
	for (const profile of visible) {
		lines.push(`- ${embeddedProfileLine(profile)}`);
	}
	if (summaries.length > visible.length) {
		lines.push(`- ... and ${summaries.length - visible.length} more enabled profile${summaries.length - visible.length === 1 ? "" : "s"} (forge_subagent_profiles lists all)`);
	}
	const text = lines.join("\n");
	return text.length <= MAX_EMBEDDED_SUMMARY_CHARS
		? text
		: `${text.slice(0, Math.max(0, MAX_EMBEDDED_SUMMARY_CHARS - 3))}...`;
}

function embeddedProfileLine(profile: ForgeSubagentProfileSummary): string {
	const label = profile.name ? `${profile.id} — ${compact(profile.name)}` : profile.id;
	const target = `${profile.model.provider}/${profile.model.id} · thinking ${profile.thinkingLevel} · stack ${profile.promptStack ?? "none"}`;
	const execution = `backend ${profile.backend.id} · ${profile.timeout.milliseconds}ms · unattended model/thinking overrides ${profile.allowAgentModelOverrides ? "allowed" : "off"}`;
	if (profile.status === "ready") return `${label}: ${target}; ${execution}`;
	const reason = profile.diagnostics.find((diagnostic) => diagnostic.level === "error")?.message ?? "profile resolution failed";
	return `${label}: ${target}; ${execution} (unavailable: ${compact(reason)})`;
}
