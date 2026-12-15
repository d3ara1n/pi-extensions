import { type QuotaWindow, type UsageProvider, usageRegistry } from "@d3ara1n/pi-usage-block-core";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

interface Channel {
	id: string;
	baseUrl: string;
}

interface UsageRow {
	used_percent: number | null;
	resets_at_ms: number | null;
}

interface PlanUsage {
	quota?: {
		state: string;
		credit_buckets: (UsageRow & { type: string })[] | null;
		windows: (UsageRow & { id: string; limited: boolean })[];
	};
}

// StepFun reports a percentage for each independent allowance. A bucket's
// expiry can end access entirely, so only resets_at_ms starts a countdown.
function planWindows(usage: PlanUsage): QuotaWindow[] {
	const quota = usage?.quota;
	const windows: QuotaWindow[] = [];
	if (quota?.state !== "known") return windows;

	function add(row: UsageRow, period: string, unit: QuotaWindow["unit"]) {
		const { used_percent: used, resets_at_ms: reset } = row;
		if (typeof used !== "number" || !Number.isFinite(used) || used < 0 || used > 100) return;
		const window: QuotaWindow = { period, used, limit: 100, unit };
		if (typeof reset === "number" && reset > 0) {
			const date = new Date(reset);
			if (Number.isFinite(date.getTime())) window.resetAt = date;
		}
		windows.push(window);
	}

	for (const bucket of quota.credit_buckets ?? []) {
		if (bucket?.type === "subscription" || bucket?.type === "topup") add(bucket, bucket.type, "credits");
	}
	for (const window of quota.windows ?? []) {
		if (!window?.limited) continue;
		if (window.id === "five_hour") add(window, "5h", "requests");
		if (window.id === "weekly") add(window, "weekly", "requests");
	}
	return windows;
}

function usageProviders(registry: ExtensionContext["modelRegistry"], standard: Channel, plan: Channel): UsageProvider[] {
	async function request({ id, baseUrl }: Channel, path: string) {
		const key = await registry.getApiKeyForProvider(id);
		if (!key) throw new Error(`No API key configured for ${id}`);
		const response = await fetch(`${baseUrl}/${path}`, {
			headers: { Authorization: `Bearer ${key}` },
			redirect: "error",
			signal: AbortSignal.timeout(5_000),
		});
		if (!response.ok) throw new Error(`StepFun usage returned HTTP ${response.status}`);
		return response.json();
	}

	return [
		{
			id: standard.id,
			name: "StepFun",
			kind: "balance",
			source: "api",
			async fetchBalance() {
				const account = await request(standard, "accounts");
				if (!Number.isFinite(account?.balance)) throw new Error("StepFun balance unavailable");
				return { amount: account.balance, currency: "CNY" };
			},
		},
		{
			id: plan.id,
			name: "Step Plan",
			kind: "quota",
			source: "api",
			async fetchUsage() {
				return planWindows(await request(plan, "usage"));
			},
		},
	];
}

export function registerUsage(pi: ExtensionAPI, standard: Channel, plan: Channel) {
	const registered: UsageProvider[] = [];
	pi.on("session_start", (_event, ctx) => {
		for (const provider of usageProviders(ctx.modelRegistry, standard, plan)) {
			if (usageRegistry.get(provider.id) || !ctx.modelRegistry.getProviderAuthStatus(provider.id).configured) continue;
			usageRegistry.register(provider);
			registered.push(provider);
		}
	});
	pi.on("session_shutdown", () => {
		for (const provider of registered) {
			if (usageRegistry.get(provider.id) === provider) usageRegistry.unregister(provider.id);
		}
		registered.length = 0;
	});
}
