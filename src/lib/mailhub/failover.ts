/**
 * OrbitMails / MailHub - Failover Waterfall & Circuit Breaker Engine
 * @module lib/mailhub/failover
 */

import type { OutboundProviderMessage } from "@/lib/email/outbound-provider-types";
import { newId } from "@/lib/ids";
import {
	CircuitBreaker,
	defaultCircuitBreaker,
} from "./circuit-breaker";
import {
	type AttemptRecord,
	enqueueDlqJob,
	type FailoverQueuedResponse,
} from "./dlq";
import {
	ProviderError,
	wrapAsProviderError,
} from "./providers/error";
import { sendWithAdapter } from "./providers/registry";
import type {
	MailHubProviderType,
	ProviderSendOptions,
} from "./providers/types";
import {
	buildCandidateProviders,
	getQuotaKey,
	getTodayDateBucket,
} from "./router";
import { getMailHubState } from "./storage";
import {
	globalTelemetry,
	type TelemetryHook,
} from "./telemetry";
import type {
	MailHubEnv,
	RankedProvider,
	RoutingOptions,
} from "./types";

/** Default hold period (150ms) before failing over to the next provider after a transient failure. */
export const DEFAULT_FAILOVER_HOLD_MS = 150;

function sleepHold(ms: number): Promise<void> {
	if (ms <= 0) return Promise.resolve();
	return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface SendWithFailoverParams {
	projectId: string;
	message: OutboundProviderMessage;
	options?: ProviderSendOptions;
	routingOptions?: RoutingOptions;
	dateBucket?: string;
	deliveryId?: string;
	candidates?: RankedProvider[];
	circuitBreaker?: CircuitBreaker;
	telemetryHook?: TelemetryHook;
	ctx?: { waitUntil: (promise: Promise<unknown>) => void };
	/** Override hold delay in ms before trying next candidate on failure (defaults to 150ms). */
	failoverHoldMs?: number;
	env: MailHubEnv;
}

export interface FailoverSuccessResult {
	success: true;
	queued: false;
	deliveryId: string;
	messageId: string;
	providerMessageId?: string;
	provider: MailHubProviderType;
	providerCredId: string;
	latencyMs: number;
	attempts: AttemptRecord[];
	failoverCount: number;
	timestamp: number;
}

export type FailoverResult = FailoverSuccessResult | FailoverQueuedResponse;

/**
 * Resolves credentials for a candidate provider from candidate properties,
 * routing overrides, D1 database, or environment bindings.
 */
export async function resolveCandidateCredentials(
	candidate: RankedProvider,
	env: MailHubEnv,
	options?: RoutingOptions,
): Promise<Record<string, any>> {
	// 1. If explicit credentials override provided (e.g. In unit tests)
	if (options?.credentialsOverride) {
		const match = options.credentialsOverride.find((c) => c.id === candidate.providerCredId);
		if (match) {
			return {
				apiKey: match.apiKeyEnc || "test_key",
				provider: match.provider,
			};
		}
	}

	// 2. If credentials already attached to candidate and contain actual credentials
	if (
		candidate.credential &&
		(candidate.credential.apiKey ||
			candidate.credential.apiToken ||
			candidate.credential.apiKeyEnc ||
			candidate.credential.sendMailToken ||
			candidate.credential.accessKeyId ||
			candidate.credential.emailBinding ||
			(candidate.credential.smtpUser && (candidate.credential.smtpPass || candidate.credential.smtpPassEnc)))
	) {
		const normalizedKey =
			candidate.credential.apiKey || candidate.credential.apiToken || candidate.credential.apiKeyEnc;
		const normalizedSmtpPass = candidate.credential.smtpPass || candidate.credential.smtpPassEnc;
		return {
			...(normalizedKey ? { apiKey: normalizedKey, apiToken: normalizedKey } : {}),
			...(normalizedSmtpPass ? { smtpPass: normalizedSmtpPass } : {}),
			...candidate.credential,
		};
	}

	const providerType = candidate.provider.toLowerCase();
	const envAny = env as Record<string, any>;
	const processEnv: Record<string, any> = typeof process !== "undefined" && process.env ? process.env : {};

	// 3. Prefer server-side Worker secrets / environment variables when configured
	const envCredentials = resolveServerEnvCredentials(providerType, envAny, processEnv);
	if (envCredentials) {
		return envCredentials;
	}

	// 4. Query from D1 Database if bound
	if (env.DB) {
		try {
			const row = await env.DB.prepare(
				"SELECT id, provider, credentials_encrypted as creds FROM provider_credentials WHERE id = ? OR LOWER(provider) = ? ORDER BY CASE WHEN id = ? THEN 0 ELSE 1 END LIMIT 1",
			).bind(candidate.providerCredId, providerType, candidate.providerCredId).first();

			if (row && row.creds) {
				try {
					const parsed = typeof row.creds === "string" ? JSON.parse(row.creds) : row.creds;
					if (parsed && typeof parsed === "object" && Object.keys(parsed).length > 0) {
						const hasSecret = Boolean(
							parsed.apiKey ||
								parsed.apiToken ||
								parsed.sendMailToken ||
								parsed.accessKeyId ||
								parsed.emailBinding ||
								(parsed.smtpUser && parsed.smtpPass),
						);
						if (providerType === "cloudflare") {
							return { ...parsed, emailBinding: parsed.emailBinding || envAny.EMAIL };
						}
						if (hasSecret) {
							return providerType === "mailketing"
								? {
										...parsed,
										...(parsed.apiToken && !parsed.apiKey ? { apiKey: parsed.apiToken } : {}),
										...(parsed.apiKey && !parsed.apiToken ? { apiToken: parsed.apiKey } : {}),
									}
								: parsed;
						}
					}
					if (typeof parsed === "string" && parsed.trim().length > 0) {
						return { apiKey: parsed.trim(), provider: row.provider };
					}
				} catch {
					if (typeof row.creds === "string" && row.creds.trim().length > 0) {
						return { apiKey: row.creds.trim(), provider: row.provider };
					}
				}
			}
		} catch {
			// Fallback to state.providers / appSettings
		}
	}

	// 5. Fallback to state.providers or appSettings based on provider type
	try {
		const state = await getMailHubState(env);
		const prov = state.providers?.find(
			(p) => p.id === candidate.providerCredId || p.provider.toLowerCase() === providerType
		);
		const savedKey = prov?.apiKeyEnc || (prov as any)?.apiKey || (prov as any)?.apiToken;
		const savedSmtpPass = prov?.smtpPassEnc || (prov as any)?.smtpPass;
		const hasSavedSmtp = Boolean(prov?.smtpUser && savedSmtpPass);
		if (prov && (savedKey || hasSavedSmtp)) {
			return {
				...(savedKey
					? {
							apiKey: savedKey,
							apiToken: savedKey,
							sendMailToken: savedKey,
							accessKeyId: savedKey,
						}
					: {}),
				secretAccessKey: (prov as any).secretKey || "",
				region: prov.region || "us-east-1",
				bounceAddress: prov.bounceAddress,
				...(prov.smtpHost ? { smtpHost: prov.smtpHost } : {}),
				...(prov.smtpPort !== undefined ? { smtpPort: prov.smtpPort } : {}),
				...(prov.smtpUser ? { smtpUser: prov.smtpUser } : {}),
				...(savedSmtpPass ? { smtpPass: savedSmtpPass } : {}),
				...(prov.smtpSecure !== undefined ? { smtpSecure: prov.smtpSecure } : {}),
				...(prov.transportMode ? { transportMode: prov.transportMode } : {}),
				provider: prov.provider,
				...(providerType === "cloudflare"
					? {
							emailBinding: envAny.EMAIL,
							accountId: envAny.CF_ACCOUNT_ID || processEnv?.CF_ACCOUNT_ID,
						}
					: {}),
			};
		}
	} catch {
		// Fallback
	}

	switch (providerType) {
		case "brevo":
		case "sendpulse":
			return { apiKey: "" };
		case "resend": {
			let apiKey = "";
			if (env.DB) {
				try {
					const row = await env.DB.prepare(
						"SELECT resend_api_key FROM app_settings WHERE id = 'default' LIMIT 1",
					).first();
					if (row?.resend_api_key) apiKey = row.resend_api_key;
				} catch {
					// Fallback
				}
			}
			return { apiKey: (apiKey || "").trim() };
		}
		case "zepto":
		case "zeptomail":
			return {
				sendMailToken: "",
				bounceAddress: envAny.ZEPTOMAIL_BOUNCE_ADDRESS || processEnv?.ZEPTOMAIL_BOUNCE_ADDRESS,
			};
		case "mailgun":
			return {
				apiKey: "",
				domain: envAny.MAILGUN_DOMAIN || processEnv?.MAILGUN_DOMAIN || "",
				region: envAny.MAILGUN_REGION || processEnv?.MAILGUN_REGION || "us",
			};
		case "mailketing":
			return { apiKey: "", apiToken: "", smtpHost: "smtp.mailketing.id", smtpPort: 587 };
		case "ses": {
			let accessKeyId = "";
			let secretAccessKey = "";
			let region = envAny.AWS_REGION || envAny.S3_REGION || processEnv?.AWS_REGION || "us-east-1";
			if (env.DB) {
				try {
					const row = await env.DB.prepare(
						"SELECT aws_config FROM app_settings WHERE id = 'default' LIMIT 1",
					).first();
					if (row?.aws_config) {
						const parsedAws = typeof row.aws_config === "string" ? JSON.parse(row.aws_config) : row.aws_config;
						if (parsedAws && typeof parsedAws === "object") {
							accessKeyId = parsedAws.accessKeyId || "";
							secretAccessKey = parsedAws.secretAccessKey || "";
							region = parsedAws.region || region;
						}
					}
				} catch {
					// Fallback
				}
			}
			return { accessKeyId, secretAccessKey, region };
		}
		case "cloudflare":
			return {
				emailBinding: envAny.EMAIL,
				accountId: envAny.CF_ACCOUNT_ID || processEnv?.CF_ACCOUNT_ID,
				apiKey: envAny.CF_TOKEN || processEnv?.CF_TOKEN,
			};
		default:
			return { apiKey: envAny.RESEND_API_KEY || processEnv?.RESEND_API_KEY || "unknown" };
	}
}

function resolveServerEnvCredentials(
	providerType: string,
	envAny: Record<string, any>,
	processEnv: Record<string, any>,
): Record<string, any> | null {
	switch (providerType) {
		case "brevo": {
			const apiKey = String(envAny.BREVO_API_KEY || processEnv?.BREVO_API_KEY || "").trim();
			return apiKey ? { apiKey } : null;
		}
		case "resend": {
			const apiKey = String(envAny.RESEND_API_KEY || processEnv?.RESEND_API_KEY || "").trim();
			return apiKey ? { apiKey } : null;
		}
		case "sendpulse": {
			const apiKey = String(envAny.SENDPULSE_API_KEY || processEnv?.SENDPULSE_API_KEY || "").trim();
			const apiUserId = String(envAny.SENDPULSE_API_USER_ID || processEnv?.SENDPULSE_API_USER_ID || "").trim();
			const apiSecret = String(envAny.SENDPULSE_API_SECRET || processEnv?.SENDPULSE_API_SECRET || "").trim();
			if (apiUserId && apiSecret) return { apiKey, apiUserId, apiSecret };
			return apiKey ? { apiKey } : null;
		}
		case "zepto":
		case "zeptomail": {
			const sendMailToken = String(
				envAny.ZEPTOMAIL_TOKEN ||
					envAny.ZEPTOMAIL_API_KEY ||
					envAny.ZEPTO_API_KEY ||
					processEnv?.ZEPTOMAIL_TOKEN ||
					processEnv?.ZEPTOMAIL_API_KEY ||
					processEnv?.ZEPTO_API_KEY ||
					"",
			).trim();
			return sendMailToken
				? {
						sendMailToken,
						bounceAddress: envAny.ZEPTOMAIL_BOUNCE_ADDRESS || processEnv?.ZEPTOMAIL_BOUNCE_ADDRESS,
					}
				: null;
		}
		case "mailgun": {
			const apiKey = String(envAny.MAILGUN_API_KEY || processEnv?.MAILGUN_API_KEY || "").trim();
			return apiKey
				? {
						apiKey,
						domain: envAny.MAILGUN_DOMAIN || processEnv?.MAILGUN_DOMAIN || "",
						region: envAny.MAILGUN_REGION || processEnv?.MAILGUN_REGION || "us",
					}
				: null;
		}
		case "mailketing": {
			const apiToken = String(
				envAny.MAILKETING_API_TOKEN ||
					envAny.MAILKETING_API_KEY ||
					processEnv?.MAILKETING_API_TOKEN ||
					processEnv?.MAILKETING_API_KEY ||
					"",
			).trim();
			const smtpUser = String(envAny.MAILKETING_SMTP_USER || processEnv?.MAILKETING_SMTP_USER || "").trim();
			const smtpPass = String(envAny.MAILKETING_SMTP_PASS || processEnv?.MAILKETING_SMTP_PASS || "").trim();
			if (!apiToken && !(smtpUser && smtpPass)) return null;
			const smtpHost = String(
				envAny.MAILKETING_SMTP_HOST || processEnv?.MAILKETING_SMTP_HOST || "smtp.mailketing.id",
			).trim();
			const rawPort = envAny.MAILKETING_SMTP_PORT ?? processEnv?.MAILKETING_SMTP_PORT;
			const smtpPort = rawPort !== undefined && rawPort !== "" ? Number(rawPort) : 587;
			const rawSecure = envAny.MAILKETING_SMTP_SECURE ?? processEnv?.MAILKETING_SMTP_SECURE;
			const smtpSecure =
				rawSecure === true || rawSecure === "true" || rawSecure === "1"
					? true
					: rawSecure === false || rawSecure === "false" || rawSecure === "0"
					? false
					: undefined;
			const rawMode = String(envAny.MAILKETING_TRANSPORT || processEnv?.MAILKETING_TRANSPORT || "auto")
				.trim()
				.toLowerCase();
			const transportMode: "auto" | "api" | "smtp" =
				rawMode === "api" || rawMode === "smtp" ? rawMode : "auto";
			return {
				...(apiToken ? { apiKey: apiToken, apiToken } : {}),
				smtpHost: smtpHost || "smtp.mailketing.id",
				smtpPort: Number.isFinite(smtpPort) && smtpPort > 0 ? smtpPort : 587,
				...(smtpUser ? { smtpUser } : {}),
				...(smtpPass ? { smtpPass } : {}),
				...(smtpSecure !== undefined ? { smtpSecure } : {}),
				transportMode,
			};
		}
		case "ses": {
			const accessKeyId = String(
				envAny.AWS_ACCESS_KEY_ID || envAny.S3_ACCESS_KEY_ID || processEnv?.AWS_ACCESS_KEY_ID || "",
			).trim();
			const secretAccessKey = String(
				envAny.AWS_SECRET_ACCESS_KEY || envAny.S3_SECRET_ACCESS_KEY || processEnv?.AWS_SECRET_ACCESS_KEY || "",
			).trim();
			const region = String(
				envAny.AWS_REGION || envAny.S3_REGION || processEnv?.AWS_REGION || "us-east-1",
			).trim();
			return accessKeyId && secretAccessKey ? { accessKeyId, secretAccessKey, region } : null;
		}
		case "cloudflare":
			if (envAny.EMAIL || envAny.CF_TOKEN || processEnv?.CF_TOKEN) {
				return {
					emailBinding: envAny.EMAIL,
					accountId: envAny.CF_ACCOUNT_ID || processEnv?.CF_ACCOUNT_ID,
					apiKey: envAny.CF_TOKEN || processEnv?.CF_TOKEN,
				};
			}
			return null;
		default:
			return null;
	}
}

/**
 * Marks a project's quota slice on a provider as exhausted in KV and local cache.
 * Per specification: This is performed immediately on QUOTA_EXCEEDED without penalizing health score.
 */
export async function markQuotaSliceExhausted(
	projectId: string,
	providerCredId: string,
	dateBucket: string,
	env: MailHubEnv,
	sliceLimit = 999999,
): Promise<void> {
	const kvKey = getQuotaKey(projectId, providerCredId, dateBucket);

	// 1. Write to Cloudflare KV with TTL until end-of-day
	if (env.KV) {
		try {
			await env.KV.put(
				kvKey,
				JSON.stringify({
					used: sliceLimit,
					exhausted: true,
					exhaustedAt: Date.now(),
				}),
				{ expirationTtl: 86400 },
			);
		} catch (err) {
			console.warn(`[markQuotaSliceExhausted] Failed to put KV for ${kvKey}:`, err);
		}
	}

	// 2. Notify Durable Object Quota Coordinator if bound
	if (env.QUOTA_DO || env.QUOTA_COORDINATOR) {
		try {
			const coordinator = env.QUOTA_COORDINATOR || env.QUOTA_DO;
			const stub = coordinator.getByName ? coordinator.getByName("global") : coordinator.get(coordinator.idFromName("global"));
			if (typeof stub.markExhausted === "function") {
				await stub.markExhausted(projectId, providerCredId, dateBucket);
			}
		} catch {
			// Best effort
		}
	}
}

/**
 * Validates message payload for critical syntax errors before attempting delivery.
 */
function validateMessagePayload(message: OutboundProviderMessage): void {
	if (!message.from || typeof message.from !== "string" || !message.from.includes("@")) {
		throw new ProviderError({
			message: `Invalid sender email address: "${message?.from}"`,
			code: "INVALID_PAYLOAD",
			provider: "cloudflare",
		});
	}

	const toList = Array.isArray(message.to) ? message.to : [message.to];
	if (!toList.length || !toList.some((addr) => typeof addr === "string" && addr.includes("@"))) {
		throw new ProviderError({
			message: "At least one valid recipient address is required in 'to' field",
			code: "INVALID_PAYLOAD",
			provider: "cloudflare",
		});
	}

	if (!message.subject && message.subject !== "") {
		throw new ProviderError({
			message: "Email subject is required",
			code: "INVALID_PAYLOAD",
			provider: "cloudflare",
		});
	}
}

/**
 * Enterprise Failover Waterfall & Circuit Breaker Engine
 *
 * 1. Iterates through the sorted candidate list from WP-05.
 * 2. On QUOTA_EXCEEDED:
 *    - Immediately marks the quota slice exhausted in KV/Durable Object.
 *    - Tries next provider WITHOUT penalizing health score or circuit breaker.
 * 3. On TRANSIENT_SERVER_ERROR:
 *    - Records failure against provider's circuit breaker (3 failures within 5m trips OPEN for 15m).
 *    - Immediately attempts next provider.
 * 4. On INVALID_PAYLOAD:
 *    - Immediately rejects without failing over.
 * 5. If all candidates fail:
 *    - Enqueues to Cloudflare Queues / DLQ for exponential backoff retries.
 *    - Returns graceful 202 Accepted { success: false, queued: true, deliveryId }.
 */
export async function sendWithFailover(
	params: SendWithFailoverParams,
): Promise<FailoverResult> {
	const {
		projectId,
		message,
		options,
		routingOptions,
		env,
		ctx,
		telemetryHook,
	} = params;

	const dateBucket = params.dateBucket || getTodayDateBucket();
	const deliveryId = params.deliveryId || newId("dlv");
	const circuitBreaker = params.circuitBreaker || defaultCircuitBreaker;

	// 1. Fast payload validation
	try {
		validateMessagePayload(message);
	} catch (validationErr) {
		const providerErr = wrapAsProviderError(validationErr, "cloudflare", "INVALID_PAYLOAD");
		await globalTelemetry.emit(
			{
				type: "invalid_payload_rejected",
				deliveryId,
				projectId,
				errorCode: "INVALID_PAYLOAD",
				errorMessage: providerErr.message,
				timestamp: Date.now(),
			},
			telemetryHook,
			ctx,
		);
		throw providerErr;
	}

	// 2. Resolve sorted candidate list from WP-05 router
	let candidates = params.candidates;
	if (!candidates || candidates.length === 0) {
		candidates = await buildCandidateProviders(projectId, dateBucket, env, routingOptions);
	}

	const attempts: AttemptRecord[] = [];

	// 3. If no candidate providers available at all: enqueue to DLQ immediately
	if (!candidates.length) {
		return enqueueDlqJob(env, {
			deliveryId,
			projectId,
			dateBucket,
			message,
			options,
			failedAttempts: [
				{
					providerCredId: "none",
					provider: "none",
					code: "NO_CANDIDATES",
					message: "No active candidate providers allocated or configured for this project",
					timestamp: Date.now(),
					latencyMs: 0,
				},
			],
			idempotencyKey: options?.idempotencyKey,
		});
	}

	// 4. Waterfall loop across candidate providers in priority/score order
	for (let index = 0; index < candidates.length; index++) {
		const candidate = candidates[index];
		const { providerCredId, provider } = candidate;
		const providerType = provider.toLowerCase() as MailHubProviderType;

		// 4a. Check Circuit Breaker state
		const canExecute = await circuitBreaker.canExecute(providerCredId, env);
		if (!canExecute.allowed) {
			attempts.push({
				providerCredId,
				provider,
				code: "CIRCUIT_OPEN",
				message: `Provider circuit breaker is OPEN (quarantined). Remaining: ${Math.round((canExecute.remainingQuarantineMs ?? 0) / 1000)}s`,
				timestamp: Date.now(),
				latencyMs: 0,
			});

			await globalTelemetry.emit(
				{
					type: "circuit_bypassed",
					deliveryId,
					projectId,
					provider,
					providerCredId,
					attemptIndex: index + 1,
					totalCandidates: candidates.length,
					timestamp: Date.now(),
					metadata: { remainingQuarantineMs: canExecute.remainingQuarantineMs },
				},
				telemetryHook,
				ctx,
			);

			// Fast bypass to next candidate
			continue;
		}

		// 4b. Prepare attempt
		const attemptStart = Date.now();
		await globalTelemetry.emit(
			{
				type: "attempt_start",
				deliveryId,
				projectId,
				provider,
				providerCredId,
				attemptIndex: index + 1,
				totalCandidates: candidates.length,
				timestamp: attemptStart,
				metadata: { isProbe: canExecute.isProbe },
			},
			telemetryHook,
			ctx,
		);

		try {
			// Resolve credentials for this candidate
			const credentials = await resolveCandidateCredentials(candidate, env, routingOptions);

			// Execute send via adapter
			const sendResult = await sendWithAdapter(
				providerType,
				credentials,
				message,
				options,
				env,
			);

			const latencyMs = Math.max(1, Date.now() - attemptStart);

			// Success! Record attempt
			attempts.push({
				providerCredId,
				provider,
				code: "SUCCESS",
				message: `Sent successfully via ${provider}`,
				timestamp: Date.now(),
				latencyMs,
			});

			// If circuit was in HALF_OPEN: probe succeeded -> reset circuit to CLOSED
			if (canExecute.isProbe) {
				await circuitBreaker.recordSuccess(providerCredId, env);
				await globalTelemetry.emit(
					{
						type: "circuit_reset",
						deliveryId,
						projectId,
						provider,
						providerCredId,
						timestamp: Date.now(),
					},
					telemetryHook,
					ctx,
				);
			}

			// Emit success telemetry
			await globalTelemetry.emit(
				{
					type: "attempt_success",
					deliveryId,
					projectId,
					provider,
					providerCredId,
					attemptIndex: index + 1,
					totalCandidates: candidates.length,
					latencyMs,
					timestamp: Date.now(),
					metadata: {
						messageId: sendResult.messageId,
						providerMessageId: sendResult.providerMessageId,
						failoverCount: index,
					},
				},
				telemetryHook,
				ctx,
			);

			return {
				success: true,
				queued: false,
				deliveryId,
				messageId: sendResult.providerMessageId || sendResult.messageId,
				providerMessageId: sendResult.providerMessageId,
				provider: providerType,
				providerCredId,
				latencyMs,
				attempts,
				failoverCount: index,
				timestamp: Date.now(),
			};
		} catch (err) {
			const latencyMs = Math.max(1, Date.now() - attemptStart);
			const providerError = wrapAsProviderError(err, providerType);

			// Record failure in attempts list
			attempts.push({
				providerCredId,
				provider,
				code: providerError.code,
				message: providerError.message,
				statusCode: providerError.statusCode,
				timestamp: Date.now(),
				latencyMs,
			});

			// Case 1: INVALID_PAYLOAD -> Hard reject immediately without failing over
			if (providerError.code === "INVALID_PAYLOAD") {
				await globalTelemetry.emit(
					{
						type: "invalid_payload_rejected",
						deliveryId,
						projectId,
						provider,
						providerCredId,
						errorCode: providerError.code,
						errorMessage: providerError.message,
						timestamp: Date.now(),
					},
					telemetryHook,
					ctx,
				);
				throw providerError;
			}

			// Case 2: QUOTA_EXCEEDED
			// Distinguish short per-second/burst rate limits (e.g. Resend 2 req/sec 429) from true daily/monthly quota exhaustion!
			// Never disable a provider for the entire UTC day because of a transient burst 429.
			if (providerError.code === "QUOTA_EXCEEDED") {
				const errLower = (providerError.message || "").toLowerCase();
				const rawName = String((providerError.rawResponse as any)?.name || "").toLowerCase();
				const isHardQuotaExhausted =
					providerError.statusCode === 402 ||
					rawName === "daily_quota_exceeded" ||
					rawName === "monthly_quota_exceeded" ||
					errLower.includes("daily") ||
					errLower.includes("monthly") ||
					errLower.includes("not_enough_credits") ||
					errLower.includes("insufficient") ||
					errLower.includes("credit") ||
					errLower.includes("quota exceeded") ||
					errLower.includes("quota exhausted");
				const isBurstRateLimit =
					!isHardQuotaExhausted &&
					(providerError.statusCode === 429 ||
						rawName === "rate_limit_exceeded" ||
						errLower.includes("rate limit") ||
						errLower.includes("too many requests") ||
						errLower.includes("per second") ||
						errLower.includes("throttl"));

				if (isBurstRateLimit) {
					await globalTelemetry.emit(
						{
							type: "attempt_failure",
							deliveryId,
							projectId,
							provider,
							providerCredId,
							attemptIndex: index + 1,
							latencyMs,
							errorCode: providerError.code,
							errorMessage: `Transient rate limit (not marking daily slice exhausted): ${providerError.message}`,
							timestamp: Date.now(),
						},
						telemetryHook,
						ctx,
					);
					if (index + 1 < candidates.length) {
						await sleepHold(Math.max(250, params.failoverHoldMs ?? routingOptions?.failoverHoldMs ?? DEFAULT_FAILOVER_HOLD_MS));
					}
					continue;
				}

				await markQuotaSliceExhausted(projectId, providerCredId, dateBucket, env, candidate.dailySlice);

				await globalTelemetry.emit(
					{
						type: "quota_exhausted",
						deliveryId,
						projectId,
						provider,
						providerCredId,
						dateBucket,
						errorCode: providerError.code,
						errorMessage: providerError.message,
						timestamp: Date.now(),
					},
					telemetryHook,
					ctx,
				);

				// Do NOT record circuit breaker failure! Continue to next candidate
				continue;
			}

			// Case 3: TRANSIENT_SERVER_ERROR -> Record failure against circuit breaker (3-strikes in 5m)
			if (providerError.code === "TRANSIENT_SERVER_ERROR") {
				const tripResult = await circuitBreaker.recordFailure(providerCredId, providerError, env);

				if (tripResult.tripped) {
					await globalTelemetry.emit(
						{
							type: "circuit_trip",
							deliveryId,
							projectId,
							provider,
							providerCredId,
							consecutiveFailures: tripResult.record.consecutiveFailures,
							quarantineMinutes: Math.round(circuitBreaker.config.quarantineDurationMs / 60000),
							errorCode: providerError.code,
							errorMessage: providerError.message,
							timestamp: Date.now(),
						},
						telemetryHook,
						ctx,
					);
				}

				await globalTelemetry.emit(
					{
						type: "attempt_failure",
						deliveryId,
						projectId,
						provider,
						providerCredId,
						attemptIndex: index + 1,
						latencyMs,
						errorCode: providerError.code,
						errorMessage: providerError.message,
						consecutiveFailures: tripResult.record.consecutiveFailures,
						timestamp: Date.now(),
					},
					telemetryHook,
					ctx,
				);

				// Hold briefly (default 1s) before failing over to next candidate on transient failures
				if (index + 1 < candidates.length) {
					const holdMs = Math.max(0, params.failoverHoldMs ?? routingOptions?.failoverHoldMs ?? DEFAULT_FAILOVER_HOLD_MS);
					await sleepHold(holdMs);
				}

				// Continue to next provider in the waterfall
				continue;
			}

			// Case 4: AUTHENTICATION_ERROR -> Alert & failover immediately
			await globalTelemetry.emit(
				{
					type: "attempt_failure",
					deliveryId,
					projectId,
					provider,
					providerCredId,
					attemptIndex: index + 1,
					latencyMs,
					errorCode: providerError.code,
					errorMessage: providerError.message,
					timestamp: Date.now(),
				},
				telemetryHook,
				ctx,
			);
		}
	}

	// 5. All candidates failed: Enqueue message to Cloudflare Queues / DLQ
	return enqueueDlqJob(env, {
		deliveryId,
		projectId,
		dateBucket,
		message,
		options,
		failedAttempts: attempts,
		idempotencyKey: options?.idempotencyKey,
		telemetryHook,
		ctx,
	});
}
