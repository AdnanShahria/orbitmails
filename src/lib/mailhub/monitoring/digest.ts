/**
 * OrbitMails / MailHub - Daily Developer Digest Aggregator & Dispatcher
 * @module lib/mailhub/monitoring/digest
 */

import { getLatencyPercentiles } from "../analytics";
import { defaultCircuitBreaker } from "../circuit-breaker";
import { getMailHubState, type MailHubProject, type MailHubProviderConfig } from "../storage";
import { dispatchAlertEmail, resolveMonitoringAppUrl } from "./alert-sender";
import { renderDailyDigest } from "./templates";
import type {
	DailyDigest,
	DailyDigestSummary,
	ProjectDigestItem,
	ProviderHealthDigestItem,
} from "./types";

export interface DigestOptions {
	targetDate?: string; // YYYY-MM-DD
	appUrl?: string;
	recipient?: string;
	digestDataOverride?: Partial<DailyDigest>;
}

interface ProjectProviderLogRow {
	project_id: string;
	provider_cred_id: string;
	provider: string;
	sent_count: number;
	failed_count: number;
}

interface ProviderLogRow {
	provider_cred_id: string;
	provider: string;
	total_requests: number;
	success_count: number;
	avg_latency: number | null;
}

const SEND_LOG_TABLES = ["email_router_send_logs", "send_log"] as const;

function normalizeSlugKey(val: string): string {
	return val.trim().toLowerCase().replace(/^proj_/, "").replace(/[-_]/g, "");
}

function formatProviderDisplayName(credId: string, provider?: string): string {
	const raw = (provider || credId).replace(/^cred_/, "").replace(/_main$/, "").replace(/[-_]+/g, " ").trim();
	if (!raw) return "Email Provider";
	return raw.replace(/\b\w/g, (ch) => ch.toUpperCase());
}

function formatProjectDisplayName(projectId: string): string {
	const raw = projectId.replace(/^proj_/, "").replace(/[-_]+/g, " ").trim();
	if (!raw) return "Project";
	return raw.replace(/\b\w/g, (ch) => ch.toUpperCase());
}

async function querySendLogWithFallback<T>(
	env: CloudflareEnv,
	buildSql: (tableName: string) => string,
	targetDate: string,
): Promise<T[]> {
	const db = (env as any).DB;
	if (!db || typeof db.prepare !== "function") return [];

	for (const tableName of SEND_LOG_TABLES) {
		try {
			const res = await db.prepare(buildSql(tableName)).bind(targetDate).all();
			return (res?.results ?? []) as T[];
		} catch (err: any) {
			const msg = String(err?.message || err || "");
			if (msg.includes("no such table") || msg.includes("doesn't exist") || msg.includes("does not exist")) {
				continue;
			}
			console.warn(`[MailHub Digest] Send log query failed on ${tableName}:`, msg);
			break;
		}
	}
	return [];
}

/**
 * Returns previous UTC date string in 'YYYY-MM-DD' format (yesterday).
 */
export function getPreviousUtcDay(now = new Date()): string {
	const yesterday = new Date(now.getTime() - 86400000);
	const year = yesterday.getUTCFullYear();
	const month = String(yesterday.getUTCMonth() + 1).padStart(2, "0");
	const day = String(yesterday.getUTCDate()).padStart(2, "0");
	return `${year}-${month}-${day}`;
}

/**
 * Generates the Daily Digest payload summarizing yesterday's real usage and provider health.
 */
export async function generateDailyDigestData(
	env: CloudflareEnv,
	targetDate: string = getPreviousUtcDay(),
	options?: DigestOptions,
): Promise<DailyDigest> {
	if (options?.digestDataOverride) {
		const override = options.digestDataOverride;
		return {
			type: "daily_digest",
			severity: "info",
			date: targetDate,
			generatedAt: Date.now(),
			totalSent: override.totalSent ?? 0,
			totalFailed: override.totalFailed ?? 0,
			deliverySuccessRatePct: override.deliverySuccessRatePct ?? 100,
			totalCostUsd: override.totalCostUsd ?? 0,
			activeProjectsCount: override.activeProjectsCount ?? (override.projects?.length ?? 0),
			projects: override.projects ?? [],
			providers: override.providers ?? [],
			warnings: override.warnings ?? [],
			recommendations: override.recommendations ?? [],
		};
	}

	const [state, projectLogRows, providerLogRows, latencyPercentiles] = await Promise.all([
		getMailHubState(env as any),
		querySendLogWithFallback<ProjectProviderLogRow>(
			env,
			(tableName) => `
				SELECT
					project_id,
					provider_cred_id,
					provider,
					COUNT(CASE WHEN status IN ('sent', 'delivered') THEN 1 END) AS sent_count,
					COUNT(CASE WHEN status = 'failed' THEN 1 END) AS failed_count
				FROM ${tableName}
				WHERE date_bucket = ?
				GROUP BY project_id, provider_cred_id, provider
			`,
			targetDate,
		),
		querySendLogWithFallback<ProviderLogRow>(
			env,
			(tableName) => `
				SELECT
					provider_cred_id,
					provider,
					COUNT(*) AS total_requests,
					COUNT(CASE WHEN status IN ('sent', 'delivered') THEN 1 END) AS success_count,
					AVG(CASE WHEN latency_ms IS NOT NULL THEN latency_ms END) AS avg_latency
				FROM ${tableName}
				WHERE date_bucket = ?
				GROUP BY provider_cred_id, provider
			`,
			targetDate,
		),
		getLatencyPercentiles(env as any, { startDate: targetDate, endDate: targetDate }).catch(() => []),
	]);

	const p95ByProvider = new Map<string, number>();
	for (const metric of latencyPercentiles) {
		if (metric.p95Ms > 0) {
			p95ByProvider.set(metric.provider.toLowerCase(), metric.p95Ms);
		}
	}

	const providerById = new Map<string, MailHubProviderConfig>();
	const providerByType = new Map<string, MailHubProviderConfig>();
	for (const prov of state.providers) {
		providerById.set(prov.id.toLowerCase(), prov);
		if (!providerByType.has(prov.provider.toLowerCase())) {
			providerByType.set(prov.provider.toLowerCase(), prov);
		}
	}

	const findProviderConfig = (credId?: string, provType?: string): MailHubProviderConfig | undefined => {
		if (credId) {
			const byId = providerById.get(credId.toLowerCase());
			if (byId) return byId;
		}
		if (provType) {
			return providerByType.get(provType.toLowerCase());
		}
		return undefined;
	};

	// Index configured active projects by normalized slug
	const configuredProjects = state.projects.filter((p) => p.status !== "archived");
	const projectMap = new Map<string, MailHubProject>();
	for (const proj of configuredProjects) {
		projectMap.set(normalizeSlugKey(proj.slug || proj.id), proj);
	}

	// Accumulate per-project stats from real send logs
	const projectStats = new Map<
		string,
		{
			id: string;
			name: string;
			slug: string;
			sent: number;
			failed: number;
			costUsd: number;
			failoversTriggered: number;
			primaryCredId?: string;
			primaryProviderLabel: string;
			quotaSlice: number;
		}
	>();

	const resolveProjectDefaults = (projKey: string, fallbackId: string, proj?: MailHubProject) => {
		const id = proj?.id || fallbackId;
		const name = proj?.name || formatProjectDisplayName(fallbackId);
		const slug = proj?.slug || fallbackId.replace(/^proj_/, "");

		const projAllocs = state.allocations
			.filter((a) => normalizeSlugKey(a.projectId) === projKey)
			.sort((a, b) => a.priority - b.priority);

		const primaryCredId = proj?.providerOrder?.[0] || projAllocs[0]?.providerId;
		const primaryProviderCfg = findProviderConfig(primaryCredId);
		const primaryAlloc = projAllocs.find((a) => a.providerId === primaryCredId) || projAllocs[0];
		const quotaSlice = primaryAlloc?.dailySlice ?? primaryProviderCfg?.dailyLimit ?? 0;

		return {
			id,
			name,
			slug,
			primaryCredId,
			primaryProviderLabel: primaryProviderCfg?.label || formatProviderDisplayName(primaryCredId || "default", primaryProviderCfg?.provider),
			quotaSlice,
		};
	};

	for (const proj of configuredProjects) {
		const key = normalizeSlugKey(proj.slug || proj.id);
		const defaults = resolveProjectDefaults(key, proj.id, proj);
		projectStats.set(key, {
			...defaults,
			sent: 0,
			failed: 0,
			costUsd: 0,
			failoversTriggered: 0,
		});
	}

	for (const row of projectLogRows) {
		const rawProjId = String(row.project_id || "").trim();
		if (!rawProjId) continue;
		const key = normalizeSlugKey(rawProjId);
		let entry = projectStats.get(key);
		if (!entry) {
			const defaults = resolveProjectDefaults(key, rawProjId, projectMap.get(key));
			entry = {
				...defaults,
				sent: 0,
				failed: 0,
				costUsd: 0,
				failoversTriggered: 0,
			};
			projectStats.set(key, entry);
		}

		const sent = Number(row.sent_count || 0);
		const failed = Number(row.failed_count || 0);
		const credId = String(row.provider_cred_id || "");
		const provType = String(row.provider || "");
		const provCfg = findProviderConfig(credId, provType);
		const costPerK = provCfg?.costPerK ?? 0;

		entry.sent += sent;
		entry.failed += failed;
		entry.costUsd += (sent / 1000) * costPerK;

		const isNonPrimaryProvider =
			Boolean(entry.primaryCredId) &&
			Boolean(credId) &&
			credId.toLowerCase() !== entry.primaryCredId!.toLowerCase();
		if (isNonPrimaryProvider) {
			entry.failoversTriggered += sent + failed;
		} else if (failed > 0) {
			entry.failoversTriggered += failed;
		}
	}

	const projects: ProjectDigestItem[] = Array.from(projectStats.values()).map((p) => {
		const quotaUtilizationPct = p.quotaSlice > 0 ? Math.min(100, (p.sent / p.quotaSlice) * 100) : 0;
		return {
			id: p.id,
			name: p.name,
			slug: p.slug,
			sent: p.sent,
			failed: p.failed,
			quotaUsed: p.sent,
			quotaSlice: p.quotaSlice,
			quotaUtilizationPct,
			costUsd: p.costUsd,
			primaryProvider: p.primaryProviderLabel,
			failoversTriggered: p.failoversTriggered,
		};
	});

	// Aggregate per-provider health from real logs + circuit breaker state
	const providerLogMap = new Map<string, { totalRequests: number; successCount: number; latencyWeightedSum: number; latencyRequests: number; provider: string }>();
	for (const row of providerLogRows) {
		const credId = String(row.provider_cred_id || "").trim();
		const provType = String(row.provider || "").trim().toLowerCase();
		const matchedCfg = findProviderConfig(credId, provType);
		const mapKey = (matchedCfg?.id || credId || provType).toLowerCase();
		if (!mapKey) continue;

		const reqs = Number(row.total_requests || 0);
		const succ = Number(row.success_count || 0);
		const avgLat = row.avg_latency !== null && row.avg_latency !== undefined ? Number(row.avg_latency) : 0;

		const prev = providerLogMap.get(mapKey) ?? {
			totalRequests: 0,
			successCount: 0,
			latencyWeightedSum: 0,
			latencyRequests: 0,
			provider: matchedCfg?.provider || provType || "email",
		};
		prev.totalRequests += reqs;
		prev.successCount += succ;
		if (reqs > 0 && avgLat > 0) {
			prev.latencyWeightedSum += avgLat * reqs;
			prev.latencyRequests += reqs;
		}
		providerLogMap.set(mapKey, prev);
	}

	const providers: ProviderHealthDigestItem[] = [];
	const includedProviderKeys = new Set<string>();

	for (const prov of state.providers) {
		const logAgg = providerLogMap.get(prov.id.toLowerCase());
		const hasTraffic = Boolean(logAgg && logAgg.totalRequests > 0);
		if (!prov.enabled && !prov.configured && !hasTraffic) continue;

		includedProviderKeys.add(prov.id.toLowerCase());
		const totalRequests = logAgg?.totalRequests ?? 0;
		const successCount = logAgg?.successCount ?? 0;
		const successRatePct = totalRequests > 0 ? (successCount / totalRequests) * 100 : 100;
		const avgFallback = logAgg && logAgg.latencyRequests > 0 ? logAgg.latencyWeightedSum / logAgg.latencyRequests : 0;
		const p95Latency = p95ByProvider.get(prov.provider.toLowerCase()) ?? avgFallback;

		let cbState: "closed" | "half-open" | "open" = "closed";
		let cbFailures = 0;
		try {
			const cb = await defaultCircuitBreaker.getState(prov.id, env as any);
			cbState = cb.state;
			cbFailures = cb.consecutiveFailures;
		} catch {
			// Circuit breaker lookup best-effort
		}

		const status: ProviderHealthDigestItem["status"] =
			cbState === "open"
				? "circuit_open"
				: cbState === "half-open" || (totalRequests > 0 && successRatePct < 95)
					? "degraded"
					: "healthy";

		providers.push({
			id: prov.id,
			name: prov.label || formatProviderDisplayName(prov.id, prov.provider),
			provider: prov.provider,
			totalRequests,
			successRatePct,
			avgLatencyMs: totalRequests > 0 ? p95Latency : 0,
			circuitBreakerTrips: cbState === "open" ? Math.max(1, cbFailures) : 0,
			status,
		});
	}

	// Include any provider present in send logs that wasn't in configured state
	for (const [key, logAgg] of providerLogMap.entries()) {
		if (includedProviderKeys.has(key)) continue;
		const successRatePct = logAgg.totalRequests > 0 ? (logAgg.successCount / logAgg.totalRequests) * 100 : 100;
		const avgFallback = logAgg.latencyRequests > 0 ? logAgg.latencyWeightedSum / logAgg.latencyRequests : 0;
		const p95Latency = p95ByProvider.get(logAgg.provider.toLowerCase()) ?? avgFallback;

		providers.push({
			id: key,
			name: formatProviderDisplayName(key, logAgg.provider),
			provider: logAgg.provider,
			totalRequests: logAgg.totalRequests,
			successRatePct,
			avgLatencyMs: logAgg.totalRequests > 0 ? p95Latency : 0,
			circuitBreakerTrips: 0,
			status: logAgg.totalRequests > 0 && successRatePct < 95 ? "degraded" : "healthy",
		});
	}

	const totalSent = projects.reduce((acc, p) => acc + p.sent, 0);
	const totalFailed = projects.reduce((acc, p) => acc + p.failed, 0);
	const totalCostUsd = projects.reduce((acc, p) => acc + p.costUsd, 0);
	const totalRequests = totalSent + totalFailed;
	const deliverySuccessRatePct = totalRequests > 0 ? (totalSent / totalRequests) * 100 : 100;

	const warnings: string[] = [];
	const recommendations: string[] = [];

	const nearExhaustionProjects = projects.filter((p) => p.quotaSlice > 0 && p.quotaUtilizationPct >= 90);
	if (nearExhaustionProjects.length > 0) {
		const names = nearExhaustionProjects.map((p) => `${p.name} (${p.quotaUtilizationPct.toFixed(0)}%)`).join(", ");
		warnings.push(`High quota utilization detected yesterday for: ${names}.`);

		const topProject = nearExhaustionProjects[0];
		const spareProject = projects
			.filter((p) => p.id !== topProject.id && p.quotaSlice > 0 && p.quotaUtilizationPct < 50)
			.sort((a, b) => a.quotaUtilizationPct - b.quotaUtilizationPct)[0];

		const suggestedSlice = Math.round(topProject.quotaSlice * 1.3);
		recommendations.push(
			spareProject
				? `Consider increasing daily slice allocation for ${topProject.name} from ${topProject.quotaSlice} to ${suggestedSlice}, or reallocating spare capacity from ${spareProject.name}.`
				: `Consider increasing daily slice allocation for ${topProject.name} from ${topProject.quotaSlice} to ${suggestedSlice} to avoid failover throttling.`,
		);
	}

	const degradedProviders = providers.filter((pv) => pv.status !== "healthy");
	if (degradedProviders.length > 0) {
		warnings.push(`Provider performance degradation noted on ${degradedProviders.map((p) => p.name).join(", ")}.`);
	} else if (totalRequests > 0) {
		const activeProviderNames = providers.filter((pv) => pv.totalRequests > 0).map((pv) => pv.name);
		const providerList = activeProviderNames.length > 0 ? activeProviderNames.join(", ") : "configured providers";
		recommendations.push(
			`Delivery across ${providerList} remained healthy (${deliverySuccessRatePct.toFixed(1)}% success) with zero circuit breaker trips.`,
		);
	} else {
		recommendations.push(
			`No outbound MailHub traffic was recorded for ${targetDate}. All ${providers.length} configured provider(s) are standing by.`,
		);
	}

	return {
		type: "daily_digest",
		severity: "info",
		date: targetDate,
		generatedAt: Date.now(),
		totalSent,
		totalFailed,
		deliverySuccessRatePct,
		totalCostUsd,
		activeProjectsCount: projects.length,
		projects,
		providers,
		warnings,
		recommendations,
	};
}

/**
 * Generates and dispatches the 8:00 AM Daily Developer Digest.
 */
export async function sendDailyDigest(
	env: CloudflareEnv,
	targetDate: string = getPreviousUtcDay(),
	options?: DigestOptions,
): Promise<DailyDigestSummary> {
	const dedupKey = `alert:digest:${targetDate}`;
	const appUrl = options?.appUrl || resolveMonitoringAppUrl(env);

	// Generate digest metrics
	const digestData = await generateDailyDigestData(env, targetDate, options);

	// Format HTML and plain-text
	const rendered = renderDailyDigest(digestData, appUrl);

	// Dispatch email with 24-hour suppression so it only sends once per calendar day
	const result = await dispatchAlertEmail(env, {
		dedupKey,
		dedupTtlSeconds: 86400,
		to: options?.recipient,
		subject: rendered.subject,
		html: rendered.html,
		text: rendered.text,
	});

	return {
		date: targetDate,
		generatedAt: new Date(digestData.generatedAt).toISOString(),
		sent: result.sent,
		recipient: result.recipient,
		messageId: result.messageId,
		projectsSummarized: digestData.projects.length,
		providersSummarized: digestData.providers.length,
		totalVolume: digestData.totalSent + digestData.totalFailed,
		totalCostUsd: digestData.totalCostUsd,
		error: result.error,
	};
}
