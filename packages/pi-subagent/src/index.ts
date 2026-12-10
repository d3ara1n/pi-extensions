/**
 * pi-subagent — Role-based subagent orchestration with TUI rendering.
 *
 * Delegates tasks to specialized pi child processes with:
 * - One shared async run engine (./run.ts): foreground delegation is
 *   background delegation that the tool call blocks on
 * - `subagent_delegate(background: true)` starts a run and returns an id
 *   immediately; `subagent_wait` blocks on ids, `subagent_check` fetches a
 *   one-shot snapshot/result
 * - Real-time progress streaming via TUI (tool calls, turns, elapsed time)
 * - AI-generated one-line summary for compact display (configurable role)
 * - Live activity log (thinking + tool calls) for the TUI, full output on completion
 * - Accurate, concise output for the main model
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { getModelRolesAPI } from "@d3ara1n/pi-model-roles";
import { paletteCommandRegistry } from "@d3ara1n/pi-command-palette-core";
import type { SubagentConfig, SubagentResult, SubagentRole } from "./types.ts";
import { DEFAULT_CONFIG } from "./types.ts";
import { loadSubagentConfig } from "./config.ts";
import { BUILTIN_ROLES } from "./roles.ts";
import { getPiInvocation } from "./spawn.ts";
import {
  AsyncSemaphore,
  completionNoticeText,
  createThrottler,
  describeCurrentActivity,
  deriveRunState,
  formatBudgetNote,
  formatCancelText,
  formatCheckText,
  formatFallbackNote,
  formatRunLine,
  formatTimePart,
  formatUsageFooter,
  freezeFrame,
  hasFailedSubagentResult,
  isFailedResult,
  isTerminalState,
  isWaitTimedOut,
  taskPreview,
} from "./utils.ts";
import { startSubagentRun, type RunHandle } from "./run.ts";
import { RunStore } from "./store.ts";
import { historyDirectory } from "./history.ts";
import {
  availabilityFilePath,
  availabilityMessage,
  isEntryActive,
  loadAvailability,
  parseOffArgs,
  saveAvailability,
  type DisabledEntry,
} from "./availability.ts";
import { serializeInheritedConversation } from "./inheritance.ts";
import { renderDelegateCall, renderDelegateResult } from "./render.ts";
import { createViewPanel, unionViewRuns } from "./view.ts";
import {
  createSteerCallRender,
  renderBackgroundDelegateCall,
  renderBackgroundDelegateResult,
  renderCancelCall,
  renderCancelResult,
  renderCheckCall,
  renderCheckResult,
  renderCompletionNotice,
  renderSteerResult,
  renderWaitCall,
  renderWaitResult,
} from "./render-async.ts";

const BACKGROUND_COMPLETION_MESSAGE_TYPE = "subagent-completion";
const AVAILABILITY_MESSAGE_TYPE = "subagent-availability";

// ── Extension entry ────────────────────────────────────────────────

/** @internal — dependency injection for offline lifecycle tests. */
export interface SubagentDependencies {
  startRun?: typeof startSubagentRun;
  historyDirectory?: typeof historyDirectory;
  availabilityPath?: string;
}

export default function subagentExtension(pi: ExtensionAPI, dependencies: SubagentDependencies = {}) {
  let config: SubagentConfig = DEFAULT_CONFIG;
  let concurrencyGate = new AsyncSemaphore(DEFAULT_CONFIG.maxConcurrency);

  // If spawned as a child by a parent subagent, PI_SUBAGENT_ALLOWED restricts
  // which roles are available. Filter before any tool description sees them.
  const ALLOWLIST: string[] | undefined = (() => {
    const raw = process.env.PI_SUBAGENT_ALLOWED;
    if (!raw) return undefined;
    const list = raw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    return list.length > 0 ? list : undefined;
  })();

  // Nesting depth: 0 in the top-level session, incremented via PI_SUBAGENT_DEPTH
  // for each child. Bounds how deeply subagents may spawn their own subagents.
  const CURRENT_DEPTH: number = (() => {
    const raw = process.env.PI_SUBAGENT_DEPTH;
    const n = raw ? parseInt(raw, 10) : 0;
    return Number.isFinite(n) && n >= 0 ? n : 0;
  })();

  const availableRoles: Record<string, SubagentRole> = {};
  // Merge against the complete built-in set before applying child restrictions.
  // Repeated session_start events must not accumulate overrides.
  function refreshAvailableRoles(): void {
    const roles: Record<string, Partial<SubagentRole>> = Object.assign(
      Object.create(null),
      BUILTIN_ROLES,
    );
    for (const [name, override] of Object.entries(config.agentOverrides)) {
      if (override.disabled !== undefined && typeof override.disabled !== "boolean") {
        delete roles[name];
      } else if (override.disabled) {
        delete roles[name];
      } else {
        roles[name] = { ...roles[name], ...override };
      }
    }

    for (const key of Object.keys(availableRoles)) delete availableRoles[key];
    for (const [name, role] of Object.entries(roles)) {
      if (isValidRole(role) && (!ALLOWLIST || ALLOWLIST.includes(name))) {
        availableRoles[name] = role;
      }
    }
  }

  function isValidRole(role: Partial<SubagentRole>): role is SubagentRole {
    const strings = ["role", "description", "decisionTrigger", "systemPrompt"] as const;
    if (!strings.every((field) => typeof role[field] === "string")) return false;
    const isStringArray = (value: unknown): value is string[] =>
      Array.isArray(value) && value.every((item) => typeof item === "string");
    if (!isStringArray(role.examples)) return false;
    for (const field of ["tools", "excludeTools", "subagentRoles"] as const) {
      if (role[field] !== undefined && !isStringArray(role[field])) return false;
    }
    if (role.tools !== undefined && role.excludeTools !== undefined) return false;
    if (role.fallbackRole !== undefined && typeof role.fallbackRole !== "string") return false;
    for (const field of ["timeout", "maxTurns", "maxCost"] as const) {
      const value = role[field];
      if (value !== undefined && (typeof value !== "number" || !Number.isFinite(value))) return false;
    }
    return true;
  }

  // Terminal bodies live in history; these registries retain metadata and live controls.
  const runStore = new RunStore();
  const backgroundRuns = runStore.background;
  const foregroundRuns = runStore.foreground;
  let sessionGeneration = 0;

  // ── Live-run reaping ─────────────────────────────────────────
  // Every in-flight run (foreground and background alike), removed once
  // settled. session_shutdown aborts whatever is still here so no child
  // process outlives the parent — quit, reload, or session replacement.
  const liveRuns = new Set<RunHandle>();
  function trackRun(run: RunHandle): void {
    liveRuns.add(run);
    void run.promise.then(() => liveRuns.delete(run));
  }

  // Situational availability state file (see availability.ts). Re-read at
  // session start and on every /subagent:avail command so external edits and
  // sibling pi instances are picked up without a reload.
  const availabilityPath = dependencies.availabilityPath ?? availabilityFilePath();

  // ── Situational availability commands ────────────────────────────

  /** "in 5h 12m" / "in 3d" — UI display only; the announcement stays absolute. */
  function formatIn(target: string, now: Date): string {
    const ms = new Date(target).getTime() - now.getTime();
    if (!Number.isFinite(ms) || ms <= 0) return "expired";
    const minutes = Math.floor(ms / 60_000);
    const parts: string[] = [];
    const d = Math.floor(minutes / 1440);
    const h = Math.floor((minutes % 1440) / 60);
    const m = minutes % 60;
    if (d) parts.push(`${d}d`);
    if (h) parts.push(`${h}h`);
    if (m || parts.length === 0) parts.push(`${m}m`);
    return `in ${parts.join(" ")}`;
  }

  function describeEntry(entry: DisabledEntry, now: Date): string {
    const reason = entry.reason ? ` — ${entry.reason}` : "";
    const until = entry.until
      ? ` (until ${entry.until}, ${formatIn(entry.until, now)})`
      : " (until manually re-enabled)";
    return `${reason}${until}`;
  }

  // ── Availability announcement (model-visible, append-only) ───────────

  /** The last availability announcement on the active branch, if any. */
  function lastAnnouncement(ctx: ExtensionContext): string | undefined {
    const entries = ctx.sessionManager?.buildContextEntries() ?? [];
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i];
      if (entry.type !== "custom_message") continue;
      if (entry.customType !== AVAILABILITY_MESSAGE_TYPE) continue;
      return typeof entry.content === "string" ? entry.content : undefined;
    }
    return undefined;
  }

  /**
   * Publish the current availability snapshot as an append-only session
   * message whenever it differs from the last announcement on the active
   * branch. Append-only messages sit at the conversation tail and never
   * break the provider prompt cache; the diff keeps reloads and resumes
   * from stacking duplicates.
   */
  function announceAvailability(pi: ExtensionAPI, ctx: ExtensionContext): void {
    const now = new Date();
    const state = loadAvailability(availabilityPath);
    const offline = Object.values(state.disabled).filter((entry) => isEntryActive(entry, now));
    const last = lastAnnouncement(ctx);
    // An all-online snapshot is news only when it retracts an earlier
    // offline announcement; never open a session with an empty one.
    if (offline.length === 0 && last === undefined) return;
    const text = availabilityMessage(state, now);
    if (text === last) return;
    pi.sendMessage(
      { customType: AVAILABILITY_MESSAGE_TYPE, content: text, display: false },
      { triggerTurn: false },
    );
  }

  async function handleAvailabilityCommand(
    ctx: ExtensionContext,
    name: string,
    args: string,
  ): Promise<void> {
    const trimmed = args.trim();
    const verb = (trimmed.split(/\s+/)[0] || "").toLowerCase();
    const rest = trimmed.slice(verb.length).trim();

    if (!verb) {
      const entry = loadAvailability(availabilityPath).disabled[name];
      const now = new Date();
      if (entry && isEntryActive(entry, now)) {
        ctx.ui.notify(`${name}: OFFLINE${describeEntry(entry, now)}`, "info");
      } else {
        ctx.ui.notify(`${name}: online. Usage: /subagent:avail ${name} off [duration] [reason]`, "info");
      }
      return;
    }

    if (verb === "on") {
      const state = loadAvailability(availabilityPath);
      if (!(name in state.disabled)) {
        ctx.ui.notify(`${name} is already online.`, "info");
        return;
      }
      delete state.disabled[name];
      saveAvailability(availabilityPath, state);
      announceAvailability(pi, ctx);
      ctx.ui.notify(`${name} re-enabled.`, "info");
      return;
    }

    if (verb === "off") {
      const { durationMs, reason } = parseOffArgs(rest);
      const now = new Date();
      const entry: DisabledEntry = {
        reason,
        at: now.toISOString(),
        ...(durationMs !== undefined
          ? { until: new Date(now.getTime() + durationMs).toISOString() }
          : {}),
      };
      const state = loadAvailability(availabilityPath);
      state.disabled[name] = entry;
      saveAvailability(availabilityPath, state);
      announceAvailability(pi, ctx);
      ctx.ui.notify(`${name} disabled${describeEntry(entry, now)}.`, "info");
      return;
    }

    ctx.ui.notify(`Usage: /subagent:avail ${name} on | off [duration] [reason]`, "error");
  }

  /** The single availability command, parameterized by role name. */
  function registerAvailabilityCommand(pi: ExtensionAPI): void {
    pi.registerCommand("subagent:avail", {
      description:
        "Role availability: /subagent:avail [role] [on|off [duration] [reason]] — bare shows the overview",
      getArgumentCompletions: (prefix) => {
        // The completion protocol replaces the ENTIRE argument text with
        // item.value (pi-tui passes the whole argument string as prefix),
        // so second-word items must carry "<role> <verb>" as value while
        // the list shows just the verb.
        const trimmed = prefix.trimStart();
        if (!trimmed.includes(" ")) {
          const items = Object.keys(availableRoles)
            .filter((name) => name.startsWith(trimmed))
            .map((name) => ({
              value: name,
              label: name,
              description:
                name in loadAvailability(availabilityPath).disabled
                  ? "currently OFFLINE"
                  : undefined,
            }));
          return items.length > 0 ? items : null;
        }
        const role = trimmed.slice(0, trimmed.indexOf(" "));
        const lastWord = trimmed.slice(trimmed.lastIndexOf(" ") + 1);
        const items = ["on", "off"]
          .filter((v) => v.startsWith(lastWord))
          .map((v) => ({ value: `${role} ${v}`, label: v }));
        return items.length > 0 ? items : null;
      },
      handler: async (args, ctx) => {
        const trimmed = args.trim();
        if (!trimmed) {
          const state = loadAvailability(availabilityPath);
          const now = new Date();
          const lines: string[] = [];
          for (const [name, entry] of Object.entries(state.disabled)) {
            lines.push(
              isEntryActive(entry, now)
                ? `  ✗ ${name}: OFFLINE${describeEntry(entry, now)}`
                : `  ✓ ${name}: TTL lapsed (lazily cleaned on next write)`,
            );
          }
          if (lines.length === 0) lines.push("  (all roles online)");
          lines.push("", `State file: ${availabilityPath}`);
          ctx.ui.notify(lines.join("\n"), "info");
          return;
        }
        const spaceIdx = trimmed.indexOf(" ");
        const role = spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx);
        const rest = spaceIdx === -1 ? "" : trimmed.slice(spaceIdx + 1).trim();
        if (!(role in availableRoles)) {
          ctx.ui.notify(
            `Unknown role: ${role}. Available: ${Object.keys(availableRoles).join(", ")}`,
            "error",
          );
          return;
        }
        await handleAvailabilityCommand(ctx, role, rest);
      },
    });
  }

  function buildGuidelines(roles: Record<string, SubagentRole>): string[] {
    const entries = Object.entries(roles);
    const exampleLines: string[] = [];
    const decisionLines: string[] = [];

    for (const [name, role] of entries) {
      // Decision flow
      decisionLines.push(`  ${role.decisionTrigger} → subagent_delegate(${name})`);

      // Concrete examples — one line per role with comma-separated examples
      const quotedExamples = role.examples.map((e) => `"${e}"`).join(", ");
      exampleLines.push(`  subagent_delegate(${name}):  ${quotedExamples}`);
    }

    return [
      "WHEN TO DELEGATE — offload substantial work when you only need the result:",
      "",
      "- Delegate ONLY when a task involves significant work (heavy analysis, multi-step investigation, large-scope changes) AND you only care about the conclusion, not intermediate steps. A good test: the task would clutter your context with 3+ turns of raw tool output.",
      "- DO NOT delegate simple tasks — a single read, a one-line edit, a basic grep, or straightforward changes touching 1-2 files. Just do them yourself; spawning a child process costs more than the task.",
      "",
      "DELEGATION CONTEXT MODES:",
      "",
      "- Self-contained (default): when task, context, and files contain everything the child needs, omit inheritConversation. The child receives no parent dialogue.",
      '- Conversation-relative: when the task is intentionally written as a delta against this chat — e.g. "implement the approved approach", "review the requirements above", or "continue from our discussion" — set inheritConversation: true.',
      "- Never send a conversation-relative task without inheritConversation: true. Either enable inheritance or rewrite the task to be self-contained.",
      "- With inheritance enabled, keep task focused on the work to perform; do not duplicate the conversation into context. Use context for additional non-conversation background and files for source material.",
      "- Inherited history may be compacted or truncated. If an older detail is essential and may fall outside the retained history, include it explicitly in task or context.",
      "",
      "AVAILABLE ROLES:",
      ...entries.map(([name, role]) => `  - ${name}: ${role.description}`),
      "",
      "DECISION FLOW (which role for what):",
      "",
      ...decisionLines,
      "",
      "CONCRETE EXAMPLES of good delegation targets:",
      "",
      ...exampleLines,
      "",
      "EXECUTION MODES:",
      "",
      "- Foreground (default): the call blocks until the run finishes and returns the final output directly.",
      "- Parallel: multiple subagent_delegate calls at the same time run concurrently — foreground and background alike, no special flag.",
      "- Background (background: true): non-blocking — returns an id immediately so you can do your own work while the run executes.",
      "",
      "RUN HISTORY:",
      "",
      "- With history enabled, every run's terminal result is saved to ~/.pi/subagent/history/{sessionId}/{toolCallId}.json (toolCallId = the delegate call's id). The record contains the prepared result and FULL raw output, task, activity log, and usage.",
      "",
      "BACKGROUND DELEGATION:",
      "",
      "- Use it only when you have your own work this turn (including an ongoing discussion with the user) while the run executes; otherwise let the call block and return the result directly.",
      "- While a background run is queued or running, continue independent work. When its result is needed and no independent work remains, use subagent_wait, then subagent_check to collect it; if it has already ended, collect it directly. Do not use repeated subagent_check calls as a substitute for waiting.",
      "- Use subagent_steer for a concrete deviation from the delegated task or new information that changes its requirements. A running status or several checks without a result is not evidence of a wrong direction or a stall. Do not ask the child to wrap up or return early merely to avoid waiting.",
      "- Cancel a run you no longer need with subagent_cancel(id) — the child stops and its partial output remains available for subagent_check to collect.",
      "- Background delegation works only in the top-level session.",
    ];
  }

  pi.on("session_start", async (_event, ctx) => {
    sessionGeneration += 1;
    config = loadSubagentConfig(ctx.cwd, ctx.isProjectTrusted?.() ?? true);
    concurrencyGate = new AsyncSemaphore(config.maxConcurrency);
    const sessionId = ctx.sessionManager?.getSessionId();
    runStore.restore(
      config.history.enabled && sessionId ? (dependencies.historyDirectory ?? historyDirectory)(sessionId) : undefined,
      ctx.sessionManager?.getEntries() ?? [],
      (message) => ctx.ui.notify(message, "warning"),
    );

    refreshAvailableRoles();

    registerTools();

    // The availability command is static; registering it here keeps every
    // session-shape concern in one place (registerCommand is idempotent).
    registerAvailabilityCommand(pi);

    // Announce OFFLINE roles once per session (and after /subagent:avail
    // changes). Append-only, diffed against the last announcement so
    // reloads and resumes never stack duplicates.
    announceAvailability(pi, ctx);
  });

  pi.on("tool_result", (event) => {
    if (event.toolName === "subagent_delegate" && hasFailedSubagentResult(event.details)) {
      return { isError: true };
    }
    if (event.toolName === "subagent_wait" && isWaitTimedOut(event.details)) {
      return { isError: true };
    }
  });

  // Fires before the extension runtime is torn down (quit, reload, or
  // session replacement). Aborting funnels through the standard abort path:
  // children get SIGTERM → their own handlers kill grandchildren, aborted
  // runs are audited to history, gates release. Without this, background
  // children would burn tokens as unwaitable orphans after /reload or /new.
  pi.on("session_shutdown", async () => {
    sessionGeneration += 1;
    const runs = [...liveRuns];
    for (const run of runs) run.abort("session shutdown");
    await Promise.all(runs.map((run) => run.promise));
    runStore.evict();
  });

  // The completion notice card — system-notice styling, not the tool-row
  // family, so it never reads as model behavior.
  pi.registerMessageRenderer(BACKGROUND_COMPLETION_MESSAGE_TYPE, renderCompletionNotice);

  function registerTools(): void {
    const guidelines = buildGuidelines(availableRoles);

    pi.registerTool({
      name: "subagent_delegate",
      label: "Delegate to subagent",
      description:
        "Delegate a task to a specialized subagent. By default the call blocks until the run finishes and returns the final output — intermediate tool output stays out of your context. With background: true it returns an id immediately and you collect the result later with subagent_check. Subagents are isolated by default; inheritConversation optionally injects a filtered snapshot of the active parent branch. Direct tool call only — not callable from codemode scripts: it is absent from the script's `tools` object.",
      promptSnippet: "Delegate tasks to specialized subagents",
      promptGuidelines: guidelines,
      // Model-only: subagent runs are heavyweight top-level orchestration. Nested inside a
      // codemode script, a foreground delegate blocks the script for the whole run, and any run
      // still active when the script ends is aborted. The whole subagent lifecycle
      // (delegate/wait/check/steer/cancel) stays in the top-level agent loop.
      exposure: "model-only",

      parameters: Type.Object({
        role: Type.String({ description: "Subagent role to use" }),
        task: Type.String({
          description:
            "The work to do. Without conversation inheritance it must be self-contained, with every requirement or constraint restated here or in `context`; with inheritance it may be a delta against that history. Instructions only — background material belongs in `context`, reference file paths in `files`.",
        }),
        context: Type.Optional(
          Type.String({
            description:
              "Background material for the subagent — prior findings, selected code, file lists; can be long. Delivered as a separate channel from the task. Omit if the task alone is enough.",
          }),
        ),
        files: Type.Optional(
          Type.Array(Type.String(), {
            description:
              'Reference file paths for the subagent to read directly (e.g. ["src/auth.ts", "docs/api.md"]). Injected as @file attachments — content stays out of your context window. Prefer this over pasting file contents into context.',
          }),
        ),
        inheritConversation: Type.Optional(
          Type.Boolean({
            description:
              "Opt in to a text-only, compaction-aware snapshot of the active parent conversation. Omit or false for isolation; true lets task be a delta against inherited history, which may be filtered or truncated.",
          }),
        ),
        background: Type.Optional(
          Type.Boolean({
            description:
              "Return immediately with a run id instead of waiting for the final output. Results are pull-only: when the run ends, a completion notice message is appended to the conversation (visible to you and the user) naming the outcome, but it delivers no result and wakes nothing — collect with subagent_check.",
          }),
        ),
        cwd: Type.Optional(Type.String({ description: "Working directory (defaults to current)" })),
        model: Type.Optional(
          Type.String({
            description:
              "Override the model for this call. Format: 'provider/model-id' (e.g. 'anthropic/claude-sonnet-4'). When set, bypasses the role's configured model — useful for one-off vision tasks or model-specific jobs without creating a permanent role.",
          }),
        ),
      }),

      async execute(_toolCallId, params, signal, onUpdate, ctx) {
        const roleDef = availableRoles[params.role];
        if (!roleDef) {
          return {
            content: [
              {
                type: "text",
                text: `Unknown subagent role: ${params.role}. Available: ${Object.keys(availableRoles).join(", ")}`,
              },
            ],
            details: undefined as any,
          };
        }

        // Guard against bounded subagent nesting. A configured depth of 0 is unlimited.
        if (config.maxDepth > 0 && CURRENT_DEPTH >= config.maxDepth) {
          throw new Error(
            `Cannot delegate: maximum nesting depth (${config.maxDepth}) reached (current depth ${CURRENT_DEPTH}). Return a result to the caller instead of delegating further.`,
          );
        }

        // A subagent process exits when its task finishes, which would orphan any
        // background run it started — background delegation is top-level only.
        if (params.background && CURRENT_DEPTH > 0) {
          throw new Error(
            "Background delegation is only available in the top-level session. Delegate in the foreground instead.",
          );
        }

        const inheritedConversation = params.inheritConversation
          ? serializeInheritedConversation(
              ctx.sessionManager.buildContextEntries(),
              config.inheritance.maxChars,
            )
          : undefined;

        const runGeneration = sessionGeneration;
        const run = (dependencies.startRun ?? startSubagentRun)({
          id: runStore.nextId(),
          toolCallId: _toolCallId,
          role: params.role,
          roleDef,
          task: params.task,
          context: params.context,
          files: params.files,
          inheritConversation: params.inheritConversation === true,
          inheritedConversation: inheritedConversation?.text,
          inheritedConversationTruncated: inheritedConversation?.truncated,
          cwd: params.cwd ?? ctx.cwd,
          depth: CURRENT_DEPTH + 1,
          // Foreground runs die with the tool call; background runs outlive the turn.
          signal: params.background ? undefined : signal,
          modelOverride: params.model,
          config,
          gate: concurrencyGate,
          getRolesApi: getModelRolesAPI,
          getSessionId: () => ctx.sessionManager?.getSessionId(),
          onUsage: (record) => {
            if (runGeneration !== sessionGeneration) return;
            try {
              pi.appendUsage(record);
            } catch (error) {
              ctx.ui.notify(`Could not record ${record.kind} usage: ${error}`, "warning");
            }
          },
          background: params.background === true,
          onHistoryError: (message) => ctx.ui.notify(message, "warning"),
        });
        trackRun(run);
        runStore.add(run, params.background === true);

        // ── Background: return the id immediately; the pipeline keeps running. ──
        if (params.background) {
          void run.promise.then((result) => {
            // Never publish completions from an old session. Within a session
            // every completion appends exactly one notice; check results
            // never suppress or duplicate it.
            if (runGeneration !== sessionGeneration) return;

            const outcome = deriveRunState(result);
            if (!isTerminalState(outcome)) return;
            // Append-only notification, visible to the model and the user:
            // it lands at the conversation tail when the run ends and never
            // breaks the provider prompt cache. Pure notification — the
            // result itself surfaces through subagent_check (model) or
            // /subagent:view (user); the notice never previews it.
            pi.sendMessage(
              {
                customType: BACKGROUND_COMPLETION_MESSAGE_TYPE,
                content: completionNoticeText(run.id, run.role, outcome, result),
                display: true,
                // Structured payload for the notice renderer; the content string
                // stays as the non-TUI fallback (export, print mode).
                details: { id: run.id, role: run.role, outcome, task: run.task },
              },
              { triggerTurn: false },
            );
          });
          return {
            content: [
              { type: "text", text: `Background subagent started — id: ${run.id} (${params.role}).` },
            ],
            details: {
              id: run.id,
              role: params.role,
              task: params.task,
              context: params.context,
              files: params.files,
              inheritConversation: params.inheritConversation === true,
              inheritedConversationChars: inheritedConversation?.text.length,
              inheritedConversationTruncated: inheritedConversation?.truncated,
            },
          };
        }

        // Foreground callers block on the same engine; the store keeps their archive.
        const emit = (results: SubagentResult[], text: string) => {
          onUpdate?.({
            content: [{ type: "text", text }],
            details: { results },
          });
        };
        const progressText = (f: SubagentResult): string =>
          `${params.role}  ${formatTimePart(f) ?? "0s"}  ${f.usage.turns} turn${f.usage.turns !== 1 ? "s" : ""}`;

        let pendingFrame: SubagentResult | undefined;
        const progressThrottle = createThrottler(() => {
          const f = pendingFrame;
          pendingFrame = undefined;
          if (f) emit([f], progressText(f));
        });

        const unsubscribe = run.subscribe(() => {
          if (run.result) return; // the terminal frame is emitted explicitly below
          if (!onUpdate) return;
          pendingFrame = run.snapshot;
          progressThrottle.notify();
        });

        // Emit a queued placeholder only when this call will actually wait.
        if (onUpdate && concurrencyGate.isAtCapacity) {
          emit([run.snapshot], `${params.role}: queued...`);
        }

        try {
          const result = await run.promise;

          // Fallback note: the main model must know the answer came from the
          // fallback model, not the role's primary — on success AND failure.
          // Budget note: budget stops are intentional successes, but the model
          // must know the output is partial.
          const fallbackNote = formatFallbackNote(result);
          const budgetNote = formatBudgetNote(result);

          // Interruptions and crashes preserve their terminal state and partial
          // frame (task, activity, output, usage) in both tool text and TUI.
          if (isFailedResult(result)) {
            const failedText =
              `${params.role}: ${deriveRunState(result)} — ${result.errorMessage || result.stderr || "unknown error"}\n\nPartial output:\n${result.output}` +
              fallbackNote +
              formatUsageFooter(result);
            emit([result], failedText);
            return {
              content: [{ type: "text", text: failedText }],
              details: { results: [result] },
            };
          }

          const finalText = `${params.role}: finished\n\n${result.output}${budgetNote}${fallbackNote}${formatUsageFooter(result)}`;
          emit([result], finalText);
          return {
            content: [{ type: "text", text: finalText }],
            details: { results: [result] },
          };
        } finally {
          // Cancel any trailing throttled onUpdate regardless of how we exited.
          // A stale "still running" progress event fired after the tool returns
          // corrupts framework tool state and crashes the TUI.
          progressThrottle.cancel();
          unsubscribe();
        }
      },

      // TUI rendering lives in ./render.ts (foreground) and ./render-async.ts
      // (background input block) — call row and result view.
      renderCall(args, theme, context) {
        return (args as any).background
          ? renderBackgroundDelegateCall(args, theme, context)
          : renderDelegateCall(args, theme, context);
      },
      renderResult(result, options, theme, context) {
        // The background flag is not part of the result — route on details shape:
        // background results carry BackgroundDelegateDetails (id), foreground ones
        // carry SubagentDetails (mode/results, never an id field).
        const details = result.details as { id?: unknown } | undefined;
        return typeof details?.id === "string"
          ? renderBackgroundDelegateResult(result, options, theme, context)
          : renderDelegateResult(result, options, theme, context);
      },
    });

    pi.registerTool({
      name: "subagent_wait",
      label: "Wait for background subagents",
      description:
        "Wait until all specified background subagent runs end. Omit ids to wait for all current background runs. Returns status and usage for each run; use subagent_check to retrieve results. Cancelling the wait leaves the runs running. Direct tool call only — not callable from codemode scripts: it is absent from the script's `tools` object.",
      promptSnippet: "Wait for background subagents to finish",
      exposure: "model-only",
      parameters: Type.Object({
        ids: Type.Optional(
          Type.Array(Type.String(), {
            minItems: 1,
            description:
              "Run ids returned by background delegate calls. Omit to wait for all current background runs.",
          }),
        ),
        // Timeout is hidden from the tool schema; restore with the timeoutMs expression below.
        // timeout: Type.Optional(
        //   Type.Number({
        //     description: "Max time to wait in seconds. Omit to wait until all specified runs end.",
        //   }),
        // ),
      }),

      async execute(_toolCallId, params, signal, onUpdate, _ctx) {
        const ids = params.ids ? [...new Set(params.ids)] : [...backgroundRuns.keys()];
        if (ids.length === 0) {
          throw new Error(
            "No background runs to wait for — start one with subagent_delegate(background: true) first.",
          );
        }
        const unknown = ids.filter((id) => !backgroundRuns.has(id));
        if (unknown.length > 0) {
          const active = [...backgroundRuns.values()].map((r) => `${r.id} (${r.role})`);
          throw new Error(
            `Unknown subagent id(s): ${unknown.join(", ")}. Active: ${active.length > 0 ? active.join(", ") : "(none)"}.`,
          );
        }
        const runs = ids.map((id) => backgroundRuns.get(id)!);
        // Keep the timeout machinery available while the tool exposes completion-only waiting.
        // const timeoutMs = typeof params.timeout === "number" && params.timeout > 0 ? params.timeout * 1000 : 0;
        const timeoutMs = 0;

        // ── Live mirror: forward combined snapshots into this tool row ──
        const entries = () => runs.map((r) => ({ id: r.id, role: r.role, result: r.snapshot }));
        const emit = () => {
          const counts = { queued: 0, running: 0, finished: 0, failed: 0, aborted: 0, cancelled: 0 };
          for (const r of runs) counts[r.state]++;
          const parts: string[] = [];
          if (counts.running) parts.push(`${counts.running} running`);
          if (counts.queued) parts.push(`${counts.queued} queued`);
          parts.push(`${counts.finished} finished`);
          parts.push(`${counts.failed} failed`);
          if (counts.aborted) parts.push(`${counts.aborted} aborted`);
          if (counts.cancelled) parts.push(`${counts.cancelled} cancelled`);
          onUpdate?.({
            content: [{ type: "text", text: `waiting: ${parts.join(", ")}` }],
            details: { entries: entries() },
          });
        };
        const liveThrottle = createThrottler(emit);
        const unsubscribers = runs.map((r) =>
          r.subscribe(() => {
            if (onUpdate) liveThrottle.notify();
          }),
        );
        // First frame right away so the row shows entries immediately.
        if (onUpdate) emit();

        let timedOut = false;
        let cancelled = false;
        let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
        let onAbort: (() => void) | undefined;
        try {
          await new Promise<void>((resolve, reject) => {
            Promise.all(runs.map((r) => r.promise)).then(() => resolve());
            if (timeoutMs > 0) {
              timeoutHandle = setTimeout(() => {
                timedOut = true;
                reject(new Error("timeout"));
              }, timeoutMs);
            }
            if (signal) {
              onAbort = () => {
                cancelled = true;
                reject(new Error("cancelled"));
              };
              if (signal.aborted) {
                onAbort();
                return;
              }
              signal.addEventListener("abort", onAbort, { once: true });
            }
          });
        } catch (err) {
          if (cancelled) {
            throw new Error(
              "wait was cancelled — the watched subagents keep running. Call wait or check again later.",
            );
          }
          if (!timedOut) throw err; // timeout is handled below via the timedOut flag
        } finally {
          if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
          if (onAbort && signal) signal.removeEventListener("abort", onAbort);
          liveThrottle.cancel();
          for (const u of unsubscribers) u();
        }

        // One roll-call line per run — the same `id (role): state (stats)`
        // shape cancel uses, so the model can map ids to roles and gauge
        // task scale from wait output alone; the output itself stays
        // check's to deliver. Timeout reuses the same lines: live runs carry
        // their so-far usage.
        const perId = () => runs.map((r) => formatRunLine(r.id, r.role, r.snapshot)).join("\n");
        if (timedOut) {
          const unfinished = runs.filter((r) => r.state === "queued" || r.state === "running");
          const text =
            `Timed out after ${Math.round(timeoutMs / 1000)}s — ${unfinished.length} of ${runs.length} subagents not finished. ` +
            `Call wait again later, or check ids individually.\n${perId()}`;
          return {
            content: [{ type: "text", text }],
            details: { entries: entries(), timedOut: true },
          };
        }
        return {
          content: [{ type: "text", text: perId() }],
          details: { entries: entries() },
        };
      },

      renderCall: renderWaitCall,
      renderResult: renderWaitResult,
    });

    pi.registerTool({
      name: "subagent_check",
      label: "Check a background subagent",
      description:
        "Get an instant snapshot of ONE background subagent run: queued / running (with current activity, elapsed/budget, and usage so far) / finished (with the full output and usage) / failed, aborted, or cancelled (with reason, partial output, and usage). Does not wait — use subagent_wait for that. Idempotent: checking a terminal run again re-delivers its result, including after branch navigation or compaction; with history enabled, results also survive reload and reopening the same session. One id per call because results can be large. Direct tool call only — not callable from codemode scripts: it is absent from the script's `tools` object.",
      promptSnippet: "Inspect a background subagent run",
      exposure: "model-only",
      parameters: Type.Object({
        id: Type.String({ description: "Run id returned by a background delegate call" }),
      }),

      async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
        const run = backgroundRuns.get(params.id);
        if (!run) {
          const active = [...backgroundRuns.values()].map((r) => `${r.id} (${r.role})`);
          throw new Error(
            `Unknown subagent id: ${params.id}. Active: ${active.length > 0 ? active.join(", ") : "(none)"}.`,
          );
        }

        try {
          const frame = runStore.read(run);
          const snap = run.result ? frame : freezeFrame(frame);
          return {
            content: [{ type: "text", text: formatCheckText(run.id, run.role, snap) }],
            details: { id: run.id, role: run.role, result: snap },
          };
        } finally {
          runStore.evict(run.id);
        }
      },

      renderCall: renderCheckCall,
      renderResult: renderCheckResult,
    });

    pi.registerTool({
      name: "subagent_steer",
      label: "Steer a running background subagent",
      description:
        "Queue a correction or updated requirement into ONE running background subagent. The message is delivered after the child finishes its current tool batch, before its next LLM call; the run keeps its progress. Only running runs accept steering; queued and terminal runs reject it. Direct tool call only — not callable from codemode scripts: it is absent from the script's `tools` object.",
      promptSnippet: "Send a mid-run correction to a background subagent",
      exposure: "model-only",
      parameters: Type.Object({
        id: Type.String({ description: "Run id returned by a background delegate call" }),
        message: Type.String({
          description: "The concrete correction or updated requirement for the child to follow.",
        }),
      }),

      async execute(_toolCallId, params) {
        const run = backgroundRuns.get(params.id);
        if (!run) {
          const active = [...backgroundRuns.values()].map((r) => `${r.id} (${r.role})`);
          throw new Error(
            `Unknown subagent id: ${params.id}. Active: ${active.length > 0 ? active.join(", ") : "(none)"}.`,
          );
        }
        if (run.state === "queued") {
          throw new Error(
            `${params.id} (${run.role}) is still queued for a concurrency slot — steer once it is running.`,
          );
        }
        if (run.state !== "running") {
          throw new Error(
            `${params.id} (${run.role}) is ${run.state} — only running runs can be steered. subagent_check(${params.id}) returns its result.`,
          );
        }
        run.steer(params.message);
        return {
          content: [
            {
              type: "text",
              text: `Steer queued for ${params.id} (${run.role}) — delivered after its current tool batch.`,
            },
          ],
          details: { id: params.id, role: run.role, message: params.message },
        };
      },

      renderCall: createSteerCallRender((id) => backgroundRuns.get(id)?.role),
      renderResult: renderSteerResult,
    });

    pi.registerTool({
      name: "subagent_cancel",
      label: "Cancel a background subagent",
      description:
        "Cancel ONE background subagent run (queued or running): the child process is killed and the run settles as cancelled (its own stop reason, same family as timeout — partial output kept), NOT as a plain failure. The reason is recorded with the run: whoever reads the partial output later via subagent_check sees why it was stopped. Cancelling does not remove the run — check still returns the partial output. A terminal run cannot be cancelled; check it instead. Direct tool call only — not callable from codemode scripts: it is absent from the script's `tools` object.",
      promptSnippet: "Cancel a background subagent run",
      exposure: "model-only",
      parameters: Type.Object({
        id: Type.String({ description: "Run id returned by a background delegate call" }),
        reason: Type.Optional(
          Type.String({
            description:
              "Why the run is no longer needed (a few words suffice). Recorded with the run — whoever reads the partial output later (via subagent_check or history) sees why it was stopped.",
          }),
        ),
      }),

      async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
        const run = backgroundRuns.get(params.id);
        if (!run) {
          const active = [...backgroundRuns.values()].map((r) => `${r.id} (${r.role})`);
          throw new Error(
            `Unknown subagent id: ${params.id}. Active: ${active.length > 0 ? active.join(", ") : "(none)"}.`,
          );
        }

        // Terminal runs cannot be cancelled — point at check instead.
        if (isTerminalState(run.state)) {
          const what =
            run.state === "finished" ? "its result" : "the stop reason and partial output";
          const text =
            `${params.id} (${run.role}) already ${run.state} — nothing to cancel. ` +
            `subagent_check(${params.id}) returns ${what}.`;
          return {
            content: [{ type: "text", text }],
            details: { id: run.id, role: run.role, result: run.snapshot },
          };
        }

        // Abort, then wait for the terminal frame: SIGTERM → child cleanup →
        // cancelled frame carrying the partial output. Bounded by the kill
        // escalation grace (SIGKILL after 5s), so this await cannot hang.
        // The reason becomes the terminal errorMessage verbatim — check and
        // history readers see it prefixed "cancelled — ...".
        run.abort(params.reason?.trim() || "no longer needed", "cancelled");
        const result = await run.promise;
        return {
          content: [{ type: "text", text: formatCancelText(run.id, run.role, result) }],
          details: { id: run.id, role: run.role, result },
        };
      },

      // Confirmation-only view — the partial output renders only in a check
      // row (layer contract: cancel intervenes, check fetches).
      renderCall: renderCancelCall,
      renderResult: renderCancelResult,
    });
  }

  // The TUI restores old tool rows before session_start on reload. Register
  // static definitions now; session_start replaces them with configured roles.
  registerTools();

  // ── Subagent activity view ─────────────────────────────────────────
  // Shared by the /subagent:view command and the native command-palette
  // entry — both open the same overlay.
  //
  // Listing uses metadata; only the focused run loads its full persisted frame.
  async function openSubagentView(ctx: ExtensionContext): Promise<void> {
    if (ctx.mode !== "tui") {
      ctx.ui.notify("The activity view requires TUI mode. Use subagent_check to read a background result.", "info");
      return;
    }
    const runsProvider = () => unionViewRuns(backgroundRuns.values(), foregroundRuns.values());
    try {
      await ctx.ui.custom(
        (tui, theme, _keybindings, done) =>
          createViewPanel(runsProvider, tui, theme, () => done(undefined), (run) => runStore.view(run)),
        {
          overlay: true,
          overlayOptions: { anchor: "center", width: "90%", maxHeight: "85%" },
        },
      );
    } finally {
      runStore.evict();
    }
  }

  pi.registerCommand("subagent:view", {
    description:
      "Open the subagent activity view (watch runs, steer, browse the session's archive)",
    handler: (_args, ctx) => openSubagentView(ctx),
  });

  // Native command-palette entry — opens the view directly, no editor
  // round-trip, so it works mid-draft.
  paletteCommandRegistry.register({
    id: "subagent:view",
    label: "Subagent: Activity View",
    description: "Watch subagent runs, steer, browse the session's archive",
    run: (_pi, ctx) => openSubagentView(ctx),
  });

  pi.registerCommand("subagent:doctor", {
    description: "Diagnose pi-subagent configuration and dependencies",
    handler: async (_args, ctx) => {
      const lines: string[] = [];
      let allOk = true;

      // 1. pi invocation (informational — resolution is only exercised at delegate time)
      const inv = getPiInvocation(["--version"]);
      lines.push(`[i] pi invocation: ${inv.command} ${inv.args.slice(0, 2).join(" ")}`);

      // 2. pi-model-roles
      try {
        const api = getModelRolesAPI();
        lines.push("[\u2713] pi-model-roles: loaded");

        // 3. config
        try {
          const cfg = loadSubagentConfig(ctx.cwd, ctx.isProjectTrusted?.() ?? true);
          lines.push(
            `[\u2713] config: concurrency=${cfg.maxConcurrency || "∞"} depth=${cfg.maxDepth || "∞"} turns=${cfg.maxTurns || "∞"} cost=$${cfg.maxCost || "∞"} summary=${cfg.summary.enabled ? cfg.summary.role : "off"} history=${cfg.history.enabled}`,
          );
        } catch {
          lines.push("[\u2717] config: failed to load");
          allOk = false;
        }

        // 4. roles (+ fallbackRole + subagentRoles references)
        for (const [name, role] of Object.entries(availableRoles)) {
          try {
            const resolved = await api.resolveRoleAsync(role.role);
            if (resolved.model) {
              // Show the role's configured thinking level, e.g. provider/model:high.
              const thinking = resolved.config.thinking ? `:${resolved.config.thinking}` : "";
              lines.push(
                `[\u2713] role ${name}: \u2192 ${resolved.model.provider}/${resolved.model.id}${thinking}`,
              );
            } else {
              lines.push(`[\u2717] role ${name}: model not resolved (role config: ${role.role})`);
              allOk = false;
            }
          } catch {
            lines.push(`[\u2717] role ${name}: resolution failed`);
            allOk = false;
          }

          // fallbackRole must also resolve to a usable model
          if (role.fallbackRole) {
            try {
              const fb = await api.resolveRoleAsync(role.fallbackRole);
              if (!fb.model) {
                lines.push(
                  `[\u2717] role ${name}: fallbackRole "${role.fallbackRole}" not resolved`,
                );
                allOk = false;
              }
            } catch {
              lines.push(
                `[\u2717] role ${name}: fallbackRole "${role.fallbackRole}" resolution failed`,
              );
              allOk = false;
            }
          }

          // subagentRoles must reference known roles
          if (role.subagentRoles) {
            for (const ref of role.subagentRoles) {
              if (!(ref in availableRoles)) {
                lines.push(`[\u2717] role ${name}: subagentRoles references unknown role "${ref}"`);
                allOk = false;
              }
            }
          }
        }
      } catch {
        lines.push("[\u2717] pi-model-roles: not initialized");
        allOk = false;
      }

      // 5. runtime context
      const allowed = process.env.PI_SUBAGENT_ALLOWED;
      if (allowed) lines.push(`[i] PI_SUBAGENT_ALLOWED: ${allowed}`);
      lines.push(
        `[i] depth: ${CURRENT_DEPTH}/${config.maxDepth || "∞"}  concurrency: ${config.maxConcurrency || "∞"}`,
      );

      const summary = allOk ? "All checks passed" : "Some checks failed";
      ctx.ui.notify(`${summary}\n\n${lines.join("\n")}`, "info");
    },
  });

  pi.registerCommand("subagent:status", {
    description: "List background subagent runs and their current state",
    handler: async (_args, ctx) => {
      if (backgroundRuns.size === 0) {
        ctx.ui.notify("No background runs.", "info");
        return;
      }
      const lines: string[] = [];
      lines.push("Runs:");
      for (const run of backgroundRuns.values()) {
        // Freeze live frames so elapsed-dependent details don't drift in the listing.
        const snap = run.result ? run.snapshot : freezeFrame(run.snapshot);
        let icon: string;
        let detail: string;
        if (run.state === "aborted" || run.state === "cancelled") {
          icon = "\u23F9";
          detail = `${run.state} — ${snap.errorMessage || "no reason recorded"}`;
        } else if (run.state === "failed") {
          icon = "\u2717";
          detail = snap.errorMessage || "unknown error";
        } else if (run.state === "finished") {
          icon = "\u2713";
          detail = snap.summary || taskPreview(snap.output) || "(no output)";
        } else if (run.state === "queued") {
          icon = "\u23F8";
          detail = "queued — waiting for a concurrency slot";
        } else {
          icon = "\u23F3";
          detail = `running — ${describeCurrentActivity(snap)}`;
        }
        lines.push(`${icon} ${run.id} (${run.role}): ${detail}`);
      }
      ctx.ui.notify(lines.join("\n"), "info");
    },
  });

  pi.registerCommand("subagent:cancel", {
    description: "Cancel a background subagent run: /subagent:cancel <id|all> [reason]",
    getArgumentCompletions: (prefix) => {
      const items: Array<{ value: string; label: string; description?: string }> = [];
      for (const run of backgroundRuns.values()) {
        if (run.state === "queued" || run.state === "running") {
          items.push({ value: run.id, label: run.id, description: `${run.role} — ${run.state}` });
        }
      }
      if (items.length > 1) {
        items.push({ value: "all", label: "all", description: "cancel every live run" });
      }
      const filtered = items.filter((i) => i.value.startsWith(prefix));
      return filtered.length > 0 ? filtered : null;
    },
    handler: async (args, ctx) => {
      // First token = target (id | all), the rest = free-text reason. Without
      // a reason the abort reads "cancelled by user"; with one, "cancelled by
      // user: <reason>" — the agent reading the partial output via check sees
      // that the user (not the model) stopped the run, and why.
      const trimmed = args.trim();
      const spaceIdx = trimmed.indexOf(" ");
      const target = spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx);
      const reason = spaceIdx === -1 ? "" : trimmed.slice(spaceIdx + 1).trim();

      if (!target) {
        const live = [...backgroundRuns.values()]
          .filter((r) => r.state === "queued" || r.state === "running")
          .map((r) => `${r.id} (${r.role})`);
        ctx.ui.notify(
          `Usage: /subagent:cancel <id|all> [reason]\nLive runs: ${live.length > 0 ? live.join(", ") : "(none)"}`,
          "info",
        );
        return;
      }

      if (target !== "all" && !backgroundRuns.has(target)) {
        const active = [...backgroundRuns.values()].map((r) => `${r.id} (${r.role})`);
        ctx.ui.notify(
          `Unknown subagent id: ${target}. Active: ${active.length > 0 ? active.join(", ") : "(none)"}.`,
          "error",
        );
        return;
      }

      // "all" targets only live runs; a named id that finished meanwhile is
      // reported as already-terminal instead of cancelled.
      const targets =
        target === "all"
          ? [...backgroundRuns.values()].filter(
              (r) => r.state === "queued" || r.state === "running",
            )
          : [backgroundRuns.get(target)!];
      if (targets.length === 0) {
        ctx.ui.notify("No live background runs to cancel.", "info");
        return;
      }

      const abortReason = reason.trim() ? `user: ${reason.trim()}` : "user";
      const lines: string[] = [];
      for (const run of targets) {
        if (isTerminalState(run.state)) {
          lines.push(`\u2022 ${run.id} (${run.role}) already ${run.state} — nothing to cancel`);
          continue;
        }
        run.abort(abortReason, "cancelled");
        const result = await run.promise;
        lines.push(
          result.usage.turns > 0 || result.output
            ? `✗ ${formatRunLine(run.id, run.role, result)} — partial output kept`
            : `✗ ${formatRunLine(run.id, run.role, result)}`,
        );
      }
      ctx.ui.notify(lines.join("\n"), "info");
    },
  });
}
