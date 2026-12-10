/**
 * ModelRolesAPI implementation.
 *
 * State stored on globalThis to survive module identity mismatches
 * (extension loaded by absolute path vs import via workspace symlink).
 * Exported functions provide type-safe access — consumers never touch globalThis.
 */

import type { ModelRolesAPI, ModelRolesConfig, RoleConfig, ResolvedRole } from "./types.ts";
import type { AssistantMessageEventStream, Context } from "@earendil-works/pi-ai";
import type { UsageRecord } from "@earendil-works/pi-coding-agent";
import { loadRolesConfig } from "./config.ts";
import { resolveModelForRole, resolveModelForRoleAsync } from "./resolver.ts";

const GLOBAL_KEY = "__piModelRoles";

/** Mutable state. */
interface APIState {
  config: ModelRolesConfig | undefined;
  currentModel: any;
  modelRegistry: any;
}

export function initModelRolesAPI(
  modelRegistry: any,
  currentModel: any,
  cwd?: string,
  appendUsage?: (record: UsageRecord) => void,
): ModelRolesAPI {
  const state: APIState = {
    config: undefined,
    currentModel,
    modelRegistry,
  };

  function getConfig(): ModelRolesConfig {
    if (!state.config) {
      state.config = loadRolesConfig(cwd);
    }
    return state.config;
  }

  /** Resolve a requested role through the configured default exactly once.
   * The requested name is retained by resolveRole() so an unknown role is
   * never presented to consumers as though it were the default role itself. */
  function getEffectiveRoleConfig(name: string): RoleConfig {
    const config = getConfig();
    return config.roles[name] ?? config.roles[config.defaultRole ?? "default"] ?? { model: null };
  }

  const api: ModelRolesAPI = {
    getRoles(): Record<string, RoleConfig> {
      return getConfig().roles;
    },

    getRole(name: string): RoleConfig | undefined {
      return getConfig().roles[name];
    },

    resolveRole(name: string): ResolvedRole {
      const roleConfig = getEffectiveRoleConfig(name);
      const resolved = resolveModelForRole(roleConfig, state.modelRegistry, state.currentModel);
      return { name, config: roleConfig, ...resolved };
    },

    async resolveRoleAsync(name: string): Promise<ResolvedRole> {
      const roleConfig = getEffectiveRoleConfig(name);
      const resolved = await resolveModelForRoleAsync(
        roleConfig,
        state.modelRegistry,
        state.currentModel,
      );
      if (!resolved) {
        return {
          name,
          config: roleConfig,
          model: undefined,
          apiKey: undefined,
          headers: undefined,
        };
      }

      return { name, config: roleConfig, ...resolved };
    },

    getDefaultRole(): string {
      return getConfig().defaultRole ?? "default";
    },

    getVisibleRoles(): Record<string, RoleConfig> {
      const roles = getConfig().roles;
      const result: Record<string, RoleConfig> = {};
      for (const [name, config] of Object.entries(roles)) {
        if (!config.hidden) {
          result[name] = config;
        }
      }
      return result;
    },

    findRoleByModel(modelId: string): string | undefined {
      const roles = getConfig().roles;
      for (const [name, config] of Object.entries(roles)) {
        if (config.model === modelId) {
          return name;
        }
      }
      return undefined;
    },

    getCurrentRole(modelId: string): string | undefined {
      const roles = getConfig().roles;
      // 1. Exact match wins: a role explicitly bound to this model.
      const exact = Object.entries(roles).find(([, c]) => c.model === modelId)?.[0];
      if (exact) return exact;
      // 2. Default role — when model=null it transparently uses the current
      //    model, so it is the meaningful base in the all-null config.
      const defaultName = getConfig().defaultRole ?? "default";
      const defaultConfig = roles[defaultName];
      if (defaultConfig && !defaultConfig.model) return defaultName;
      // 3. First model=null role (reached only when default is bound elsewhere).
      const nullRole = Object.entries(roles).find(([, c]) => !c.model)?.[0];
      return nullRole;
    },

    listModels(): string[] {
      return state.modelRegistry
        .getAvailable()
        .map((m: { provider: string; id: string }) => `${m.provider}/${m.id}`);
    },

    async completeWithRole(roleName, context, options) {
      const stream = await requestStream("completeWithRole", roleName, context, options);
      return stream.result();
    },

    streamWithRole(roleName, context, options) {
      return requestStream("streamWithRole", roleName, context, options);
    },
  };

  async function requestStream(
    operation: string,
    roleName: string,
    context: Context,
    options?: Parameters<ModelRolesAPI["streamWithRole"]>[2],
  ): Promise<AssistantMessageEventStream> {
    const roleConfig = getEffectiveRoleConfig(roleName);
    const model =
      options?.model ??
      resolveModelForRole(roleConfig, state.modelRegistry, state.currentModel).model;
    if (!model) {
      throw new Error(`${operation}: role "${roleName}" has no available model`);
    }
    // Preserve the public API's rejection on auth failure. Registry streams
    // otherwise report setup failures through their event stream.
    const auth = await state.modelRegistry.getApiKeyAndHeaders(model);
    if (!auth.ok) {
      throw new Error(
        `${operation}: auth failed for ${model.provider}/${model.id}: ${auth.error}`,
      );
    }
    const { model: _omitModel, usageKind, ...streamOptions } = options ?? {};
    if (auth.apiKey) streamOptions.apiKey = auth.apiKey;
    if (auth.headers) streamOptions.headers = auth.headers;
    const stream: AssistantMessageEventStream = state.modelRegistry.streamSimple(model, context, {
      ...streamOptions,
      ...(roleConfig.thinking && streamOptions.reasoning === undefined ? { reasoning: roleConfig.thinking } : {}),
    });
    if (usageKind && appendUsage) {
      // result() observes the terminal response without consuming streamed events.
      void stream.result().then(({ provider, model, responseModel, usage }) => {
        if (usage.totalTokens || usage.cost.total) {
          appendUsage({ kind: usageKind, provider, model: responseModel ?? model, usage });
        }
      });
    }
    return stream;
  }

  // Store on globalThis — survives module identity mismatches
  (globalThis as any)[GLOBAL_KEY] = api;
  (api as any).__state = state;
  return api;
}

/**
 * Update the tracked current model.
 */
export function updateCurrentModel(model: any): void {
  const api = (globalThis as any)[GLOBAL_KEY] as ModelRolesAPI | undefined;
  if (!api) return;
  const state = (api as any).__state as APIState | undefined;
  if (state) {
    state.currentModel = model;
  }
}

/**
 * Get the initialized ModelRolesAPI.
 * Throws if initModelRolesAPI() has not been called yet.
 */
export function getModelRolesAPI(): ModelRolesAPI {
  const api = (globalThis as any)[GLOBAL_KEY] as ModelRolesAPI | undefined;
  if (!api) {
    throw new Error(
      "ModelRolesAPI not initialized. " +
        "Ensure @d3ara1n/pi-model-roles extension is loaded and session_start has fired.",
    );
  }
  return api;
}
