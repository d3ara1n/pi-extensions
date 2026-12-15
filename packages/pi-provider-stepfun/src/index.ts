/**
 * pi-provider-stepfun
 *
 * Registers two StepFun (阶跃星辰) providers covering both billing channels,
 * each an independent complete pi-ai `Provider` (the canonical form for
 * extensions that own discovery and stored credentials), both delegating
 * streaming to pi's built-in Responses and Chat Completions transports:
 *
 *  - `stepfun`       — pay-as-you-go  (api.stepfun.com/v1)
 *  - `stepfun-plan`  — Step Plan      (api.stepfun.com/step_plan/v1)
 *
 * Authentication is pi-ai's standard `envApiKeyAuth`: a stored `/login`
 * credential owns the channel; the ambient `STEP_API_KEY` /
 * `STEP_PLAN_API_KEY` env vars are consulted only when nothing is stored.
 * An unconfigured channel resolves to undefined, so model refresh silently
 * skips it instead of reporting an error.
 *
 * Each channel refreshes its own catalog (`GET <base>/models`) when the
 * persisted snapshot is stale (4-hour window, matching pi's built-in
 * remote catalog); `pi update --models` forces an immediate refresh.
 * The catalog's `supported_protocols` selects the inference API per model.
 *
 * Chat Completions compat for the original models was verified against the live API
 * (see ../../../PROVIDER.md):
 *  - `system` and `developer` roles both accepted
 *  - reasoning via standard `reasoning_effort` (low/medium/high)
 *  - Chat Completions documents `max_tokens` for output limits
 *  - thinking echoed in both `reasoning` and `reasoning_content` (transport
 *    auto-dedupes via its reasoningFields list)
 *  - streaming carries usage on every chunk
 *  - tool calls use standard OpenAI shape; streamed arguments arrive whole
 *  - context overflow returns OpenAI-style `context_length_exceeded` (HTTP 400)
 *  - step-router-v1 emits an `[Advisor consultation]` planning block in `content`;
 *    its tool_calls are otherwise standard OpenAI shape
 *
 * On pay-as-you-go, `/v1/models` protocol declarations matched live streaming
 * requests: Step 5, Preview, 3.7 Flash, GUI and Router accepted Responses;
 * 3.5 Flash, 2603 and 1o Turbo Vision rejected it and accepted Chat Completions.
 * Step 5 also passed a two-turn tool call through pi's Responses transport.
 * Step Plan reuses this offline protocol preset; its own catalog overrides it.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	envApiKeyAuth,
	type Model,
	type OpenAICompletionsCompat,
	type OpenAIResponsesCompat,
	type Provider,
	type ProviderStreamOptions,
	type RefreshModelsContext,
	type ThinkingLevelMap,
} from "@earendil-works/pi-ai";
import { stream, streamSimple } from "@earendil-works/pi-ai/compat";
import { registerUsage } from "./usage.ts";

type ChatApi = "openai-completions" | "openai-responses";
type ChatModel = Model<ChatApi>;
type ChannelId = "stepfun" | "stepfun-plan";

const REFRESH_TIMEOUT_MS = 10_000;
/** Freshness window matching pi's built-in remote catalog (4 hours). */
const REFRESH_INTERVAL_MS = 4 * 60 * 60 * 1000;

const STANDARD_BASE = "https://api.stepfun.com/v1";
const PLAN_BASE = "https://api.stepfun.com/step_plan/v1";

// ── Types ─────────────────────────────────────────────────────────────────

interface ModelMeta {
	name: string;
	contextWindow: number;
	maxTokens: number;
	reasoning: boolean;
	input: ("text" | "image")[];
	completionsCompat?: Partial<OpenAICompletionsCompat>;
	thinkingLevelMap?: ThinkingLevelMap;
}

/**
 * Default compat. StepFun follows the OpenAI Chat Completions contract closely,
 * with explicit output-limit field selection:
 *  - supportsDeveloperRole: both `system` and `developer` are accepted
 *  - supportsReasoningEffort: emit standard `reasoning_effort`
 *  - maxTokensField: StepFun documents `max_tokens`, not `max_completion_tokens`
 * No thinkingFormat is set — the default branch sends OpenAI-style
 * reasoning_effort, and the transport reads `reasoning`/`reasoning_content`
 * generically regardless of format.
 */
const COMPLETIONS_COMPAT: OpenAICompletionsCompat = {
	supportsDeveloperRole: true,
	supportsReasoningEffort: true,
	maxTokensField: "max_tokens",
};

// StepFun documents system messages and automatic caching on Responses,
// rather than the OpenAI-specific prompt-cache request parameters.
const RESPONSES_COMPAT: OpenAIResponsesCompat = {
	supportsDeveloperRole: false,
	promptCacheKeyMode: "disabled",
	supportsLongCacheRetention: false,
};

// Keep pi's extra thinking levels within StepFun's documented low/medium/high set.
const THINKING_LEVELS: ThinkingLevelMap = {
	minimal: "low",
	low: "low",
	medium: "medium",
	high: "high",
	xhigh: "high",
	max: "high",
};

// Shared across both channels
const SHARED_MODELS: Record<string, ModelMeta> = {
	"step-5": {
		name: "Step 5",
		contextWindow: 1_000_000,
		maxTokens: 65_536,
		reasoning: true,
		input: ["text", "image"],
		thinkingLevelMap: { ...THINKING_LEVELS, xhigh: "xhigh", max: "max" },
	},
	"step-5-preview": {
		name: "Step 5 Preview",
		contextWindow: 1_000_000,
		maxTokens: 65_536,
		reasoning: true,
		input: ["text", "image"],
		completionsCompat: { supportsDeveloperRole: false },
	},
	"step-3.7-flash": {
		name: "Step 3.7 Flash",
		contextWindow: 262_144,
		maxTokens: 16_384,
		reasoning: true,
		input: ["text", "image"],
	},
	"step-3.5-flash": {
		name: "Step 3.5 Flash",
		contextWindow: 262_144,
		maxTokens: 16_384,
		reasoning: true,
		input: ["text"],
	},
	// Agent/Coding-optimized snapshot of step-3.5-flash (faster, lower token use).
	"step-3.5-flash-2603": {
		name: "Step 3.5 Flash 2603",
		contextWindow: 262_144,
		maxTokens: 16_384,
		reasoning: true,
		input: ["text"],
		thinkingLevelMap: { ...THINKING_LEVELS, medium: "low" },
	},
	"step-router-v1": {
		name: "Step Router V1",
		contextWindow: 262_144,
		maxTokens: 16_384,
		reasoning: true,
		input: ["text"],
	},
};

// Pay-as-you-go channel only
const STANDARD_ONLY: Record<string, ModelMeta> = {
	"step-1o-turbo-vision": {
		name: "Step 1o Turbo Vision",
		contextWindow: 32_768,
		maxTokens: 8_192,
		reasoning: false,
		input: ["text", "image"],
	},
	"step-gui": {
		name: "Step GUI",
		contextWindow: 262_144,
		maxTokens: 16_384,
		reasoning: true,
		input: ["text", "image"],
	},
};

// StepFun bills in CNY; like other CN providers in this repo, cost is left at 0
// and official pricing is documented in the README.
const COST_ZERO = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } as const;

// ── Model config builder ──────────────────────────────────────────────────

const RESPONSES_PRESET = new Set([
	"step-5",
	"step-5-preview",
	"step-3.7-flash",
	"step-gui",
	"step-router-v1",
]);

function presetApi(id: string): ChatApi {
	return RESPONSES_PRESET.has(id) ? "openai-responses" : "openai-completions";
}

function modelWire(api: ChatApi, id: string, reasoning: boolean) {
	const known = SHARED_MODELS[id];
	const levels = known?.thinkingLevelMap ?? THINKING_LEVELS;
	if (api === "openai-responses") {
		return {
			api: "openai-responses" as const,
			compat: RESPONSES_COMPAT,
			// Pi would otherwise send effort "none", which StepFun does not list.
			thinkingLevelMap: reasoning ? { ...levels, off: null } : undefined,
		};
	}
	return {
		api: "openai-completions" as const,
		compat: { ...COMPLETIONS_COMPAT, ...known?.completionsCompat },
		thinkingLevelMap: reasoning ? levels : undefined,
	};
}

function buildModels(
	providerId: ChannelId,
	baseUrl: string,
	...maps: Record<string, ModelMeta>[]
): ChatModel[] {
	const merged: Record<string, ModelMeta> = Object.assign({}, ...maps);
	return Object.entries(merged).map(([id, m]) => ({
		id,
		provider: providerId,
		baseUrl,
		name: m.name,
		reasoning: m.reasoning,
		input: m.input,
		cost: COST_ZERO,
		contextWindow: m.contextWindow,
		maxTokens: m.maxTokens,
		...modelWire(presetApi(id), id, m.reasoning),
	}));
}

// ── Remote catalog ────────────────────────────────────────────────────────

/** `GET <base>/models` catalog entry. Protocol names follow StepFun's wire format. */
interface RemoteModel {
	id: string;
	name?: string;
	model_type?: string | null;
	supported_protocols?: string[] | null;
	context_length?: number | null;
	context_window?: number | null;
	max_output_length?: number | null;
	max_output?: number | null;
	input_modalities?: string[];
	output_modalities?: string[];
}

const DEFAULT_CONTEXT_WINDOW = 262_144;
const DEFAULT_MAX_TOKENS = 16_384;

/** Resolve a text-chat transport, or omit entries with no supported chat protocol. */
function catalogApi(model: RemoteModel): ChatApi | undefined {
	const output = model.output_modalities;
	if (Array.isArray(output) && !output.includes("text")) return undefined;
	const protocols = model.supported_protocols;
	if (Array.isArray(protocols)) {
		if (protocols.includes("responses")) return "openai-responses";
		if (protocols.includes("chat")) return "openai-completions";
		return undefined;
	}
	// Some audio and search services in the live catalog omit protocols.
	if (/^(?:step(?:-audio|audio|-asr|-tts|-1o-audio)(?:[-.]|$)|dr-search-api$|search-image$)/.test(model.id)) {
		return undefined;
	}
	if (model.model_type && model.model_type !== "大语言模型") return undefined;
	return presetApi(model.id);
}

function remoteToChatModel(
	model: RemoteModel,
	api: ChatApi,
	knownById: Map<string, ChatModel>,
	providerId: ChannelId,
	baseUrl: string,
): ChatModel {
	const known = knownById.get(model.id);
	const ctx = [model.context_length, model.context_window].find(
		(v) => typeof v === "number" && v > 0,
	);
	const out = [model.max_output_length, model.max_output].find(
		(v) => typeof v === "number" && v > 0,
	);
	const reasoning = known?.reasoning ?? true;
	return {
		id: model.id,
		provider: providerId,
		baseUrl,
		name: model.name || known?.name || model.id,
		reasoning,
		input: (model.input_modalities ?? known?.input ?? ["text"]).filter(
			(m) => m === "text" || m === "image",
		) as ("text" | "image")[],
		cost: COST_ZERO,
		contextWindow: ctx ?? known?.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
		maxTokens: out ?? known?.maxTokens ?? DEFAULT_MAX_TOKENS,
		...modelWire(api, model.id, reasoning),
	};
}

/**
 * Whether a persisted entry is one of this channel's chat models. Entries
 * written before the complete-provider rewrite (no provider/api stamps)
 * fail this check and are dropped by the restore phase.
 */
function isOwnChatModel(raw: unknown, providerId: string): raw is ChatModel {
	if (!raw || typeof raw !== "object") return false;
	const m = raw as Record<string, unknown>;
	return (
		m.provider === providerId &&
		(m.api === "openai-completions" || m.api === "openai-responses") &&
		(m.type === undefined || m.type === "chat") &&
		typeof m.id === "string" &&
		m.id !== ""
	);
}

async function fetchRemoteCatalog(
	modelsUrl: string,
	providerId: string,
	apiKeyEnv: string,
	signal: AbortSignal,
	apiKey: string | undefined,
): Promise<RemoteModel[]> {
	if (!apiKey) throw new Error(`${apiKeyEnv} is not configured for ${providerId}`);
	const controller = new AbortController();
	const onAbort = () => controller.abort();
	const timer = setTimeout(() => controller.abort(), REFRESH_TIMEOUT_MS);
	if (signal.aborted) controller.abort();
	else signal.addEventListener("abort", onAbort, { once: true });
	try {
		const response = await fetch(modelsUrl, {
			headers: { Authorization: `Bearer ${apiKey}` },
			signal: controller.signal,
		});
		if (!response.ok) {
			throw new Error(`StepFun ${modelsUrl} returned HTTP ${response.status}`);
		}
		const body = (await response.json()) as { data?: RemoteModel[] };
		if (!Array.isArray(body?.data)) {
			throw new Error(`StepFun ${modelsUrl} returned an unexpected response shape`);
		}
		return body.data;
	} finally {
		clearTimeout(timer);
		signal.removeEventListener("abort", onAbort);
	}
}

// ── Channel provider factory ──────────────────────────────────────────────

interface ChannelOptions {
	id: ChannelId;
	name: string;
	baseUrl: string;
	apiKeyEnv: string;
	baseline: ChatModel[];
}

/**
 * One provider per billing channel, each with its own registration, auth,
 * credential env var, base URL, and catalog state. The refresh contract
 * follows pi-ai's dynamic providers:
 *
 * - Restore phase (both passes): reinstall the persisted snapshot when
 *   present; a snapshot with no readable entries is dropped (`persist:
 *   null`) so this pass refetches instead of idling out the window.
 * - Network phase: skip the fetch while the snapshot is younger than
 *   `REFRESH_INTERVAL_MS` unless `force` (e.g. `pi update --models`);
 *   otherwise fetch, persist a snapshot for offline startups, and replace
 *   the live list. On failure throw — pi keeps the previous list and
 *   reports the failed provider.
 */
function makeChannelProvider(channel: ChannelOptions): Provider<ChatApi> {
	let dynamicModels: readonly ChatModel[] | undefined;
	const modelsUrl = `${channel.baseUrl}/models`;
	const knownById = new Map(channel.baseline.map((m) => [m.id, m]));

	const provider: Provider<ChatApi> = {
		id: channel.id,
		name: channel.name,
		baseUrl: channel.baseUrl,
		// Standard pi-ai auth: a stored (/login) credential wins; otherwise
		// the ambient env var; unconfigured resolves to undefined so refresh
		// skips this channel silently.
		auth: { apiKey: envApiKeyAuth(`${channel.name} API key`, [channel.apiKeyEnv]) },
		getModels: () => dynamicModels ?? channel.baseline,
		refreshModels: async (context: RefreshModelsContext) => {
			const stored = context.stored;
			// The last live catalog's API choice takes precedence over the preset.
			const restored = (stored?.models ?? [])
				.filter((m) => isOwnChatModel(m, channel.id))
				.map((m) => ({ ...m, ...modelWire(m.api, m.id, m.reasoning) }));
			const usable = restored.length > 0;
			if (
				stored &&
				!(await context.publish({ update: () => {
					dynamicModels = usable ? restored : channel.baseline;
				} }))
			) {
				return;
			}
			if (stored?.models.length && !usable) {
				// Pre-rewrite snapshot shape: nothing readable — drop it so this
				// pass refetches instead of idling out the freshness window.
				if (!(await context.publish({ persist: null }))) return;
			}
			if (!context.allowNetwork || context.signal.aborted) return;
			if (
				!context.force &&
				usable &&
				typeof stored?.checkedAt === "number" &&
				Date.now() - stored.checkedAt < REFRESH_INTERVAL_MS
			) {
				return;
			}

			const apiKey = context.credential?.type === "api_key" ? context.credential.key : undefined;
			const remote = await fetchRemoteCatalog(modelsUrl, channel.id, channel.apiKeyEnv, context.signal, apiKey);
			if (context.signal.aborted) return;

			const models = remote.flatMap((m) => {
				const api = catalogApi(m);
				return api ? [remoteToChatModel(m, api, knownById, channel.id, channel.baseUrl)] : [];
			});
			if (models.length === 0) {
				// A chat-empty catalog is almost certainly an API anomaly; rejecting
				// it lets pi keep the previous list instead of registering nothing.
				throw new Error(`StepFun ${modelsUrl} returned no chat models`);
			}

			await context.publish({
				persist: { models, checkedAt: Date.now() },
				update: () => {
					dynamicModels = models;
				},
			});
		},
		stream: (model, context, options) => stream(model, context, options as ProviderStreamOptions),
		streamSimple: (model, context, options) => streamSimple(model, context, options),
	};
	return provider;
}

// ── Entry point ───────────────────────────────────────────────────────────

export default function (pi: ExtensionAPI) {
	const standard: ChannelOptions = {
		id: "stepfun",
		name: "StepFun",
		baseUrl: STANDARD_BASE,
		apiKeyEnv: "STEP_API_KEY",
		baseline: buildModels("stepfun", STANDARD_BASE, SHARED_MODELS, STANDARD_ONLY),
	};
	const plan: ChannelOptions = {
		id: "stepfun-plan",
		name: "StepFun (Step Plan)",
		baseUrl: PLAN_BASE,
		apiKeyEnv: "STEP_PLAN_API_KEY",
		baseline: buildModels("stepfun-plan", PLAN_BASE, SHARED_MODELS),
	};
	pi.registerProvider(makeChannelProvider(standard));
	pi.registerProvider(makeChannelProvider(plan));
	registerUsage(pi, standard, plan);
}
