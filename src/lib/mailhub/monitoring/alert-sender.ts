/**
 * OrbitMails / MailHub - Alert Dispatcher & Deduplication Engine
 * @module lib/mailhub/monitoring/alert-sender
 */

import { getDb } from "@/db";
import { users } from "@/db/schema";
import { and, eq } from "drizzle-orm";
import { getEmailAddress } from "@/lib/email/address";
import { resolveConfiguredMailHubFallbacks } from "@/lib/email/outbound-provider";
import { sendWithAdapter } from "@/lib/mailhub/providers";
import { pickSystemSender } from "@/lib/email/system-mail";
import { openMailer, type Mailer } from "@/../server/runtime/mailer";
import type { AlertSendResult } from "./types";

/** In-memory fallback deduping cache for Node runtime or unit tests without KV */
const localAlertCache = new Map<string, number>();

/**
 * Checks if an alert has already been dispatched within the deduping TTL window.
 */
export async function isAlertSuppressed(
	key: string,
	env: CloudflareEnv,
): Promise<boolean> {
	// 1. Check Cloudflare KV if bound
	const kv = (env as any).KV;
	if (kv) {
		try {
			const existing = await kv.get(`suppression:${key}`);
			if (existing) return true;
		} catch {
			// Fallback to local
		}
	}

	// 2. Check local memory cache
	const expiresAt = localAlertCache.get(key);
	if (expiresAt && Date.now() < expiresAt) {
		return true;
	}

	return false;
}

/**
 * Records that an alert was dispatched to prevent repeat spam.
 */
export async function markAlertDispatched(
	key: string,
	ttlSeconds: number,
	env: CloudflareEnv,
): Promise<void> {
	// 1. Write to Cloudflare KV
	const kv = (env as any).KV;
	if (kv) {
		try {
			await kv.put(`suppression:${key}`, "dispatched", { expirationTtl: ttlSeconds });
		} catch {
			// Fallback to local
		}
	}

	// 2. Write to local memory cache
	localAlertCache.set(key, Date.now() + ttlSeconds * 1000);
}

const DEFAULT_MONITORING_APP_URL = "https://mail.orbitsaas.cloud";

/**
 * Resolves the canonical public application URL for CTA links inside monitoring emails.
 */
export function resolveMonitoringAppUrl(env?: CloudflareEnv): string {
	const envAny = (env ?? {}) as unknown as Record<string, string | undefined>;
	const raw =
		envAny.APP_URL?.trim() ||
		(typeof process !== "undefined" ? process.env?.APP_URL?.trim() : undefined);
	if (raw) {
		return raw.replace(/\/+$/, "");
	}
	return DEFAULT_MONITORING_APP_URL;
}

/**
 * Resolves the target administrator email address for health notifications.
 */
export async function resolveAdminAlertRecipient(env: CloudflareEnv): Promise<string> {
	const envAny = env as unknown as Record<string, string | undefined>;
	const explicit =
		envAny.MAILHUB_ADMIN_EMAIL?.trim() ||
		envAny.ADMIN_ALERT_EMAIL?.trim() ||
		(typeof process !== "undefined" ? process.env?.MAILHUB_ADMIN_EMAIL?.trim() || process.env?.ADMIN_ALERT_EMAIL?.trim() : undefined);

	if (explicit) return explicit;

	// Query first active admin from D1 / Database
	try {
		const db = getDb(env);
		const [adminUser] = await db
			.select({ email: users.email, resetEmail: users.resetEmail })
			.from(users)
			.where(and(eq(users.role, "admin"), eq(users.disabled, false)))
			.limit(1);

		if (adminUser?.resetEmail) return adminUser.resetEmail;
		if (adminUser?.email) return adminUser.email;
	} catch {
		// Table query fallback
	}

	return "admin@orbitsaas.cloud";
}

/**
 * Dispatches an alert email to the admin using openMailer / env.EMAIL.
 */
export async function dispatchAlertEmail(
	env: CloudflareEnv,
	payload: {
		dedupKey?: string;
		dedupTtlSeconds?: number;
		to?: string;
		subject: string;
		html: string;
		text: string;
	},
): Promise<AlertSendResult> {
	const recipient = payload.to || (await resolveAdminAlertRecipient(env));

	// Deduplication check
	if (payload.dedupKey) {
		const suppressed = await isAlertSuppressed(payload.dedupKey, env);
		if (suppressed) {
			return {
				sent: false,
				suppressed: true,
				recipient,
			};
		}
	}

	// Resolve sender identity dynamically (explicit env override -> system sender -> canonical fallback)
	const envAny = env as unknown as Record<string, string | undefined>;
	let senderEmail =
		envAny.MAILHUB_ALERT_FROM?.trim() ||
		(typeof process !== "undefined" ? process.env?.MAILHUB_ALERT_FROM?.trim() : undefined) ||
		"";
	if (!senderEmail) {
		try {
			const systemSender = await pickSystemSender(env);
			if (systemSender?.address) {
				senderEmail = systemSender.address;
			}
		} catch {
			// Best-effort DB lookup; tests without full schema fall back cleanly
		}
	}
	const resolvedAddress = getEmailAddress(senderEmail) || "contact@mail.orbitsaas.cloud";
	const fromAddress = senderEmail.includes("<")
		? senderEmail
		: `MailHub Alerts <${resolvedAddress}>`;
	const messageDomain = resolvedAddress.split("@")[1] || "mail.orbitsaas.cloud";

	const emailMessage = {
		from: fromAddress,
		to: recipient,
		subject: payload.subject,
		html: payload.html,
		text: payload.text,
		headers: {
			"Auto-Submitted": "auto-generated",
			"X-MailHub-Alert": "true",
			"X-Auto-Response-Suppress": "All",
		},
	};

	try {
		let messageId = `<mailhub-${crypto.randomUUID()}@${messageDomain}>`;
		let sent = false;
		let lastError: unknown = null;

		// 1. Cloudflare Workers SendEmail binding if present
		if (env.EMAIL && typeof (env.EMAIL as any).send === "function") {
			try {
				const res = await env.EMAIL.send(emailMessage as any);
				messageId = (res as any)?.messageId || messageId;
				sent = true;
			} catch (cfErr) {
				lastError = cfErr;
				console.warn("[MailHub Alerts] env.EMAIL send failed, attempting provider fallback:", cfErr);
			}
		}

		// 2. Resend / MailHub configured providers fallback (works on Workers Free without send_email binding)
		if (!sent) {
			try {
				const fallbacks = await resolveConfiguredMailHubFallbacks(env);
				// Prefer Resend first for alerts if configured, then any remaining providers
				const orderedFallbacks = [
					...fallbacks.filter((f) => f.provider === "resend"),
					...fallbacks.filter((f) => f.provider !== "resend"),
				];
				for (const candidate of orderedFallbacks) {
					try {
						const res = await sendWithAdapter(
							candidate.provider,
							candidate.credentials,
							{
								from: emailMessage.from,
								to: [emailMessage.to],
								subject: emailMessage.subject,
								html: emailMessage.html,
								text: emailMessage.text,
								headers: emailMessage.headers,
							},
							undefined,
							env,
						);
						messageId = res.providerMessageId || res.messageId || messageId;
						sent = true;
						break;
					} catch (fallbackErr) {
						lastError = fallbackErr;
						console.warn(`[MailHub Alerts] ${candidate.provider} fallback failed:`, fallbackErr);
					}
				}
			} catch (resolveErr) {
				lastError = lastError ?? resolveErr;
				console.warn("[MailHub Alerts] Failed to resolve MailHub fallbacks:", resolveErr);
			}
		}

		// 3. Node.js runtime / Standalone openMailer fallback (SMTP or Cloudflare REST)
		if (!sent) {
			const mailer = openMailer({
				kind:
					envAny.SMTP_URL || process.env.SMTP_URL
						? "smtp"
						: (envAny.CF_TOKEN || process.env.CF_TOKEN) && (envAny.CF_ACCOUNT_ID || process.env.CF_ACCOUNT_ID)
							? "cloudflare"
							: "none",
				...(envAny.SMTP_URL || process.env.SMTP_URL ? { url: envAny.SMTP_URL || process.env.SMTP_URL } : {}),
				...(envAny.CF_TOKEN || process.env.CF_TOKEN
					? { accountId: envAny.CF_ACCOUNT_ID || process.env.CF_ACCOUNT_ID, token: envAny.CF_TOKEN || process.env.CF_TOKEN }
					: {}),
			} as any);

			if (mailer.configured) {
				const res = await mailer.send(emailMessage);
				messageId = res.messageId;
				sent = true;
			} else if (lastError) {
				throw lastError;
			} else {
				console.warn("[MailHub Alerts] Outbound mail not configured. Alert logged to console:\n" + payload.text);
			}
		}

		// Mark deduped after successful transmission
		if (payload.dedupKey && sent) {
			const ttl = payload.dedupTtlSeconds || 86400; // 24 hours default
			await markAlertDispatched(payload.dedupKey, ttl, env);
		}

		return {
			sent: true,
			messageId,
			recipient,
		};
	} catch (error) {
		const errorMsg = (error as Error).message || String(error);
		console.error("[MailHub Alerts] Failed to deliver alert email:", errorMsg);
		return {
			sent: false,
			recipient,
			error: errorMsg,
		};
	}
}
