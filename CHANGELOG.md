# Changelog

## Unreleased

## 0.6.0 - 2026-12-24

- Upgrade with Forge 0.6.0 and Runtime 0.1.0-beta.6 or compatible versions. Forge and Subagents now agree on withholding `tools.scriptOnly` tools from delegated tasks, with a warning. Previous Forge versions ignore this restriction.
- Pin development SDKs to Pi 1.11.0 and retain 1.10.0 in the compatibility matrix.

- Discovery flags profiles whose default model is absent from the host catalog, before a launch is attempted. No provider requests, credentials check or implicit fallback.

- Batches may specify `profileId` solely on individual tasks. Missing profiles fail per item; no implicit first-profile fallback. A failed row without a profile omits `profileId`.

- **Breaking for scripts:** `forge_subagent`, `forge_subagent_task` and `forge_subagent_profiles` now declare structured output. Codemode scripts that used to receive a text string receive an object; replace string parsing with field access. The model-facing result of a direct call is still text. Hosts without `outputSchema` support (before Pi 0.99) keep the text and `details`.
- `forge_subagent` accepts `tasks` (1–32) to launch a background batch in one call, with shared defaults, per-item overrides and a `batchId`. Every item keeps the normal permission checks and approval, and one failed item does not stop the others. There is no queue or retry. Single runs and items also accept a `title`.
- `forge_subagent_task` adds `inbox`, which lists running and uncollected tasks, and `result` accepts `ids` or `batchId` to collect several finished tasks at once. Usage is still credited once per task.
- Background runs accept `delivery`: `silent`, `notify` (default), `report` or `batch`. All but `silent` need the human `notifyOnComplete` opt-in. `report` puts the child's complete, size-limited output into the parent conversation as untrusted data and also needs the new human setting `allowReportDelivery` (default off); otherwise it sends the ID/status notice.
- `forge_subagent_profiles` returns shorter text by default; `verbose: true` restores full descriptions, setting sources and permission notes.

## 0.5.7 - 2026-12-12

- On Pi 1.8 and later, record each subagent run's native usage with `pi.appendUsage()` as a `usage` session entry under the child's own provider/model (`kind: "subagent"`, note `forge_subagent <profile>`). `/session` now lists subagent cost per model instead of lumping it into "Tools/summaries". The tool result no longer carries top-level `usage` on these hosts (it says `details.nativeUsage: "session-entry"`), so Pi still counts each run once. Older hosts, and hosts that reject the entry, keep the tool-result usage path unchanged. Forge nested receipts (`forgeNestedUsage`, `/forge-agent usage`) are unchanged.
- On Pi 1.8 and later, credit a background run's native usage when the task ends instead of at first result collection. Runs that finished, failed, timed out or were cancelled but were never collected used to lose their usage; now they are counted. On parent-session shutdown (exit, `/new`, `/resume`, `/reload`), running children are drained before the task table is cleared, so their cancelled-run usage lands in the closing session; a run that ends after that is not written into another session.
- On Pi 1.8 and later, `/forge subagent run` (foreground and `--background`) also records its child's usage. Previously human-run subagents were never counted in Pi's totals.
- If the host reports an error after writing a usage entry (a session listener threw, possibly after appending entries of its own), the entry is found in the session and the run is not counted a second time on the tool result. A foreground `/forge subagent run` whose usage could not be recorded shows a warning.
- Support Pi 1.7 through 1.10: development SDKs move to Pi 1.10.0, the packed real-host/real-child gate adds Pi 1.7.0 and 1.8.0, and the package requires Forge ^0.5.14 (Pi 1.10 peers).
- Tools that read only tool-result usage, such as pi-usage-extension 0.10.2, no longer see subagent usage on Pi 1.8+ until they read usage entries.

## 0.5.6 - 2026-11-21

- Support Pi 1.6. Development SDKs move from Pi 1.0.2 to 1.6.0, and the packed real-host/real-child gate adds Pi 1.5.0 next to 0.87.0 and 1.0.4. The read-only task view copies Pi 1.6's read-only `render()` lines before appending to them.
- Require Forge ^0.5.13 (Pi 1.6 peers). Forge before 0.5.11 imports TypeBox from `@earendil-works/pi-ai`, which Pi 1.5 removed, so direct SDK consumers failed to load it; 0.5.12 still declares Pi peers below 1.6.
- Add a per-run `timeoutMs` (1000–3600000 ms) to `forge_subagent`, so the agent can give a long job more time or a quick check less, without editing the profile. Omitted keeps the profile's configured timeout, and it needs no extra opt-in. A child retained with `keepContext` keeps its first run's timeout: continuations reuse it when `timeoutMs` is omitted and reject a different value (runtime beta.5 binds continuations to the whole execution intent, limits included). Approval summaries show the sealed plan timeout, and profile discovery says the configured value is a default.
- A timed-out run now says so: the foreground result and `forge_subagent_task` `result` start with "Subagent timed out after N ms (best-effort host abort); any output shown is partial". Previously a timeout could look like an empty or normal answer. Runtime beta.5 returns usage but no partial text on a timeout.
- Unattended target working directories now include subdirectories: the parent cwd and each `allowedWorkingDirectories` entry cover themselves and everything beneath them, so new folders inside an allowed project or workspace no longer need separate entries. Matching uses canonical realpaths on path-segment boundaries (`/a/foo` does not cover `/a/foobar`; a symlink pointing outside a root resolves outside it). Preparation, post-approval recheck and background completion-notification gating share the same rule. Filesystem-root entries such as `/` are ignored with a warning. A subdirectory is never a wider bubblewrap workspace than its root.

## 0.5.5 - 2026-10-10

- Add `/forge-agent usage [task-id] [--branch]` and canonical `/forge subagent usage` for read-only subagent request/token/cache/estimated-cost totals by selected execution model. No ID is required: the default covers recorded receipts in the current session file across branches; `--branch` narrows it. Keep running and completed/uncollected tasks separate and retain live result branch gates. Command inspection never claims usage or starts inference; unknown historical/partial coverage is not guessed.
- Show prepared execution model/thinking in shared foreground/background task cards, including genuinely running calls without a final response. Save optional display metadata instead of re-reading mutable profile defaults; preserve unknown legacy fields. Compact cards hide model-facing launch plumbing and verbose approval audits, retain concise risk indicators and short previews, and keep full details on expansion.
- Add read-only keyboard task selection to no-ID usage/status views, with plain headless output and dialog ownership shared with approvals. Selecting or closing a view does not execute, collect, cancel or release a child; full handles remain optional detail shortcuts.
- Preserve subagent receipt metadata through codemode and recursive tool wrappers using Pi's nested tool events. Restore the existing Forge nested-cache receipt on the enclosing result without changing native usage, content, structured content or errors; retain complete task handles and dedupe per invocation rather than per continuation.
- Add opt-in background completion notifications (human `notifyOnComplete`, **off by default**, so default behavior is unchanged). When enabled, eligible background tasks send one short completion/failed custom notification: steering at a busy parent's next tool boundary, or an idle parent wake (which can issue a model request). Settings/UI and a model-tool per-run opt-out; the effective human switch always wins. Notification does not collect results or usage. Recheck ownership/branch/trust/grants before SDK submission; cancel/collection/disposal clear pending notifications. Already submitted messages follow Pi's queue lifecycle and cannot be selectively retracted through its public API.
- Redesign collapsed subagent cards (foreground, background launch, status/result/cancel lists): a status line with semantic color and collection state plus adjacent child-reported duration/cost and context marker; a one-line, terminal-width-aware task title (CJK/emoji safe, no bold); a profile/model/thinking line with the model emphasized and the thinking level in the theme's thinking color. Multi-task lists separate cards with one blank line. Failed outputs are wrapped in full, duplicate diagnostics are shown once in their own severity color, the shared-user notice is dimmed, and results that credit no new usage say so. Expanded views keep the full audit details. Display only: tool content, details, usage receipts and gates are unchanged.
- Render background completion notifications as a short human summary (`◆ Background subagent finished · ✓ t-… completed`) via `registerMessageRenderer`; expanding shows the original text. The model-facing message content is unchanged; the new display-only `details` field is not sent to the model.

## 0.5.4 - 2026-10-05

- Reject non-string web-editor enum submissions instead of coercing arrays into valid choices and accidentally deleting a scoped override.
- Add default-off `allowAgentModelOverrides` at top-level and per profile, permitting unattended per-run `model` and `thinkingLevel` overrides without rewriting profiles. Recheck authorization after preparation and before execution; reject unavailable models/unsupported thinking without fallback or clamping. Retained children keep their effective model/thinking and recheck the grant on every continuation. Surface the setting in scoped web editors and profile discovery.
- Add CLI `--model` / `--thinking` with validation and completions, while retaining mandatory interactive approval for CLI runs. Approval shows the actual effective thinking level.
- Replace model-facing task/continuation UUIDs with short adapter-local handles, keep one task ID across preparation/start/result, and translate core IDs privately for continuation and report cleanup. Reload instances receive a fresh short namespace.
- Add `forge_subagent_task action: contexts` and `/forge subagent contexts` to list retained metadata without output/usage; expose live continuation IDs in task status. Release by context ID or finished background task ID works across branches without claiming or discarding the result/usage. Running tasks are not implicitly cancelled. Result collection keeps its original branch-ownership restriction.

- Require published Forge ^0.5.8 and runtime ^0.1.0-beta.5; pin development Pi SDKs to 1.0.2. TypeBox is a wildcard optional host peer with development pin 1.3.27, avoiding duplicate host-module warnings.
- Retry generation backend cleanup at most three times and surface the final failure. This is bounded best-effort cleanup, not unconditional resource release.
- Require continuation and usage coverage in release tests by default. Packed checks use exact published dependency floors, normal peer resolution, isolated HOME/agent directories, and real Forge + parent/child SDK sessions with an offline provider. Cover initial tools, target-relative reads, retained history, foreground/background cleanup-failure and cancellation usage exactly once, pending collection without credit, and JSONL reload on Pi 0.87.0 / 1.0.2.
- CI no longer checks out a moving sibling Forge main; usage integration loads the installed Forge artifact instead of sibling source.

- Set effective `allowAgentInvocationWithoutApproval` to `false` with a warning when explicitly present as a non-boolean value (including `null`, strings `'false'`/`'true'`, numbers, and objects/arrays) at that configuration layer, rather than silently retaining a previous layer's `true`. Omitted `allowAgentInvocationWithoutApproval` continues to inherit across layers.
- Add model-tool `cwd`, `keepContext`, `continueId`, and `background` options plus `forge_subagent_task` status/result/cancel/release. Background results credit native/nested usage once, and only on the launch branch or descendants.

- Add CLI flags `--cwd` (supporting quoted paths), `--keep-context`, `--continue` (with implied context retention), and `--background` (run only) to `/forge subagent` and `/forge-agent`.
- Add background task management subcommands: `status [id]`, `result <id>`, and `cancel <id>`. CLI result inspection uses `claimUsage=false` so human inspection never steals accounting from subsequent model collection, and native usage attribution remains credited solely by tool-result collection with no new CLI ledger.
- Add `release <continueId>` subcommand to explicitly release in-process child continuation sessions. Document continuation constraints: supported only on `pi-inprocess`, private to the owning parent session process lifetime (no reload, restart, new-parent-session, or bwrap continuation).
- Enforce that CLI invocations are always human-approved (`unattended: false` is passed to preparation even when project config allows unattended invocation).
- Document target working directory semantics: interactive CLI mode prompts human approval for the target directory; external unattended invocation requires explicit matching entries in `allowedWorkingDirectories` from trusted parent config; target profiles/extensions are not auto-loaded.
- Clarify cancellation semantics: foreground runs respect abort signals, while background tasks persist across parent turns until explicitly cancelled via `cancel <id>` or drained on parent session shutdown.
- Update packed smoke test `scripts/check-packed-install.mjs` to check for `/capability` instead of `/instruction` in sync with current main naming.
- Map complete subagent runtime usage to native Pi tool usage and the main Forge public `/subagent` nested-usage v1 receipt. Runtime response usage remains preserved in details; incomplete, mixed, legacy, or invalid coverage is reported without fabricated zeros or partial native fields. This requires the compatible development Forge/runtime pair; published runtime beta.4 degrades gracefully without native/nested attribution when coverage is unavailable.
- Contribute the canonical `/forge subagent` command lane to `/forge` via `contributeForgeCommand` while keeping `/forge-agent` compatible and preserving the legacy `/subagent` smoke helper.
- Add `list` subcommand to `/forge subagent` and `/forge-agent` listing only enabled configured profiles (execution still revalidates eligibility) with scoped IDs and descriptions with no LLM inference.
- Tighten CLI parsing: reject extra arguments and unknown options; place `--backend` before task text, and use `--` for literal task flags (also on the legacy alias).
- Support `--` task delimiter for `plan` and `run` to permit literal flags in delegated tasks while preserving whitespace and quotes without shell execution.
- Argument completions for subcommands (`help`, `list`, etc.), current profile IDs, `--backend`, and registered backend IDs (including `--backend=` and flags before profile), with session-event context tracking that prevents cwd leakage across session switches.
- Honor `tools.initial` in independent tool negotiation and execution-plan validation, including explicit empty selection, missing names, policy ceilings and access filtering. The plan integrity check remains enforced.
- Exercise the real public Forge prepare → optional plan → inert backend execution path in both cross-package regression and packed-install tests. Both registered read/write tools are otherwise accessible so access filtering cannot hide this regression.
- Runtime beta.5 must be published before final registry lockfile/CI validation and optional 0.5.4 publication; Forge 0.5.8 is the independent published baseline.

## 0.5.3 - 2026-09-03

- Add a `pi-inprocess` backend with the same workspace-write tool surface as
  `pi-bwrap-write`. It runs the session against the host model runtime with a
  shared-user boundary and no OS isolation, so extension-registered providers
  (OAuth, custom streaming, and other model providers registered only in the
  host process) can resolve.
- Reject extension-registered model providers on the fresh-process backends
  (`pi-subprocess-readonly`, `pi-rpc-readonly`, `pi-bwrap-write`) during
  preparation with a `host.model-not-portable` diagnostic. Those backends start
  the child with `--no-extensions`; route affected profiles to `pi-inprocess`
  or use a built-in/`models.json`-declared provider.
- Surface tool-negotiation diagnostics in unattended subagent tool results,
  including `tools.*` codes such as `tools.unmatched-allow` and
  `tools.access-filtered`; warn explicitly when a run executes with zero tools;
  and include the final run status in the empty-output fallback.

## 0.5.2 - 2026-08-30

- Add the opt-in Linux `pi-bwrap-write` backend. Backend registration now owns
  the fixed access/tool preset: selecting this backend projects isolated
  workspace-write access without adding a duplicate configuration field.
- Resolve minimal selected-model provider authentication for Bubblewrap instead
  of inheriting the host environment, and show effective access, mounts, and
  process authority in the approval summary.
- Add a real Bubblewrap integration test covering Forge preparation, the
  backend-owned write preset, sandbox execution, and a direct git-workspace
  edit without provider network dependency.
- Report each backend's actual execution and mount-isolation capabilities in
  `/forge-agent backends` instead of describing every backend as read-only.

## 0.5.1 - 2026-08-23

- Added independent Linux, macOS, and Windows GitHub Actions verification for
  the optional package, including its packed-install smoke against the matching
  pi-forge host checkout. Generated output is pinned to LF across platforms.
- Call-time model override for `forge_subagent`: an optional `model` parameter
  (`provider/id`, parsed and validated) lets the main agent pick the execution
  model per call; resolution order is `model` param over profile default. Same
  policy as the `backend` param — interactive overrides are allowed, unattended
  invocation stays pinned to the profile/configured model and rejects the
  override. The override is carried into the sealed execution plan, and the
  approval summary's existing `Model:` line shows the effective model.
- Restored rich TUI rendering for subagent runs: ported the 0.4-style
  `renderCall`/`renderResult` (pi-tui Container/Markdown) into the current tool,
  adapted to the present details shape — collapsed/expanded states, live
  progress from `details.progress`, the approval receipt, and usage/model stats
  in the expanded result.
- Subagent Settings UI contribution provider: implements the pi-forge
  ui-contribution port (`@zihanw/pi-forge/ui-contribution`) so separate generic
  schema-driven Project and Global settings pages appear in the web editor when
  this package is installed. Each page edits only its raw `subagents.json`
  scope, exposes inherited values explicitly, and selects profile IDs from the
  live Forge catalog. `writeValues` re-validates server-side and preserves
  per-file provenance. The provider registers on session start and disposes on
  session shutdown.
- `/forge-agent config` prints the resolved effective subagent settings with
  sources (backend, timeout, unattended flag, summary flag, and per-profile
  delegation entries), mirroring what the web tab writes.

### Fixed

- Reworked Subagent Settings around explicit raw configuration scopes: trusted projects receive separate Project and Global pages with the exact target file shown, nullable top-level values use Inherit instead of materializing effective defaults, and writes replace only the selected scope's profile table while preserving unrelated keys. The profile key is now selected from the live Forge host catalog rather than typed manually; new missing, cross-scope, or ambiguous duplicate selectors are rejected server-side, existing orphan or legacy entries remain removable, and deleting a row now actually removes it from `subagents.json` instead of reappearing after autosave. Malformed files are reported without being overwritten.

## 0.5.0 - 2026-08-21

- Initial optional-package scaffold for Lane 3 of pi-forge 0.5.0.
- `ForgeHostSession`: discover/connect to the active pi-forge host over the
  `/subagent` host port; list profiles and prepare prompts through the port;
  observe host disposal.
- Extension entry point registers `/subagent list | plan` surface.
- Packed-install smoke verified together with the main package (`main + optional`).
- Full `forge_subagent` execution chain: own `subagents.json` config,
  `ForgeHostSession.resolveProfile`, backend preflight + sealing via
  `@zihanw/pi-subagent-runtime`, host compile through the host port, interactive
  approval, and execution. Integration test covers preflight->seal->prepare->execute.
- Lane 3.5 parity:
  - Added `forge_subagent_profiles` discovery tool.
  - Added `/forge-agent backends|plan|run` commands.
  - Added parallel-approval serialization and unattended backend pinning.
  - Added `summaryInToolDescription` config support.
  - Added read-only legacy `config.json.subagents` fallback.
- Lane 4a: the package now owns the 0.4 execution contract locally
  (`src/contract/`, names unchanged): request, preflight, plan, response,
  context budgeting, tool negotiation, and their validators. Portable leaves
  import directly from `@zihanw/pi-subagent-runtime`; host-owned domain shapes
  are structural mirror types; snapshot profile validation narrows to
  structural checks plus content fingerprints (deep schema validation is
  host-owned). Only host-port DTOs (`Forge*` wire types, `ForgeHostClient`,
  wire validators) come from `@zihanw/pi-forge/subagent`. `npm pack` now
  rebuilds via `prepack`.
- Lane 4c: the package now has its own `check:packed` smoke — it packs both
  packages, installs them into a temporary consumer, loads both packed
  extension factories over a shared event bus, and runs discover →
  listProfiles → resolveProfile → prepare → dispose → host-shutdown against a
  fixture workspace, ending with rediscovery failure after disposal.

### Fixed
- Global profile authorization now reports actionable warnings for bare keys
  such as `reviewer`, which authorize only `project:reviewer`; users must write
  `global:reviewer` for a global host profile. Profile discovery uses the same
  strict selector matching, so a bare key is no longer incorrectly treated as
  matching a global profile while still returning an empty catalog.
  Direct `forge_subagent` and runtime preparation failures now include the same
  `global:<id>` correction when that exact misconfiguration is detected.
- The Subagent Settings record editor now routes newly added `global:<id>`
  entries directly to the global `subagents.json`; their explicit scope is no
  longer lost to the trusted-project default write target. Editing also
  migrates an old wrong-file copy, and untrusted contexts cannot write explicit
  project selectors.
- Bare delegation invocations are canonicalized to `project:<id>` at the
  authorization boundary, preventing host effective lookup from falling back
  to a same-named global profile after a project-only bare authorization.

- The host profile snapshot is now structurally validated immediately
  after `resolveProfile()`, before the execution intent or backend preflight
  are built (0.5.x review A3). `prepare` fails fast with `snapshot.*`
  diagnostics on a malformed snapshot; regression test asserts backends are
  never touched in that case. Plan creation keeps its own validation as an
  integrity net.
- Profile-level `backend`/`timeoutMs` provenance is reported correctly.
  `loadForgeSubagentSettings` now tracks which config file each `profiles`
  entry came from (`profilesSource`), and `resolveSubagentProfilePolicy`
  reports that file's scope instead of hardcoding `"project"` — a
  global-configured `global:<id>` profile no longer masquerades as
  project-sourced. Regression test covers per-file provenance.
- Host preparation diagnostics are reported exactly once.
  `toPreparationOutput` no longer aliases the top-level `diagnostics` array onto
  `toolNegotiation.diagnostics`, and `prepare()` no longer re-pushes them before
  plan diagnostics are collected. Regression test asserts no duplicated
  host-preparation diagnostics.
- Align dependency policy with the main `pi-forge` package —
  `@earendil-works/pi-agent-core`, `@earendil-works/pi-ai`, and
  `@earendil-works/pi-tui` are now optional `peerDependencies` (`*`) instead of
  hard `dependencies`, kept as `devDependencies` for local development so the
  extension no longer installs private duplicate copies of Pi packages.
- Serialize disposal of replaced runtime generations in
  `createForgeSubagentRuntime` — teardown of a replaced generation is awaited
  before `prepare`/`execute` use the fresh generation, and disposal errors are
  caught and surfaced instead of becoming unhandled rejections. Regression test
  proves a fresh generation's preflight waits for the replaced generation's
  disposal.

### Changed

- Dev/test Pi SDK pins aligned with the main package at `0.84.2`
  (0.5.x review A4); `pi-coding-agent` no longer lags at `0.83.0`.
- Consume the strengthened `/subagent` host-port DTO types from
  `@zihanw/pi-forge` — `ForgeHostSession.resolveProfile` returns the typed
  `ForgeResolveProfileResponse`, and the runtime preparation path drops its
  `unknown` casts for messages/diagnostics. The only remaining cast is the
  documented snapshot projection at the host boundary.
