# pi-forge-subagents (optional)

Optional subagent integration for [pi-forge](https://github.com/MacroSony/pi-forge).
Discovers the active main `pi-forge` host through the versioned
`@zihanw/pi-forge/subagent` host port and owns subagent execution and config.

This package uses intentional public contracts only (the host port, settings UI contribution port, and local command-contribution entry) — resource
selectors, prompt-compilation access facts, and backend facts in; immutable
preparation artifacts out. It never imports main-package internals.

## Compatibility and release validation

Version 0.6.0 requires **Forge ^0.6.0** and **pi-subagent-runtime ^0.1.0-beta.6**.
Upgrade both extensions together. Tools marked `tools.scriptOnly` are withheld
from delegated subagents, with a warning; older Forge versions ignore the field.
On Pi 0.99+, codemode scripts must read returned object fields instead of
parsing strings. Direct calls still display text.

Pi SDK packages and TypeBox are optional wildcard host peers, not bundled
runtime dependencies. Development pins are Pi **1.11.0** and TypeBox **1.3.27**.
The packed real-host/real-child gate also runs against Pi **0.87.0** and
**1.0.4** with TypeBox **1.3.7**, and Pi **1.5.0**, **1.7.0**, **1.8.0** and **1.10.0** with TypeBox **1.3.27**. These are tested combinations, not a claim that every Pi
release is supported. Built-in in-process execution requires Pi's ModelRuntime
and authenticated preparation APIs; peers alone do not certify an older host.

`tools.initial` is honored by both the Forge compiler and runtime plan
validation: omitted retains legacy selection, `[]` means no default tools,
and allow/deny plus request access still constrain execution. Published
Subagents 0.5.3 ignored `initial` in validation; upgrade both the optional
package and runtime to use these features. `/forge subagent` uses the published
Forge command-contribution port, not an unreleased main branch.

For CLI `plan/run`, put `--backend` before the task. Use `--` before task text
containing literal flags; internal task whitespace and quotes are preserved,
not interpreted by a shell. Legacy `/forge-agent` shares this parser.

### Reproducible packed gate

`npm run check:packed` installs this tarball against exact published Forge and
runtime dependency floors, with normal peer resolution. It fails rather than
skipping when a required artifact is unavailable. For pre-publication tests:

```sh
PI_SUBAGENT_RUNTIME_PACKAGE=/absolute/path/runtime.tgz npm run check:packed
PI_TEST_VERSION=0.87.0 TYPEBOX_TEST_VERSION=1.3.7 \
  PI_SUBAGENT_RUNTIME_PACKAGE=/absolute/path/runtime.tgz npm run check:packed
```

`PI_FORGE_PACKAGE` can select an explicit Forge tarball/spec; `PI_FORGE_ROOT`
is a separate opt-in local-checkout probe, never the default release gate.
The test uses an isolated HOME/agent directory, real SDK parent and child
sessions plus the real Forge compiler, and an offline synthetic provider.
It checks `initial: [read]` / `[]`, target-relative reads, complete retained
history, cleanup-failure usage in foreground/background, cancellation after a
billed turn, pending inspection without credit, one-time collection,
and JSONL reload. An additional real-session fixture checks idle completion
wakes, busy steering/tool ordering, human/per-run opt-outs, read-only pending
usage, complete task IDs, two-model grouping and native/Forge receipt totals.
Hosts with codemode also exercise actual child executions through its wrapper;
older hosts verify direct receipt degradation. The compatibility CI matrix
runs packed consumers on Pi 0.87.0, 1.0.4, 1.5.0, 1.7.0, 1.8.0 and 1.10.0 (TypeBox 1.3.7 for 0.87.0 and 1.0.4, 1.3.27 for the rest), pinning each 1.x host's
own upstream packages to the same version (`PI_TEST_COHERENT_UPSTREAM=1`). These offline fixtures do not
certify live-provider billing or that remote CI has run.

### Nested usage

The final `forge_subagent` tool result preserves the runtime's `response.usage` in
`details.response.usage` and, when request coverage is available, adds the main
Forge public `/subagent` contract at `details.forgeNestedUsage` (schema version
1). The nested receipt includes `requests`, `input`, and `output`; `cacheRead`
and `cacheWrite` are included only when cache coverage is complete. Mixed
coverage omits that pair so the UI can display cache as unknown. A legacy
runtime without request coverage is retained but receives no invented nested
request count. Native Pi usage is recorded only for complete, consistent
token/cost coverage; partial or invalid values are never padded with zeros.

Where native usage goes depends on the host. On Pi 1.8 and later, which give
extensions `pi.appendUsage()`, each child run is recorded once as a `usage`
session entry (`kind: "subagent"`, note `forge_subagent <profile>`) under the
child's own provider/model, so `/session` lists subagent cost per model instead
of in the generic tool bucket. The tool result then carries no top-level
`usage` and says `details.nativeUsage: "session-entry"`. On older hosts, or if
the host rejects the entry, the tool result's top-level `usage` carries it as
before. Either way Pi counts each run once. Tools that read only tool-result
usage, such as pi-usage-extension 0.10.2, do not see usage entries.

On hosts with nested tool events (Pi 0.99+), the optional extension carries
subagent accounting metadata through `parentToolCallId` onto the enclosing
tool result. Thus codemode/recursive wrappers retain `forgeNestedUsage` for
Forge's existing cache panel, while Pi still owns native usage exactly once.
`details.forgeSubagentUsage` contains only versioned accounting metadata, not
the child's prompt or output. Older hosts without nested events keep direct
receipt support. Malformed/conflicting metadata is reported as incomplete,
not silently guessed or repaired by rewriting history.

This mapping requires the dependency floors above. Runtime beta.4 receipts
are handled defensively without invented attribution, but beta.4 is not a
supported release combination. Tests require new coverage and continuation
by default; `FORGE_EXPECT_LEGACY_RUNTIME=1` is only for an explicit legacy probe.

## Surfaces

- `forge_subagent_profiles`: model-callable, no-egress discovery of enabled profiles; short text by default, `verbose: true` for more. A missing default model in the local catalog is reported as unavailable. This does not check credentials, change override permissions, or replace execution preflight.
- `forge_subagent`: model-callable foreground/background delegation, single or batch, with approval or trusted unattended configuration.
- `forge_subagent_task`: status/inbox/result/cancel, metadata-only contexts listing, and retained-context release.
- `/forge subagent help|list|backends|config|plan|run|status|result|cancel|contexts|release`: canonical human command lane
  contributed directly to `/forge` for profile discovery, dry planning, approved execution (foreground or background),
  background task management, and child continuation lifecycle.
  A compatible `/forge-agent` command is also registered directly.
- `/subagent list|plan`: legacy minimal host-port smoke surface (does not execute runtime).

Subagent configuration lives in `.pi/forge/subagents.json` (project) and
`~/.pi/forge/subagents.json` (global). Legacy `config.json.subagents` is accepted
as a read-only fallback with a warning.

In the development source, an omitted `allowAgentInvocationWithoutApproval`
inherits the preceding layer. An explicit boolean overrides it; an explicit
non-boolean value (including `null` or the string `"false"`) instead sets that
layer to `false` and emits a warning. A valid boolean in a higher-priority layer
can still override normally. This field-level fix is not in published 0.5.3.
An unreadable, malformed, or non-object config file is still ignored with a
warning, so an earlier valid layer may remain effective. Untrusted project
settings are ignored, and delegation execution still requires project trust.

Profile keys are scope selectors, not just profile names. Use canonical
`project:<id>` or `global:<id>` keys. A bare key is retained for compatibility
with project profiles only and never grants authority to a same-named global
profile:

```json
{
  "backend": "pi-rpc-readonly",
  "timeoutMs": 120000,
  "allowAgentInvocationWithoutApproval": true,
  "profiles": {
    "global:image-viewer": { "enabled": true },
    "global:reviewer": { "enabled": true },
    "project:fixer": {
      "enabled": true,
      "backend": "pi-bwrap-write"
    }
  }
}
```

### One worker, per-run model and thinking

`allowAgentModelOverrides` is **false by default**. Enable it in trusted global
or project configuration to let unattended model calls supply `model`
(`provider/id`) and/or `thinkingLevel`. It does not enable delegation by itself:
`allowAgentInvocationWithoutApproval` and the profile's `enabled` setting still
apply. A per-profile boolean overrides the effective top-level default:

```json
{
  "allowAgentInvocationWithoutApproval": true,
  "profiles": {
    "global:minimal-worker": {
      "enabled": true,
      "backend": "pi-inprocess",
      "allowAgentModelOverrides": true
    }
  }
}
```

The parent can then call one profile with different settings for independent
children, without creating a separate profile for each model:

```json
{
  "profileId": "global:minimal-worker",
  "model": "openai-codex/gpt-6.1-sol",
  "thinkingLevel": "high",
  "task": "Review the patch without editing files."
}
```

- Omitted fields retain the saved profile defaults. Overrides never rewrite a
  profile. When continuing a retained child, omission preserves that child's
  effective model/thinking instead.
- Thinking values are `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`,
  subject to the selected model's actual support. Unknown/unavailable models or
  unsupported thinking levels fail preflight: no model fallback or silent
  thinking clamp.
- This grant is not a model allowlist: any host-available model supported by the
  configured backend may be selected. It can change cost and which provider
  receives delegated prompt data. It does **not** change backend, tool, cwd,
  trust, or egress-policy boundaries.
- Omitting a config field inherits it; an explicit non-boolean (including null)
  sets that layer's field false with a warning. Existing config-layer precedence
  remains unchanged; malformed whole files are still ignored with a warning.
- Permission is checked again before execution after awaited preparation or
  approval work. A non-default retained model/thinking combination cannot be
  continued unattended once its override permission is revoked. Explicitly
  changing a retained child's model/thinking requires a new child.
- Interactive runs can propose overrides without this unattended grant, but
  still require approval of the exact effective model/thinking plan.
- Both scoped web settings pages and profile rows expose Inherit/Enabled/Disabled;
  `forge_subagent_profiles` shows the effective unattended override permission.

`pi-bwrap-write` is an opt-in Linux backend. Selecting it is the write
authorization: it projects isolated `workspace-write` access, exposes
read/search/edit/write/`bash`, and edits the current git work tree directly.
The approval dialog shows the effective access and read-write mount. Commit or
stash existing work before delegation and review the result with `git diff`.
Combining this backend with `allowAgentInvocationWithoutApproval: true` is an
explicit unattended/YOLO choice: writes proceed without a fresh human prompt.
The backend rejects non-git workspaces by default and protects top-level local
`.git` metadata inside Bubblewrap.

For the first dogfood lane, stored or ambient credentials are projected only
for the selected model for Anthropic, OpenAI, Google Gemini, OpenRouter, and
OpenCode. OAuth-only providers whose child cannot consume Pi's `--api-key`
override remain outside this first lane. Other providers can supply `bubblewrap.env` or `bubblewrap.envForModel` through
the programmatic runtime options until provider coverage is expanded.

`pi-inprocess` is a workspace-write backend that runs the subagent directly in
the host model runtime. It provides the same tool surface as `pi-bwrap-write`,
but with a shared-user boundary: there is **no OS isolation**, so the subagent
runs with your user's permissions instead of inside Bubblewrap. Use it for
profiles that need extension-registered providers, such as OAuth-based or
custom-streaming providers, because those providers are available in the host
process and cannot resolve in fresh-process backends that spawn children with
`--no-extensions`.

When a profile uses an extension-registered provider with
`pi-subprocess-readonly`, `pi-rpc-readonly`, or `pi-bwrap-write`, preparation
fails with a `host.model-not-portable` diagnostic. Switch that profile to a
built-in or `models.json`-declared provider, or route it to `pi-inprocess`.

The web editor exposes separate **Subagents · Project** and **Subagents · Global**
settings pages. Each page edits only the displayed `subagents.json` file, uses
the live Forge profile catalog for its profile picker, and treats empty values
as removal of that scope's override. New entries for missing profiles are
rejected; previously configured missing or legacy entries remain visible so
they can be removed or migrated.

## CLI usage and features

Both `/forge subagent` (canonical) and `/forge-agent` (compatible alias) provide
the human subagent command interface.

### Subcommands

```sh
# Discovery and configuration
/forge subagent help
/forge subagent list
/forge subagent backends
/forge subagent config

# Read-only per-model consumption; no task ID needed
/forge-agent usage                 # recorded subagent usage across this session
/forge-agent usage --branch        # only the current branch
/forge-agent usage <task-id>        # optional detail shortcut
/forge subagent usage [task-id] [--branch]

# Dry planning (validates full delegated request without provider transport)
/forge subagent plan <profile> [--backend <id>] [--model <provider/id>] [--thinking <level>] [--cwd <path>] [--keep-context] [--continue <id>] [--] <task>

# Execution (requires interactive human approval)
/forge subagent run <profile> [--backend <id>] [--model <provider/id>] [--thinking <level>] [--cwd <path>] [--keep-context] [--continue <id>] [--background] [--] <task>

# Background task management
/forge subagent status [id]
/forge subagent result <id>
/forge subagent cancel <id>

# In-process session continuation release
/forge subagent contexts
/forge subagent release <context-or-task-id>
```

### Options

- `--backend <id>`, `--backend=<id>`: Select an execution backend before the task.
- `--cwd <path>`, `--cwd=<path>`: Specify the target working directory for the subagent run. Quoted paths with spaces (e.g. `--cwd "/path with spaces/project"`) are fully supported.
- `--model <provider/id>` / `--thinking <level>`: Per-run overrides; CLI execution still always requires human approval.
- `--keep-context`: Retain the child session in memory after a successful turn for subsequent continuation turns.
- `--continue <id>`, `--continue=<id>`: Continue a previously retained in-process child session. Specifying `--continue` automatically implies context retention (`keepContext: true`).
- `--background`: Launch the subagent in the background after explicit interactive human approval (`run` only; rejected for `plan`).
- `--`: Delimiter marking the beginning of the task text. Preserves literal flags, whitespace, and quotes without shell interpretation.

Model tools expose the same options as `model`, `thinkingLevel`, `cwd`, `keepContext`, `continueId`, and
`background` on `forge_subagent`. `forge_subagent` also accepts a per-run
`timeoutMs` (1000–3600000): omitted uses the profile's configured timeout. It
needs no extra opt-in; the configured timeout stays the default. A child
retained with `keepContext` keeps the timeout of its first run: omit `timeoutMs`
when continuing (a different value is rejected; start a new child instead).
Timeouts are a best-effort host abort; a timed-out result starts with an
explicit "Subagent timed out after N ms" line, in both the foreground result and
`forge_subagent_task` `result`. Partial output follows only when the backend
returned some; the built-in runtime currently returns usage but no text on a
timeout. Background model calls also accept
`notifyOnComplete: false` to opt one run out of completion notifications
(they are only sent when the human enabled the opt-in); `true` cannot override
the human master switch. Foreground calls never notify.
Use `forge_subagent_task` with `action`
`status` / `result` / `cancel` and a task `id` (batches: see [below](#batches-inbox-and-structured-results)), `contexts` for retained-context metadata,
or `release` and a context or finished background-task `id`. These are new tool schemas: install the matching runtime + optional
artifacts and restart/reload the test host before trying them. Published beta.4
runtime rejects context retention explicitly rather than pretending to resume.

### Cleanup failures

Generation teardown makes up to three immediate `runtime.dispose()` attempts
with a runtime that owns backend cleanup. Recovered backend failures stop
retrying; a persistent or unrecoverable lifecycle failure is logged. This is
bounded best-effort cleanup, not a promise that every resource is released;
there is no background retry service. Child requests with validated receipts
remain billable even when cleanup fails.

### In-process continuation lifecycle

- **Backend restriction**: In-process child session continuation (`--keep-context`, `--continue`, and `release`) is supported only on the `pi-inprocess` backend. `pi-bwrap-write` and fresh-process backends do not support session continuation.
- **Parent lifetime**: Continuation handles are stored in the host parent process memory and are strictly private to the owning parent session. They do not survive host session reloads, session switches/forks that create a new session, or process restarts. Navigating branches within the same session does not clone the child: a handle still refers to one serialized conversation. Context handles and continuation are session-wide: explicitly continuing a child from another branch shares its prior history. Branches are not a confidentiality boundary. The background `result` branch gate prevents accidental output/usage collection on the wrong branch; it is not an ACL against explicit continuation.
- **Full context, no automatic summary**: Retained children disable automatic compaction in memory; if context limits are reached, start a new child instead of silently replacing history with a summary. Model/thinking/tool/profile/system changes require a new child.
- **Explicit release**: Use `/forge subagent contexts` to discover retained handles, then `/forge subagent release <context-or-task-id>`. Listing/release are owner-session controls, not result collection: they do not return transcript/output or claim usage, and can be used from another branch. Release preserves uncollected task output and its one-time usage receipt. Running task release rejects rather than silently cancelling; busy/prepared retained contexts must become idle first.
- **Short, opaque handles**: Public task IDs use `t-<short namespace>-<counter>` and context IDs use `c-<short namespace>-<counter>`. They are generated by the host, not guessed or synthesized by the model. A task has the same ID from plan/launch through status and final response. Core runtime UUIDs and fingerprints remain internal/audit data, not values the model must copy. Fresh adapter instances use fresh namespaces so stale pre-reload handles are not recycled into new tasks. These handles are not authorization tokens and do not survive reload/restart.


### Target working directory (`--cwd`)

- **Interactive verification**: In CLI runs, the target working directory is displayed and bound to the interactive human approval dialog before execution.
- **External unattended access**: When subagents are invoked in unattended mode (`allowAgentInvocationWithoutApproval: true`), targeting an external directory must be the parent cwd or lie inside a directory listed in `allowedWorkingDirectories` in the trusted parent `.pi/forge/subagents.json`.
- **Allowlist precedence**: Project `allowedWorkingDirectories` replaces the global list; `[]` revokes external targets. Relative project paths are resolved from the parent cwd, global paths from the global Forge config directory. Each entry (and the parent cwd) covers itself and all of its subdirectories, matched by canonical realpath on path-segment boundaries, so a symlink that points outside an allowed root is not covered. Filesystem roots such as `/` are ignored with a warning.
- **Isolation**: Subagent runs targeting an external working directory use parent Forge profiles and delegation authorization; target directory `.pi/forge/` profiles, local extensions, skills and context files are **not** auto-loaded by the child. Native SDK project settings may still be read from the target; these do not grant additional Forge delegation permissions.

### Background tasks and usage accounting

- **Approval before launch**: Background tasks use the same approval policy as foreground runs. CLI execution always asks; model tools may use explicitly trusted unattended configuration.
- **Completion notification**: Opt-in (off by default). When the human enables `notifyOnComplete`, eligible background tasks send one notification. A short custom message names completed/failed task IDs and asks the parent to collect results. It is not an assistant result or a user instruction, and does not contain usage. It contains task output only for `delivery: "report"` with the separate `allowReportDelivery` opt-in.
- **Non-claiming inspection**: `/forge subagent result <id>` reads results with `claimUsage=false`. Human inspection never steals token or cost accounting from subsequent model-directed tool collection.
- **Result ownership**: Model-tool collection uses `forge_subagent_task` (`action: "result"`, `id: <runId>`), is allowed only on the launch branch or its descendant, and credits the Forge receipt once per task. Repeated reads return output without another receipt.
- **When native usage is credited**: On Pi 1.8+, a background run's native usage is recorded as a usage entry in the parent session as soon as the task ends (completed, failed, cancelled or timed out), whether or not its result is ever collected; collection then attaches no native usage. This covers tasks launched by the model tool and by `/forge subagent run --background`, and foreground `/forge subagent run` records its run the same way. When the parent session shuts down (exit, `/new`, `/resume`, `/reload`), running children are cancelled first and their usage is recorded in that session before it closes; a run that ends after that is not written into another session. On older hosts, native usage is credited only through model tool-result collection, as before, and human-run foreground commands record none. Usage entries are saved with the session file, and Pi creates that file only once the session has a user or assistant message: a session that only ran `/forge subagent run` and was then closed keeps no record. After `/resume` of the same session file, the reopened view can miss entries written during the shutdown drain until the file is opened again; the file itself is complete.
- **No duplicate ledger**: Each run's native usage is credited once, either as a usage entry or on one tool result. Usage commands read persisted receipts instead of writing another native usage entry.

### Quick per-model usage

`/forge-agent usage` (also `/forge subagent usage`) needs **no task ID**. It
shows recorded subagent usage across the current session file's branches by
provider/model: request count, input/output, cache reads/writes and estimated
cost. Use `--branch` for the current branch only. In the TUI, select a task and
press Enter for detail; an explicit task ID remains an optional shortcut.
Only subagent receipts are included; other tools, main-model requests and
summaries are not charged to a child. Use Pi's `/session` for its native totals.

Model labels identify the selected execution model recorded by the runtime,
**not a claim about an automatic provider's physical route**. Coverage gaps
remain `unknown` or explicitly labelled known subtotals. Requests are never
inferred from tool-call counts, and estimates are not provider bills.

Running and completed-but-uncollected tasks appear separately from recorded
totals. Reading the command, its completions, or CLI `result` does not collect
usage or start a model. Background snapshots obey the launch-branch gate:
whole-session recorded totals do not unlock another branch's uncollected
output or usage. No other session files are scanned. Recorded receipts remain
readable after reopening the session; live task and
continuation handles still expire on reload/restart. Historical direct
receipts can be classified when evidence exists; old wrapped receipts lacking
model details are not retroactively assigned to a guessed model.

### Task cards and read-only views

Subagent cards show the selected model and thinking level as soon as the exact
plan is prepared, including while a foreground child is still running and when
a background child is launched. They use a saved execution snapshot, not a
later lookup of mutable profile defaults. Before selection, explicit choices
are only requested values; old records without metadata remain unknown.

The compact card prioritizes task, status, model/thinking and available usage.
Long model-facing launch instructions and approval audit text are retained for
the model and expanded details rather than filling the collapsed card. Brief
risk indicators remain visible. A background launch is labelled as a *started*
event, not a forever-running status after session reload. Duration comes from
the child's report, not launcher latency; no speculative live cost counter.

`/forge-agent status` without an ID opens a task selector. Up/Down chooses a
task, Enter opens read-only details, and Esc returns/closes. Usage has the same
navigation; PgUp/PgDn scroll longer reports. Reading never collects usage,
starts a model, cancels a task or releases a context. IDs remain in details
and completion for users who want them, not something to memorize.

The new views use a read-only custom component and share a dialog gate with
subagent approvals: a view reports busy instead of replacing an outstanding
approval. Headless commands retain plain text. Task titles are bounded and
shown only where the existing launch-branch visibility allows; same-parent
status metadata does not waive result access checks.

### Completion notification policy

The human master switch is `notifyOnComplete` in global or trusted-project
`subagents.json` (and the scoped Web settings pages). Default: **false**
(opt-in), so upgrading keeps the previous polling-only behavior. Existing
configuration precedence applies; an explicit invalid boolean is false with a
warning. To enable completion notifications:

```json
{ "notifyOnComplete": true }
```

For one background model call, use `notifyOnComplete: false`. The effective
human switch must be on both at launch and delivery; an agent's `true` cannot
turn it on, and enabling it later does not revive opted-out tasks. This setting
does not authorize delegation, another model, or external actions.

- Busy parent: queue a custom steering message at Pi's tool-batch boundary.
- Idle parent: trigger one parent turn per coalesced completion batch. **This
  can issue a model request**; disable notifications if that is unwanted.
- Recheck the current parent session, launch branch/descendant, trust and
  applicable delegation grants before submission. Invalid context/revoked
  permission is suppressed, not replayed when the user returns.
- Coalesce same-tick completions; no token-by-token/progress steering spam.
  Notification does not collect the task or claim its usage.
- `delivery` chooses what is sent, within these same limits; see
  [Delivery](#delivery).
- Cancel, collection, shutdown and disposal remove pending notifications.
  Pi's public `sendMessage` has no per-message acknowledgement or retraction:
  once submitted, queue processing belongs to Pi. The extension does not clear
  the user's unrelated steering queue or retry a failed submission.

### Cancellation semantics

- **Foreground**: Respects the turn abort signal (`ctx.signal` / Ctrl+C / abort).
- **Background**: Continues running across parent conversation turns; cancel explicitly with `/forge subagent cancel <id>` or let it terminate automatically on parent session shutdown.

## Batches, inbox and structured results

[中文](#批量信箱与结构化结果)

### Batch launch

Pass `tasks` (1–32 items) instead of `task` to launch several background
children in one call:

```json
{
  "profileId": "global:reviewer",
  "title": "Patch review",
  "delivery": "batch",
  "tasks": [
    { "title": "API", "task": "Review the API changes." },
    { "title": "Tests", "task": "Review the tests.", "timeoutMs": 600000 }
  ]
}
```

- A batch may specify `profileId` per item instead of at the top. An item missing both fails without launching. Single calls still require `profileId`. Other top-level fields are shared
  defaults; an item can override `profileId`, `model`, `thinkingLevel`,
  `timeoutMs`, `cwd` and `keepContext`. `title` at the top names the batch.
- `continueId` goes on items only. Such an item ignores the shared model,
  thinking, timeout and cwd; two items cannot continue the same child.
- A batch always runs in the background; `background: false` is an error.
- Each item gets the same checks and approval as a single run. Interactive
  approvals appear one at a time, in order. A rejected or failed item does not
  stop the others, so check every row's `status`.
- There is no queue or retry. A parent session holds at most 32 background
  tasks, including finished ones not yet collected; launches over that fail.

### Inbox and collection

`forge_subagent_task`:

| Call | Effect |
| --- | --- |
| `action: "inbox"`, optional `batchId` | List running and finished-but-uncollected tasks. Read-only. |
| `action: "result"`, `id` | Collect one task. |
| `action: "result"`, `ids` | Collect 1–32 unique tasks. An unreadable ID becomes an `unavailable` row; the others are still collected. |
| `action: "result"`, `batchId` | Collect the batch's finished, uncollected tasks. Running ones are listed in `pending`. |

Give exactly one of `id`, `ids` or `batchId`. Running tasks are never collected.
Inbox and collection work only on the launch branch or its descendants. Usage
is credited once, however a task is collected. `cancel` takes one task `id`.

### Delivery

`delivery` applies to background runs. Everything except `silent` needs the
human `notifyOnComplete` setting (default off).

| Value | Message to the parent |
| --- | --- |
| `silent` | None. |
| `notify` (default) | Task ID and status. |
| `report` | The child's complete output, if `allowReportDelivery` is also on; otherwise same as `notify`. |
| `batch` (`tasks` only) | One notice with IDs and statuses after the whole batch has finished. |

```json
{ "notifyOnComplete": true, "allowReportDelivery": true }
```

- Both settings are human opt-ins in `subagents.json` or the Web settings pages,
  checked at launch and again at delivery. `notifyOnComplete: false` on a call
  always wins over `delivery`. Cancelled tasks send nothing.
- Any message can start a model request when the parent is idle.
- A report is marked as untrusted data, not instructions. Reports are never cut:
  output over 8,000 encoded characters, output that would take one message over
  24,000, and partial, empty or failed results fall back to the ID/status notice.
- `delivered: true` means the report appeared on this branch (not just queued), not that the output was read,
  checked or collected. If usage was also recorded when the task ended
  (Pi 1.8+), the task leaves the inbox and `batchId` collection, and may be
  evicted when space is needed; until then `result` with its `id` still works.
  Otherwise it stays listed until collected.

### Structured results for scripts

**Breaking for scripts:** codemode scripts used to receive a text string from
these three tools. They now receive an object, so string handling such as
`result.includes(...)` or a regex for the task ID must change to field access.
The text the model sees in direct calls is still text.

```js
// Launch; returns without waiting for the children
const batch = await tools.forge_subagent({ profileId: "global:reviewer", tasks });
text({ batchId: batch.batchId, notLaunched: batch.tasks.filter((t) => !t.id) });

// In a later script, with the batchId from above
const got = await tools.forge_subagent_task({ action: "result", batchId });
for (const t of got.tasks) text(t.output ?? t.error ?? t.status);
if (got.pending) text({ pending: got.pending });
```

| Tool | Object |
| --- | --- |
| `forge_subagent`, one task | `{ status, profileId, id?, output?, partial?, error?, continuationId?, warnings?, … }`; `id` only for a background launch |
| `forge_subagent`, `tasks` | `{ batchId, tasks: [{ status, profileId?, id?, title?, error?, … }] }`; launch state in input order, no output |
| `forge_subagent_task` | `{ action, tasks: [{ id, status, collected, output?, error?, … }], batchId?, pending?, contexts?, released?, status?, error? }`; top-level `status: "failed"` means the whole call failed |
| `forge_subagent_profiles` | `{ status, approvalMode, approvalUiAvailable, invocationToolAvailable, defaults?, configWarnings, profiles }`; complete regardless of `verbose` |

A failed run usually returns `status` and `error` rather than throwing; invalid
argument combinations for `forge_subagent` throw.

### Older hosts and lifetime

- Structured results need a host that supports tool `outputSchema` (Pi 0.99+).
  Older hosts ignore it and keep the text and `details`.
- Before Pi 1.8, usage is credited only on collection, so a delivered report
  still needs one `result` call.
- Batches add no permission: project trust, enabled profiles, approval, model
  override and working-directory rules apply to every item.
- Batch and task IDs and uncollected output live in memory only. Exit, `/new`,
  `/resume` and `/reload` cancel running tasks and discard them. Aborting the
  launching call does not cancel tasks already launched.

## 批量、信箱与结构化结果

[English](#batches-inbox-and-structured-results)

### 批量启动

用 `tasks`（1–32 项）代替 `task`，一次启动多个后台子代理：

```json
{
  "profileId": "global:reviewer",
  "title": "补丁审查",
  "delivery": "batch",
  "tasks": [
    { "title": "API", "task": "审查 API 改动。" },
    { "title": "测试", "task": "审查测试。", "timeoutMs": 600000 }
  ]
}
```

- 批量时每项可单独指定 `profileId`，不必重复传顶层默认值。两处都没指定的项不会启动，单任务仍必填。其他顶层字段是共用默认值；每项可覆盖 `profileId`、
  `model`、`thinkingLevel`、`timeoutMs`、`cwd` 和 `keepContext`。顶层 `title` 是整批的名称。
- `continueId` 只能写在单项里。这样的项不使用共用的模型、思考等级、超时和目录；
  两项不能续接同一个子代理。
- 批量任务总在后台运行；传 `background: false` 会报错。
- 每项的检查和审批与单次运行相同。交互审批按顺序逐个弹出。某项被拒或失败不影响其他项，
  所以要逐行检查 `status`。
- 不排队，也不重试。一个父会话最多保留 32 个后台任务，已完成但未领取的也算在内；超出的启动会失败。

### 信箱与领取

`forge_subagent_task`：

| 调用 | 作用 |
| --- | --- |
| `action: "inbox"`，可加 `batchId` | 列出运行中和已完成未领取的任务，只读。 |
| `action: "result"`，`id` | 领取一个任务。 |
| `action: "result"`，`ids` | 领取 1–32 个不重复的任务。读不到的 ID 返回 `unavailable` 行，其他照常领取。 |
| `action: "result"`，`batchId` | 领取该批中已完成、未领取的任务，运行中的列在 `pending`。 |

`id`、`ids`、`batchId` 必须且只能给一个。运行中的任务不会被领取。信箱和领取只在启动时的分支或其后代上可用。
无论怎样领取，用量只计一次。`cancel` 每次接受一个任务 `id`。

### 自动回报

`delivery` 用于后台运行。除 `silent` 外，都需要用户开启 `notifyOnComplete`（默认关闭）。

| 值 | 发给父会话的消息 |
| --- | --- |
| `silent` | 不发。 |
| `notify`（默认） | 任务 ID 和状态。 |
| `report` | 同时开启 `allowReportDelivery` 时发送子代理的完整输出，否则与 `notify` 相同。 |
| `batch`（仅限 `tasks`） | 整批结束后发一条通知，含各任务 ID 和状态。 |

```json
{ "notifyOnComplete": true, "allowReportDelivery": true }
```

- 两个开关都由用户在 `subagents.json` 或 Web 设置页中开启，启动时和发送时各检查一次。
  调用中的 `notifyOnComplete: false` 始终优先于 `delivery`。已取消的任务不发消息。
- 父会话空闲时，任何一条消息都可能触发一次模型请求。
- 报告会标明是不可信数据，不是指令。报告不会被截断：编码后超过 8,000 字符、会使单条消息超过
  24,000 字符，或结果不完整、为空、失败时，改发 ID 和状态通知。
- `delivered: true` 表示当前分支历史里已有报告（仅排队不算），不表示输出已被阅读、核实或领取。如果任务结束时用量也已记录
  （Pi 1.8+），该任务会从信箱和 `batchId` 领取中移除，空间不足时可能被清理；清理前仍可用 `id` 调用
  `result` 读取。否则它会一直列出，直到被领取。

### 脚本拿到的结构化结果

**脚本需要修改：** codemode 脚本以前从这三个工具拿到的是文本字符串，升级后拿到的是对象。
`result.includes(...)`、用正则提取任务 ID 等字符串处理都要改成读取字段。模型直接调用时看到的仍是文本。

```js
// 启动；不等子代理完成就返回
const batch = await tools.forge_subagent({ profileId: "global:reviewer", tasks });
text({ batchId: batch.batchId, notLaunched: batch.tasks.filter((t) => !t.id) });

// 在之后的脚本中，使用上面得到的 batchId
const got = await tools.forge_subagent_task({ action: "result", batchId });
for (const t of got.tasks) text(t.output ?? t.error ?? t.status);
if (got.pending) text({ pending: got.pending });
```

| 工具 | 对象 |
| --- | --- |
| `forge_subagent` 单任务 | `{ status, profileId, id?, output?, partial?, error?, continuationId?, warnings?, … }`；只有后台启动才有 `id` |
| `forge_subagent` 传 `tasks` | `{ batchId, tasks: [{ status, profileId?, id?, title?, error?, … }] }`；按输入顺序给出启动状态，不含输出 |
| `forge_subagent_task` | `{ action, tasks: [{ id, status, collected, output?, error?, … }], batchId?, pending?, contexts?, released?, status?, error? }`；顶层 `status: "failed"` 表示整个调用失败 |
| `forge_subagent_profiles` | `{ status, approvalMode, approvalUiAvailable, invocationToolAvailable, defaults?, configWarnings, profiles }`；内容始终完整，与 `verbose` 无关 |

运行失败通常返回 `status` 和 `error`，不抛异常；`forge_subagent` 的参数组合无效时会抛异常。

### 旧宿主与生命周期

- 结构化结果需要宿主支持工具 `outputSchema`（Pi 0.99+）。更旧的宿主会忽略它，仍使用文本和 `details`。
- Pi 1.8 之前，用量只在领取时计入，所以已回报的任务仍需调用一次 `result`。
- 批量不增加任何权限：项目信任、已启用的 profile、审批、模型覆盖和工作目录规则对每一项都生效。
- 批次 ID、任务 ID 和未领取的输出只保存在内存中。退出、`/new`、`/resume` 和 `/reload` 会取消运行中的任务并丢弃这些内容。
  中止启动调用不会取消已经启动的任务。

## Development

```sh
npm install
npm run verify
```
