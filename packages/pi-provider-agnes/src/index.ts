/**
 * pi-provider-agnes
 *
 * Registers two Agnes AI providers, each an independent complete pi-ai
 * `Provider` (the canonical form for extensions that own discovery and
 * stored credentials):
 *
 * - `agnes`      — pay-as-you-go
 * - `agnes-plan` — Agent Plan (credit-based subscription)
 *
 * Both channels share the same base URL and model specs but keep separate
 * registrations, credentials, and catalog state.
 *
 * Authentication is pi-ai's standard `envApiKeyAuth`: a stored `/login`
 * credential owns the channel; the ambient `AGNES_API_KEY` /
 * `AGNES_PLAN_API_KEY` env vars are consulted only when nothing is stored.
 * An unconfigured channel resolves to undefined, so model refresh silently
 * skips it instead of reporting an error.
 *
 * The model catalog is refreshed from the live API (`GET /v1/models`) when
 * the persisted snapshot is stale (4-hour window, matching pi's built-in
 * remote catalog) and restored from the snapshot on offline startups; `pi
 * update --models` forces an immediate refresh. `supported_endpoint_types`
 * distinguishes System One from OpenAI-family endpoints, but does not
 * distinguish Responses from Chat Completions. Image and video generation
 * entries are excluded by ID prefix; retired chat IDs are not advertised.
 *
 * Live pay-as-you-go checks: 3.0 Flash produced streamed text and a tool
 * call via pi's Responses transport (replay was rate-limited). 3.0 Pro and
 * 2.5 Pro Theta worked via Chat Completions but returned 404 via Responses.
 * Sys1 1.0 accepted pi's System One choice, bool, and score requests.
 *
 * Usage quota/balance reporting is not yet implemented — Agnes AI does not
 * currently expose a public quota or balance API. When one becomes
 * available, integrate via pi-usage-block-core (see plans/pi-provider-agnes.md).
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	type AnyModel,
	type ClassifierModel,
	envApiKeyAuth,
	type Model,
	type OpenAIResponsesCompat,
	type Provider,
	type ProviderStreamOptions,
	type RefreshModelsContext,
} from "@earendil-works/pi-ai";
import { typesafeSystemOneApi } from "@earendil-works/pi-ai/api/typesafe-system-one.lazy";
import { stream, streamSimple } from "@earendil-works/pi-ai/compat";

type ChatApi = "openai-completions" | "openai-responses";
type ChatModel = Model<ChatApi>;
type DecisionModel = ClassifierModel<"typesafe-system-one">;
type AgnesModel = ChatModel | DecisionModel;

// ── Constants ─────────────────────────────────────────────────────────────

const BASE_URL = "https://apihub.agnes-ai.com/v1";
const MODELS_PATH = `${BASE_URL}/models`;
const REFRESH_TIMEOUT_MS = 10_000;
/** Freshness window matching pi's built-in remote catalog (4 hours). */
const REFRESH_INTERVAL_MS = 4 * 60 * 60 * 1000;

// ── Models ────────────────────────────────────────────────────────────────

const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } as const;

// Agnes enables thinking via chat_template_kwargs.enable_thinking
// (Qwen-style), so reasoning models use the qwen-chat-template format.
const REASONING_COMPAT = { thinkingFormat: "qwen-chat-template" as const };
const RESPONSES_COMPAT: OpenAIResponsesCompat = {
	supportsDeveloperRole: false,
	promptCacheKeyMode: "disabled",
	supportsLongCacheRetention: false,
};

const RETIRED_CHAT_IDS = new Set([
	"agnes-2.0-flash",
	"agnes-2.5-flash",
	"agnes-2.5-pro-alpha",
]);
const SYS1_ID = "agnes-sys1-1.0";

// Family defaults for models new to the catalog (specs beyond the id are
// not exposed by the endpoint): text+image input matches every verified
// Agnes chat model.
const DEFAULT_INPUT: ("text" | "image")[] = ["text", "image"];
const DEFAULT_CONTEXT_WINDOW = 262_144;
const DEFAULT_MAX_TOKENS = 65_536;

interface ModelSpec {
	name: string;
	reasoning: boolean;
	contextWindow: number;
	maxTokens: number;
}

// The live catalog does not advertise token limits. Keep conservative defaults.
const MODEL_SPECS: Record<string, ModelSpec> = {
	"agnes-3.0-flash": {
		name: "Agnes 3.0 Flash",
		reasoning: true,
		contextWindow: DEFAULT_CONTEXT_WINDOW,
		maxTokens: DEFAULT_MAX_TOKENS,
	},
	"agnes-3.0-pro": {
		name: "Agnes 3.0 Pro",
		reasoning: true,
		contextWindow: DEFAULT_CONTEXT_WINDOW,
		maxTokens: DEFAULT_MAX_TOKENS,
	},
	"agnes-2.5-pro": {
		name: "Agnes 2.5 Pro",
		reasoning: true,
		contextWindow: DEFAULT_CONTEXT_WINDOW,
		maxTokens: DEFAULT_MAX_TOKENS,
	},
	"agnes-2.5-pro-beta": {
		name: "Agnes 2.5 Pro (Beta)",
		reasoning: true,
		contextWindow: DEFAULT_CONTEXT_WINDOW,
		maxTokens: DEFAULT_MAX_TOKENS,
	},
	"agnes-2.5-pro-theta": {
		name: "Agnes 2.5 Pro (Theta)",
		reasoning: true,
		contextWindow: DEFAULT_CONTEXT_WINDOW,
		maxTokens: DEFAULT_MAX_TOKENS,
	},
};

// Both channels ship the current chat IDs. These are only cold-start
// defaults, not an entitlement filter for either channel's live catalog.
const DEFAULT_CHAT_IDS = Object.keys(MODEL_SPECS);

/** Shipped specs by model id, used to fill gaps in live catalog entries. */
const KNOWN_SPECS = new Map(Object.entries(MODEL_SPECS));

// ── Remote catalog ────────────────────────────────────────────────────────

/** `GET /v1/models` catalog entry. Endpoint types are API families. */
interface RemoteModel {
	id: string;
	supported_endpoint_types?: string[];
}

function chatWire(id: string, reasoning: boolean): Pick<ChatModel, "api" | "compat" | "thinkingLevelMap"> {
	if (id === "agnes-3.0-flash") {
		return {
			api: "openai-responses",
			compat: RESPONSES_COMPAT,
			thinkingLevelMap: { off: null, minimal: "low", low: "low", medium: "medium", high: "high" },
		};
	}
	return {
		api: "openai-completions",
		compat: reasoning ? REASONING_COMPAT : undefined,
		thinkingLevelMap: undefined,
	};
}

function buildChatModel(id: string, providerId: string): ChatModel {
	const known = KNOWN_SPECS.get(id);
	const reasoning = known?.reasoning ?? true;
	return {
		id,
		provider: providerId,
		baseUrl: BASE_URL,
		name: known?.name ?? id,
		reasoning,
		input: [...DEFAULT_INPUT],
		cost: { ...ZERO_COST },
		contextWindow: known?.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
		maxTokens: known?.maxTokens ?? DEFAULT_MAX_TOKENS,
		...chatWire(id, reasoning),
	};
}

function buildDecisionModel(id: string, providerId: string): DecisionModel {
	return {
		id,
		type: "classifier",
		api: "typesafe-system-one",
		provider: providerId,
		baseUrl: BASE_URL,
		name: id === SYS1_ID ? "Agnes Sys1 1.0" : id,
		input: ["text"],
		cost: { ...ZERO_COST },
		contextWindow: 32_768, // Conservative default; no limit is advertised.
	};
}

function isExcludedId(id: string): boolean {
	return RETIRED_CHAT_IDS.has(id) || /^agnes-(image|video)-/.test(id);
}

function remoteToModel(model: RemoteModel, providerId: string): AgnesModel | undefined {
	const { id, supported_endpoint_types: endpoints } = model;
	if (!id || isExcludedId(id)) return undefined;
	if (Array.isArray(endpoints)) {
		if (endpoints.includes("systemone")) return buildDecisionModel(id, providerId);
		if (!endpoints.includes("openai")) return undefined;
	}
	// Older ID-only catalogs still must not present Sys1 as a chat model.
	if (id === SYS1_ID) return buildDecisionModel(id, providerId);
	return buildChatModel(id, providerId);
}

function isOwnModel(model: AnyModel, providerId: string): model is AgnesModel {
	if (!model || typeof model !== "object") return false;
	return (
		model.provider === providerId &&
		typeof model.id === "string" &&
		model.id !== "" &&
		((model.type === "classifier" && model.api === "typesafe-system-one") ||
			((model.type === undefined || model.type === "chat") &&
				(model.api === "openai-completions" || model.api === "openai-responses")))
	);
}

async function fetchRemoteCatalog(signal: AbortSignal, apiKey: string | undefined, providerId: string): Promise<RemoteModel[]> {
	if (!apiKey) throw new Error(`API key is not configured for ${providerId}`);
	const controller = new AbortController();
	const onAbort = () => controller.abort();
	const timer = setTimeout(() => controller.abort(), REFRESH_TIMEOUT_MS);
	if (signal.aborted) controller.abort();
	else signal.addEventListener("abort", onAbort, { once: true });
	try {
		const response = await fetch(MODELS_PATH, {
			headers: { Authorization: `Bearer ${apiKey}` },
			signal: controller.signal,
		});
		if (!response.ok) {
			throw new Error(`Agnes ${MODELS_PATH} returned HTTP ${response.status}`);
		}
		const body = (await response.json()) as { data?: RemoteModel[] };
		if (!Array.isArray(body?.data)) {
			throw new Error(`Agnes ${MODELS_PATH} returned an unexpected response shape`);
		}
		return body.data;
	} finally {
		clearTimeout(timer);
		signal.removeEventListener("abort", onAbort);
	}
}

// ── Channel provider factory ──────────────────────────────────────────────

interface ChannelOptions {
	id: string;
	name: string;
	apiKeyEnv: string;
	fallbackIds: readonly string[];
}

/**
 * One provider per billing channel, each with its own registration, auth,
 * credential env var, and catalog state. The refresh contract follows
 * pi-ai's dynamic providers:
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
	let dynamicModels: readonly AgnesModel[] | undefined;
	let dynamicChatModels: readonly ChatModel[] | undefined;
	const baseline = channel.fallbackIds.map((id) => buildChatModel(id, channel.id));
	const setModels = (models: readonly AgnesModel[]) => {
		dynamicModels = models;
		dynamicChatModels = models.filter((m): m is ChatModel => m.type !== "classifier");
	};

	const provider: Provider<ChatApi> = {
		id: channel.id,
		name: channel.name,
		baseUrl: BASE_URL,
		// Standard pi-ai auth: a stored (/login) credential wins; otherwise
		// the ambient env var; unconfigured resolves to undefined so refresh
		// skips this channel silently.
		auth: { apiKey: envApiKeyAuth(`${channel.name} API key`, [channel.apiKeyEnv]) },
		getModels: () => dynamicChatModels ?? baseline,
		getAllModels: () => dynamicModels ?? baseline,
		classify: typesafeSystemOneApi().classify,
		refreshModels: async (context: RefreshModelsContext) => {
			const stored = context.stored;
			const restored = (stored?.models ?? [])
				.filter((m): m is AgnesModel => isOwnModel(m, channel.id) && !isExcludedId(m.id))
				.map((m) => {
					if (m.type === "classifier") return m;
					if (m.id === SYS1_ID) return buildDecisionModel(m.id, channel.id);
					return { ...m, ...chatWire(m.id, m.reasoning) };
				});
			const usable = restored.length > 0;
			if (
				stored &&
				!(await context.publish({ update: () => setModels(usable ? restored : baseline) }))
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
			const remote = await fetchRemoteCatalog(context.signal, apiKey, channel.id);
			if (context.signal.aborted) return;

			const models = remote.map((m) => remoteToModel(m, channel.id)).filter((m) => m !== undefined);
			if (models.length === 0) {
				throw new Error(`Agnes ${MODELS_PATH} returned no supported models`);
			}

			await context.publish({
				persist: { models, checkedAt: Date.now() },
				update: () => setModels(models),
			});
		},
		stream: (model, context, options) => stream(model, context, options as ProviderStreamOptions),
		streamSimple: (model, context, options) => streamSimple(model, context, options),
	};
	return provider;
}

// ── Entry point ───────────────────────────────────────────────────────────

export default function (pi: ExtensionAPI) {
	pi.registerProvider(
		makeChannelProvider({
			id: "agnes",
			name: "Agnes AI",
			apiKeyEnv: "AGNES_API_KEY",
			fallbackIds: DEFAULT_CHAT_IDS,
		}),
	);
	pi.registerProvider(
		makeChannelProvider({
			id: "agnes-plan",
			name: "Agnes AI (Agent Plan)",
			apiKeyEnv: "AGNES_PLAN_API_KEY",
			fallbackIds: DEFAULT_CHAT_IDS,
		}),
	);
}
