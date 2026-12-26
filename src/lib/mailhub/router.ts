/**
 * OrbitMails / MailHub - Intelligent Routing & Candidate Selection Engine
 * @module lib/mailhub/router
 */

import { calculateProviderScore } from "./scoring";
import { getMailHubState, type MailHubProviderConfig, type MailHubState } from "./storage";
import type {
	CircuitBreakerState,
	MailHubEnv,
	ProjectAllocation,
	ProviderCredential,
	ProviderHealthInfo,
	RankedProvider,
	RoutingOptions,
} from "./types";

/**
 * Standard KV key prefix helpers
 */
export function getQuotaKey(projectId: string, providerCredId: string, dateBucket: string): string {
	return `quota:${projectId}:${providerCredId}:${dateBucket}`;
}

export function getCircuitBreakerKey(providerCredId: string): string {
	return `cb:${providerCredId}`;
}

export function getTodayDateBucket(date = new Date()): string {
	return date.toISOString().slice(0, 10);
}

/**
 * Retrieves real-time used quota from:
 * 1. Options override (for tests/dry runs)
 * 2. Cloudflare Durable Object (single-threaded atomic count) if bound
 * 3. Cloudflare KV cache (`quota:{projectId}:{providerCredId}:{dateBucket}`)
 * 4. D1 Database `send_log` fallback
 */
export async function getRealtimeQuotaUsage(
	projectId: string,
	providerCredId: string,
	dateBucket: string,
	env: MailHubEnv,
	options?: RoutingOptions,
): Promise<number> {
	// 1. Simulation override
	const cacheKey = `${projectId}:${providerCredId}:${dateBucket}`;
	if (options?.usageOverride && cacheKey in options.usageOverride) {
		return options.usageOverride[cacheKey];
	}
	const genericKey = `${projectId}:${providerCredId}`;
	if (options?.usageOverride && genericKey in options.usageOverride) {
		return options.usageOverride[genericKey];
	}

	// 2. Cloudflare Durable Object (QuotaCoordinator)
	const coordinator = env.QUOTA_COORDINATOR || env.QUOTA_DO;
	if (coordinator) {
		try {
			const stub = typeof coordinator.getByName === "function"
				? coordinator.getByName("global")
				: coordinator.get(coordinator.idFromName("global"));

			if (typeof stub.peekQuota === "function") {
				const res = await stub.peekQuota(projectId, providerCredId, 0, dateBucket);
				if (typeof res?.currentUsed === "number") {
					return res.currentUsed;
				}
			} else if (typeof stub.fetch === "function") {
				const response = await stub.fetch("https://mailhub-quota/peek", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						projectId,
						providerId: providerCredId,
						sliceLimit: 0,
						dateBucket,
					}),
				});
				if (response.ok) {
					const data = (await response.json()) as { currentUsed?: number; used?: number };
					if (typeof data?.currentUsed === "number") {
						return data.currentUsed;
					}
					if (typeof data?.used === "number") {
						return data.used;
					}
				}
			}
		} catch {
			// Fallback to KV if DO call fails
		}
	}

	// 3. Cloudflare KV
	if (env.KV) {
		try {
			const kvKey = getQuotaKey(projectId, providerCredId, dateBucket);
			const stored = await env.KV.get(kvKey, "json");
			if (stored && typeof stored === "object" && typeof (stored as any).used === "number") {
				return (stored as any).used;
			}
			if (typeof stored === "number") {
				return stored;
			}
		} catch {
			// Fallback to DB
		}
	}

	// 4. D1 Database query fallback
	if (env.DB) {
		for (const table of ["email_router_send_logs", "send_log"]) {
			try {
				const query = `SELECT COUNT(*) as count FROM ${table} WHERE (project_id = ? OR project_id = ?) AND (provider_cred_id = ? OR provider = ?) AND date_bucket = ? AND status IN ('sent', 'delivered')`;
				const res = await env.DB.prepare(query).bind(
					projectId,
					projectId.replace(/^proj_/, ""),
					providerCredId,
					providerCredId.replace(/^cred_/, "").replace(/_.*$/, ""),
					dateBucket
				).first();
				if (res && typeof res.count === "number") {
					return res.count;
				}
			} catch {
				// try next table
			}
		}
	}

	return 0;
}

/**
 * Retrieves the current health and circuit-breaker state for a provider.
 */
export async function getProviderHealth(
	providerCredId: string,
	env: MailHubEnv,
	options?: RoutingOptions,
): Promise<ProviderHealthInfo> {
	// 1. Override for testing / simulations
	if (options?.healthOverride && options.healthOverride[providerCredId]) {
		const override = options.healthOverride[providerCredId];
		return {
			providerCredId,
			healthScore: override.healthScore ?? 1.0,
			circuitState: override.circuitState ?? "closed",
			consecutiveFailures: override.consecutiveFailures ?? 0,
			lastFailureAt: override.lastFailureAt,
			trippedAt: override.trippedAt,
		};
	}

	// 2. Cloudflare KV lookup
	if (env.KV) {
		try {
			const cbKey = getCircuitBreakerKey(providerCredId);
			const stored = await env.KV.get(cbKey, "json");
			if (stored && typeof stored === "object") {
				const state = (stored as any).state as CircuitBreakerState;
				const consecutiveFailures = typeof (stored as any).consecutiveFailures === "number" ? (stored as any).consecutiveFailures : 0;
				const healthScore = typeof (stored as any).healthScore === "number" ? (stored as any).healthScore : 1.0;
				return {
					providerCredId,
					circuitState: state || "closed",
					consecutiveFailures,
					healthScore,
					lastFailureAt: (stored as any).lastFailureAt,
					trippedAt: (stored as any).trippedAt,
				};
			}
		} catch {
			// Default to healthy
		}
	}

	// 3. Default healthy state
	return {
		providerCredId,
		healthScore: 1.0,
		circuitState: "closed",
		consecutiveFailures: 0,
	};
}

function hasUsableProviderConfig(provConfig: MailHubProviderConfig, env: MailHubEnv): boolean {
	if (!provConfig.enabled) return false;
	const pType = provConfig.provider.toLowerCase();
	// Mailketing is disabled from automatic routing (rejects OrbitMail sender domains)
	if (pType === "mailketing") return false;
	const envAny = env as Record<string, any>;
	const procEnv: Record<string, any> = typeof process !== "undefined" && process.env ? process.env : {};
	const hasStoredKey = Boolean(provConfig.apiKeyEnc || (provConfig as any).apiKey);
	switch (pType) {
		case "brevo":
			return hasStoredKey || Boolean(envAny.BREVO_API_KEY || procEnv.BREVO_API_KEY);
		case "resend":
			return hasStoredKey || Boolean(envAny.RESEND_API_KEY || procEnv.RESEND_API_KEY);
		case "sendpulse":
			return (
				hasStoredKey ||
				Boolean(envAny.SENDPULSE_API_KEY || procEnv.SENDPULSE_API_KEY) ||
				Boolean(
					(envAny.SENDPULSE_API_USER_ID || procEnv.SENDPULSE_API_USER_ID) &&
						(envAny.SENDPULSE_API_SECRET || procEnv.SENDPULSE_API_SECRET),
				)
			);
		case "mailketing":
			return (
				hasStoredKey ||
				Boolean(
					envAny.MAILKETING_API_TOKEN ||
						envAny.MAILKETING_API_KEY ||
						procEnv.MAILKETING_API_TOKEN ||
						procEnv.MAILKETING_API_KEY,
				) ||
				Boolean(
					(envAny.MAILKETING_SMTP_USER || procEnv.MAILKETING_SMTP_USER) &&
						(envAny.MAILKETING_SMTP_PASS || procEnv.MAILKETING_SMTP_PASS),
				) ||
				Boolean(provConfig.smtpUser && (provConfig.smtpPassEnc || (provConfig as any).smtpPass))
			);
		case "zepto":
		case "zeptomail":
			return (
				hasStoredKey ||
				Boolean(
					envAny.ZEPTOMAIL_TOKEN ||
						envAny.ZEPTOMAIL_API_KEY ||
						envAny.ZEPTO_API_KEY ||
						procEnv.ZEPTOMAIL_TOKEN ||
						procEnv.ZEPTOMAIL_API_KEY ||
						procEnv.ZEPTO_API_KEY,
				)
			);
		case "mailgun":
			return hasStoredKey || Boolean(envAny.MAILGUN_API_KEY || procEnv.MAILGUN_API_KEY);
		case "ses":
			return Boolean(
				(hasStoredKey && (provConfig as any).secretKey) ||
					((envAny.AWS_ACCESS_KEY_ID || envAny.S3_ACCESS_KEY_ID || procEnv.AWS_ACCESS_KEY_ID) &&
						(envAny.AWS_SECRET_ACCESS_KEY || envAny.S3_SECRET_ACCESS_KEY || procEnv.AWS_SECRET_ACCESS_KEY)),
			);
		case "cloudflare":
			return Boolean(
				(envAny.EMAIL && typeof envAny.EMAIL.send === "function") ||
					(envAny.CF_ACCOUNT_ID && envAny.CF_TOKEN) ||
					(procEnv.CF_ACCOUNT_ID && procEnv.CF_TOKEN),
			);
		default:
			return Boolean(provConfig.configured && hasStoredKey);
	}
}

function appendEnvFallbackProviders(
	target: Array<ProjectAllocation & { credential: ProviderCredential }>,
	projectId: string,
	env: MailHubEnv,
	disabledProviders?: Set<string>,
): void {
	const existingProviders = new Set(target.map((a) => a.credential.provider.toLowerCase()));
	const envAny = env as Record<string, any>;
	const procEnv: Record<string, string | undefined> =
		typeof process !== "undefined" && process.env ? process.env : {};
	let nextPriority = target.reduce((max, a) => Math.max(max, a.priority || 0), 0) + 1;

	const envCandidates: Array<{
		id: string;
		provider: string;
		label: string;
		dailyLimit: number;
		costPerK: number;
		configured: boolean;
	}> = [
		{
			id: "cred_sendpulse_default",
			provider: "sendpulse",
			label: "SendPulse (Env)",
			dailyLimit: 400,
			costPerK: 0,
			configured: Boolean(
				String(envAny.SENDPULSE_API_KEY || procEnv.SENDPULSE_API_KEY || "").trim() ||
					(String(envAny.SENDPULSE_API_USER_ID || procEnv.SENDPULSE_API_USER_ID || "").trim() &&
						String(envAny.SENDPULSE_API_SECRET || procEnv.SENDPULSE_API_SECRET || "").trim()),
			),
		},
		{
			id: "cred_brevo_default",
			provider: "brevo",
			label: "Brevo (Env)",
			dailyLimit: 300,
			costPerK: 0,
			configured: Boolean(String(envAny.BREVO_API_KEY || procEnv.BREVO_API_KEY || "").trim()),
		},
		{
			id: "cred_resend_default",
			provider: "resend",
			label: "Resend (Env)",
			dailyLimit: 100,
			costPerK: 0,
			configured: Boolean(String(envAny.RESEND_API_KEY || procEnv.RESEND_API_KEY || "").trim()),
		},
		{
			id: "cred_cloudflare_default",
			provider: "cloudflare",
			label: "Cloudflare Native Email (Env)",
			dailyLimit: 10000,
			costPerK: 0,
			configured: Boolean(
				(envAny.EMAIL && typeof envAny.EMAIL.send === "function") ||
					(envAny.CF_ACCOUNT_ID && envAny.CF_TOKEN) ||
					(procEnv.CF_ACCOUNT_ID && procEnv.CF_TOKEN),
			),
		},
	];

	for (const cand of envCandidates) {
		if (!cand.configured) continue;
		if (existingProviders.has(cand.provider)) continue;
		if (disabledProviders?.has(cand.provider)) continue;
		target.push({
			projectId,
			providerCredId: cand.id,
			dailySlice: cand.dailyLimit,
			priority: nextPriority++,
			credential: {
				id: cand.id,
				provider: cand.provider,
				label: cand.label,
				dailyLimit: cand.dailyLimit,
				costPerK: cand.costPerK,
				enabled: true,
			},
		});
		existingProviders.add(cand.provider);
	}
}

function appendMissingConfiguredProviders(
	target: Array<ProjectAllocation & { credential: ProviderCredential }>,
	projectId: string,
	state: MailHubState,
	env: MailHubEnv,
): void {
	const existingCredIds = new Set(target.map((a) => a.providerCredId));
	const existingProviders = new Set(target.map((a) => a.credential.provider.toLowerCase()));
	const normTarget = projectId.trim().toLowerCase().replace(/^proj_/, "").replace(/[-_]/g, "");
	let nextPriority = target.reduce((max, a) => Math.max(max, a.priority || 0), 0) + 1;

	for (const provConfig of state.providers) {
		if (!hasUsableProviderConfig(provConfig, env)) continue;
		const pType = provConfig.provider.toLowerCase();
		if (existingCredIds.has(provConfig.id) || existingProviders.has(pType)) continue;

		const storedKey = provConfig.apiKeyEnc || (provConfig as any).apiKey;
		const storedSmtpPass = provConfig.smtpPassEnc || (provConfig as any).smtpPass;
		const matchingStateAlloc = state.allocations.find(
			(a) =>
				(a.projectId.toLowerCase() === projectId.toLowerCase() ||
					a.projectId.toLowerCase().replace(/^proj_/, "").replace(/[-_]/g, "") === normTarget) &&
				a.providerId === provConfig.id,
		);
		const dailySlice =
			matchingStateAlloc && matchingStateAlloc.dailySlice > 0
				? matchingStateAlloc.dailySlice
				: provConfig.dailyLimit || 300;

		target.push({
			projectId,
			providerCredId: provConfig.id,
			dailySlice,
			priority: nextPriority++,
			credential: {
				id: provConfig.id,
				provider: provConfig.provider,
				label: provConfig.label || provConfig.provider,
				...(storedKey ? { apiKeyEnc: storedKey } : {}),
				...(provConfig.region ? { region: provConfig.region } : {}),
				...(provConfig.bounceAddress ? { bounceAddress: provConfig.bounceAddress } : {}),
				...(provConfig.smtpHost ? { smtpHost: provConfig.smtpHost } : {}),
				...(provConfig.smtpPort !== undefined ? { smtpPort: provConfig.smtpPort } : {}),
				...(provConfig.smtpUser ? { smtpUser: provConfig.smtpUser } : {}),
				...(storedSmtpPass ? { smtpPass: storedSmtpPass, smtpPassEnc: storedSmtpPass } : {}),
				...(provConfig.smtpSecure !== undefined ? { smtpSecure: provConfig.smtpSecure } : {}),
				...(provConfig.transportMode ? { transportMode: provConfig.transportMode } : {}),
				dailyLimit: provConfig.dailyLimit,
				costPerK: provConfig.costPerK,
				enabled: provConfig.enabled,
			} as ProviderCredential,
		});
		existingCredIds.add(provConfig.id);
		existingProviders.add(pType);
	}
}

/**
 * Resolves allocations and credential records for a given project.
 */
export async function resolveProjectAllocations(
	projectId: string,
	env: MailHubEnv,
	options?: RoutingOptions,
): Promise<Array<ProjectAllocation & { credential: ProviderCredential }>> {
	// 1. Isolated overrides
	if (options?.allocationsOverride) {
		const credsMap = new Map<string, ProviderCredential>(
			(options.credentialsOverride ?? []).map((c) => [c.id, c]),
		);
		return options.allocationsOverride
			.filter((a) => a.projectId === projectId)
			.map((alloc) => {
				const credential = credsMap.get(alloc.providerCredId) ?? {
					id: alloc.providerCredId,
					provider: alloc.providerCredId.split("_")[0] || "resend",
					dailyLimit: 1000,
					costPerK: 0,
					enabled: true,
				};
				return { ...alloc, credential };
			});
	}

	// 2. Query from D1 Database table first if bound (authoritative multi-tenant ledger)
	const normalizeKey = (val: string) =>
		val.trim().toLowerCase().replace(/^proj_/, "").replace(/[-_]/g, "");

	if (env.DB) {
		try {
			const rawLower = projectId.trim().toLowerCase();
			const cleanLower = rawLower.replace(/^proj_/, "");
			const compact = cleanLower.replace(/[-_]/g, "");
			const hyphenated = cleanLower.replace(/_/g, "-");
			const underscored = cleanLower.replace(/-/g, "_");
			const idVariants = Array.from(
				new Set([
					rawLower,
					cleanLower,
					`proj_${cleanLower}`,
					compact,
					`proj_${compact}`,
					hyphenated,
					`proj_${hyphenated}`,
					underscored,
					`proj_${underscored}`,
				])
			);
			const placeholders = idVariants.map(() => "?").join(", ");

			const query = `
				SELECT 
					a.project_id as projectId,
					a.provider_cred_id as providerCredId,
					a.daily_slice as dailySlice,
					a.priority as priority,
					c.id as credId,
					c.provider as provider,
					c.label as label,
					c.credentials_encrypted as creds,
					c.daily_limit as dailyLimit,
					c.cost_per_k as costPerK,
					c.enabled as enabled
				FROM project_provider_allocations a
				JOIN provider_credentials c ON a.provider_cred_id = c.id
				WHERE LOWER(a.project_id) IN (${placeholders})
				ORDER BY a.priority ASC
			`;
			const { results } = await env.DB.prepare(query).bind(...idVariants).all();
			if (results && results.length > 0) {
				const d1Allocations: Array<ProjectAllocation & { credential: ProviderCredential }> = results
					.filter((row: any) => String(row.provider || "").toLowerCase() !== "mailketing")
					.map((row: any) => {
					let parsedCreds: Record<string, any> = {};
					if (row.creds) {
						try {
							const p = typeof row.creds === "string" ? JSON.parse(row.creds) : row.creds;
							if (p && typeof p === "object") parsedCreds = p;
							else if (typeof p === "string" && p.trim()) parsedCreds = { apiKey: p.trim() };
						} catch {
							if (typeof row.creds === "string" && row.creds.trim()) parsedCreds = { apiKey: row.creds.trim() };
						}
					}
					const extractedKey =
						parsedCreds.apiKey ||
						parsedCreds.apiToken ||
						parsedCreds.sendMailToken ||
						parsedCreds.accessKeyId ||
						undefined;
					const extractedSmtpPass = parsedCreds.smtpPass || parsedCreds.smtpPassEnc || undefined;

					return {
						projectId: row.projectId,
						providerCredId: row.providerCredId,
						dailySlice: Number(row.dailySlice ?? 0),
						priority: Number(row.priority ?? 1),
						credential: {
							id: row.credId,
							provider: row.provider,
							label: row.label,
							...(extractedKey ? { apiKeyEnc: extractedKey } : {}),
							...(parsedCreds.sendMailToken ? { sendMailToken: parsedCreds.sendMailToken } : {}),
							...(parsedCreds.accessKeyId ? { accessKeyId: parsedCreds.accessKeyId } : {}),
							...(parsedCreds.secretAccessKey ? { secretAccessKey: parsedCreds.secretAccessKey } : {}),
							...(parsedCreds.region ? { region: parsedCreds.region } : {}),
							...(parsedCreds.bounceAddress ? { bounceAddress: parsedCreds.bounceAddress } : {}),
							...(parsedCreds.smtpHost ? { smtpHost: parsedCreds.smtpHost } : {}),
							...(parsedCreds.smtpPort !== undefined ? { smtpPort: Number(parsedCreds.smtpPort) } : {}),
							...(parsedCreds.smtpUser ? { smtpUser: parsedCreds.smtpUser } : {}),
							...(extractedSmtpPass ? { smtpPass: extractedSmtpPass, smtpPassEnc: extractedSmtpPass } : {}),
							...(parsedCreds.smtpSecure !== undefined ? { smtpSecure: Boolean(parsedCreds.smtpSecure) } : {}),
							...(parsedCreds.transportMode ? { transportMode: parsedCreds.transportMode } : {}),
							dailyLimit: Number(row.dailyLimit ?? 0),
							costPerK: Number(row.costPerK ?? 0),
							enabled: Boolean(row.enabled ?? true),
						} as ProviderCredential,
					};
				});

				// Always append other usable configured providers (SendPulse/Brevo/Resend/Cloudflare)
				// so a single failing D1 allocation (e.g. Mailketing) cannot block failover.
				let disabledProviders: Set<string> | undefined;
				try {
					const state = await getMailHubState(env);
					disabledProviders = new Set(
						state.providers
							.filter((p) => !p.enabled)
							.map((p) => p.provider.toLowerCase()),
					);
					appendMissingConfiguredProviders(d1Allocations, projectId, state, env);
				} catch {
					// Still fall through to env fallback appending below
				}
				appendEnvFallbackProviders(d1Allocations, projectId, env, disabledProviders);
				return d1Allocations;
			}
		} catch {
			// Fall through to MailHub state fallback
		}
	}

	// 3. Query from MailHub state (D1 mailhub_state / KV / in-memory)
	try {
		const state = await getMailHubState(env);
		const targetNorm = normalizeKey(projectId);
		const project = state.projects.find(
			(p) =>
				p.id.toLowerCase() === projectId.toLowerCase() ||
				p.slug.toLowerCase() === projectId.toLowerCase() ||
				normalizeKey(p.id) === targetNorm ||
				normalizeKey(p.slug) === targetNorm
		);

		if (project) {
			const effectiveProjId = project.id;
			const projNorm = normalizeKey(effectiveProjId);
			const projAllocations = state.allocations.filter(
				(a) =>
					a.projectId.toLowerCase() === effectiveProjId.toLowerCase() ||
					normalizeKey(a.projectId) === projNorm
			);

			const result: Array<ProjectAllocation & { credential: ProviderCredential }> = [];
			for (const alloc of projAllocations) {
				const provConfig = state.providers.find(
					(p) => p.id === alloc.providerId || p.provider === alloc.providerId
				);
				if (provConfig && provConfig.enabled && provConfig.provider.toLowerCase() !== "mailketing") {
					const priority =
						project.providerOrder?.indexOf(provConfig.id) >= 0
							? project.providerOrder.indexOf(provConfig.id) + 1
							: alloc.priority || 1;
					const storedKey = provConfig.apiKeyEnc || (provConfig as any).apiKey;
					const storedSmtpPass = provConfig.smtpPassEnc || (provConfig as any).smtpPass;

					result.push({
						projectId: effectiveProjId,
						providerCredId: provConfig.id,
						dailySlice: alloc.dailySlice,
						priority,
						credential: {
							id: provConfig.id,
							provider: provConfig.provider,
							label: provConfig.label || provConfig.provider,
							...(storedKey ? { apiKeyEnc: storedKey } : {}),
							...(provConfig.region ? { region: provConfig.region } : {}),
							...(provConfig.bounceAddress ? { bounceAddress: provConfig.bounceAddress } : {}),
							...(provConfig.smtpHost ? { smtpHost: provConfig.smtpHost } : {}),
							...(provConfig.smtpPort !== undefined ? { smtpPort: provConfig.smtpPort } : {}),
							...(provConfig.smtpUser ? { smtpUser: provConfig.smtpUser } : {}),
							...(storedSmtpPass ? { smtpPass: storedSmtpPass, smtpPassEnc: storedSmtpPass } : {}),
							...(provConfig.smtpSecure !== undefined ? { smtpSecure: provConfig.smtpSecure } : {}),
							...(provConfig.transportMode ? { transportMode: provConfig.transportMode } : {}),
							dailyLimit: provConfig.dailyLimit,
							costPerK: provConfig.costPerK,
							enabled: provConfig.enabled,
						} as ProviderCredential,
					});
				}
			}

			appendMissingConfiguredProviders(result, effectiveProjId, state, env);
			const disabledProviders = new Set(
				state.providers
					.filter((p) => !p.enabled)
					.map((p) => p.provider.toLowerCase()),
			);
			appendEnvFallbackProviders(result, effectiveProjId, env, disabledProviders);

			if (result.length > 0) {
				result.sort((a, b) => a.priority - b.priority);
				return result;
			}
		}
	} catch (stateErr) {
		console.warn("[MailHub Router] Failed to resolve allocations from state:", stateErr);
	}

	// 4. Fallback: If no allocations found in DB or state, check environment bindings in Free-First waterfall order:
	// SendPulse (400/day, $0) -> Brevo (300/day, $0) -> Resend (100/day, $0) -> ZeptoMail (PAYG $0.25/1k)
	const fallbackList: Array<ProjectAllocation & { credential: ProviderCredential }> = [];
	const envAny = env as Record<string, any>;
	const procEnv: Record<string, string | undefined> =
		typeof process !== "undefined" && process.env ? process.env : {};

	const sendpulseKey = String(envAny.SENDPULSE_API_KEY || procEnv.SENDPULSE_API_KEY || "").trim();
	const sendpulseOAuth = Boolean(
		String(envAny.SENDPULSE_API_USER_ID || procEnv.SENDPULSE_API_USER_ID || "").trim() &&
			String(envAny.SENDPULSE_API_SECRET || procEnv.SENDPULSE_API_SECRET || "").trim(),
	);
	if (sendpulseKey || sendpulseOAuth) {
		fallbackList.push({
			projectId,
			providerCredId: "cred_sendpulse_default",
			dailySlice: 400,
			priority: 1,
			credential: {
				id: "cred_sendpulse_default",
				provider: "sendpulse",
				label: "SendPulse (Env)",
				dailyLimit: 400,
				costPerK: 0,
				enabled: true,
			},
		});
	}

	const brevoKey = String(envAny.BREVO_API_KEY || procEnv.BREVO_API_KEY || "").trim();
	if (brevoKey) {
		fallbackList.push({
			projectId,
			providerCredId: "cred_brevo_default",
			dailySlice: 300,
			priority: 2,
			credential: {
				id: "cred_brevo_default",
				provider: "brevo",
				label: "Brevo (Env)",
				dailyLimit: 300,
				costPerK: 0,
				enabled: true,
			},
		});
	}

	const resendKey = String(envAny.RESEND_API_KEY || procEnv.RESEND_API_KEY || "").trim();
	if (resendKey) {
		fallbackList.push({
			projectId,
			providerCredId: "cred_resend_default",
			dailySlice: 100,
			priority: 3,
			credential: {
				id: "cred_resend_default",
				provider: "resend",
				label: "Resend (Env)",
				dailyLimit: 100,
				costPerK: 0,
				enabled: true,
			},
		});
	}

	const zeptoKey = String(
		envAny.ZEPTOMAIL_TOKEN ||
			envAny.ZEPTOMAIL_API_KEY ||
			envAny.ZEPTO_API_KEY ||
			procEnv.ZEPTOMAIL_TOKEN ||
			procEnv.ZEPTOMAIL_API_KEY ||
			procEnv.ZEPTO_API_KEY ||
			"",
	).trim();
	if (zeptoKey) {
		fallbackList.push({
			projectId,
			providerCredId: "cred_zepto_default",
			dailySlice: 10000,
			priority: 4,
			credential: {
				id: "cred_zepto_default",
				provider: "zeptomail",
				label: "Zoho ZeptoMail PAYG (Env)",
				dailyLimit: 10000,
				costPerK: 0.25,
				enabled: true,
			},
		});
	}

	return fallbackList;
}

/**
 * Builds and ranks all candidate providers for a project on a given date bucket.
 *
 * Scoring Heuristic:
 * Score = (CostTierWeight * 1000) + (PriorityScore * 100) + (RemainingQuotaRatio * 10) - (FailurePenalty)
 *
 * @param projectId Project identifier (e.g. "proj_aurelia")
 * @param dateBucket Date bucket "YYYY-MM-DD"
 * @param env Cloudflare Worker environment
 * @param options Simulation & routing options
 * @returns Ranked list of candidate providers sorted by score descending
 */
export async function buildCandidateProviders(
	projectId: string,
	dateBucket: string = getTodayDateBucket(),
	env: MailHubEnv,
	options?: RoutingOptions,
): Promise<RankedProvider[]> {
	// 1. Resolve project allocations & credentials
	const allocations = await resolveProjectAllocations(projectId, env, options);

	// If no allocations configured for this project, attempt to resolve unallocated fallback (e.g. SES)
	if (allocations.length === 0 && env.DB) {
		try {
			// Find default unlimited or paid provider (e.g. SES)
			const fallbackCreds = await env.DB.prepare(
				`SELECT id, provider, label, daily_limit as dailyLimit, cost_per_k as costPerK, enabled 
				 FROM provider_credentials 
				 WHERE enabled = 1 AND LOWER(provider) != 'mailketing' AND (cost_per_k > 0 OR provider = 'ses')
				 LIMIT 1`,
			).first();

			if (fallbackCreds) {
				allocations.push({
					projectId,
					providerCredId: fallbackCreds.id,
					dailySlice: 0, // unlimited
					priority: 99,
					credential: {
						id: fallbackCreds.id,
						provider: fallbackCreds.provider,
						label: fallbackCreds.label,
						dailyLimit: Number(fallbackCreds.dailyLimit ?? 0),
						costPerK: Number(fallbackCreds.costPerK ?? 0.1),
						enabled: Boolean(fallbackCreds.enabled),
					},
				});
			}
		} catch {
			// Ignore if DB is absent
		}
	}

	// 2. Evaluate each allocation concurrently
	const rankedCandidates = await Promise.all(
		allocations.map(async (alloc) => {
			const { providerCredId, dailySlice, priority, credential } = alloc;

			// Fetch real-time quota usage and health
			const [usedToday, healthInfo] = await Promise.all([
				getRealtimeQuotaUsage(projectId, providerCredId, dateBucket, env, options),
				getProviderHealth(providerCredId, env, options),
			]);

			// Compute score and breakdown
			const breakdown = calculateProviderScore({
				providerCredId,
				provider: credential.provider,
				dailySlice,
				usedToday,
				priority,
				costPerK: credential.costPerK,
				healthScore: healthInfo.healthScore,
				consecutiveFailures: healthInfo.consecutiveFailures,
				circuitState: healthInfo.circuitState,
				enabled: credential.enabled,
			});

			const ranked: RankedProvider = {
				providerCredId,
				provider: credential.provider,
				label: credential.label,
				dailySlice,
				usedToday,
				remainingQuota: breakdown.remainingQuota,
				remainingQuotaRatio: breakdown.remainingQuotaRatio,
				costTier: breakdown.costTier,
				costTierWeight: breakdown.costTierWeight,
				priority,
				priorityScore: breakdown.priorityScore,
				healthScore: breakdown.healthScore,
				circuitState: breakdown.circuitState,
				failurePenalty: breakdown.failurePenalty,
				score: breakdown.score,
				eligible: breakdown.eligible,
				disqualificationReason: breakdown.disqualificationReason,
				breakdown,
			};

			return ranked;
		}),
	);

	// 3. Filter candidates
	let filtered = rankedCandidates;

	if (!options?.includeExhausted) {
		filtered = filtered.filter(
			(c) => c.breakdown.disqualificationReason !== "QUOTA_EXHAUSTED",
		);
	}

	if (!options?.includeCircuitOpen) {
		filtered = filtered.filter(
			(c) => c.breakdown.disqualificationReason !== "CIRCUIT_OPEN",
		);
	}

	filtered = filtered.filter((c) => c.breakdown.disqualificationReason !== "DISABLED");

	// 4. Sort candidates
	filtered.sort((a, b) => {
		// If manual provider forced, place it first if eligible
		if (options?.forceProviderCredId) {
			if (a.providerCredId === options.forceProviderCredId) return -1;
			if (b.providerCredId === options.forceProviderCredId) return 1;
		}

		// Eligible candidates always rank higher than ineligible ones
		if (a.eligible !== b.eligible) {
			return a.eligible ? -1 : 1;
		}

		// Primary: Highest composite score first
		if (b.score !== a.score) {
			return b.score - a.score;
		}

		// Secondary: More remaining quota ratio first (load balance tie-breaker)
		if (b.remainingQuotaRatio !== a.remainingQuotaRatio) {
			return b.remainingQuotaRatio - a.remainingQuotaRatio;
		}

		// Tertiary: Stated allocation priority (1 before 2)
		return a.priority - b.priority;
	});

	return filtered;
}

/**
 * Selects the single best candidate provider to attempt the send with.
 * Returns null if all providers are exhausted or down.
 */
export function selectOptimalProvider(candidates: RankedProvider[]): RankedProvider | null {
	const eligible = candidates.filter((c) => c.eligible);
	return eligible.length > 0 ? eligible[0] : null;
}
