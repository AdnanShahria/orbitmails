import type { OutboundProviderMessage } from "@/lib/email/outbound-provider-types";
import { ProviderError } from "./error";
import type {
	CloudflareCredentials,
	ProviderAdapter,
	ProviderErrorCode,
	ProviderSendOptions,
	ProviderSendResult,
} from "./types";
import { getEmailAddress } from "@/lib/email/address";
import { CANONICAL_OUTBOUND_SENDER, extractDomain, fetchWithTimeout, mintMessageId, resolveCanonicalOutboundSender, toBase64 } from "./utils";

const DISALLOWED_CLOUDFLARE_HEADERS = new Set([
	"reply-to",
	"from",
	"to",
	"cc",
	"bcc",
	"subject",
]);

function extractCloudflareHeaders(headers?: Record<string, string>): {
	replyTo?: string;
	cleanHeaders?: Record<string, string>;
} {
	if (!headers) return {};

	let replyTo: string | undefined;
	const cleanHeaders: Record<string, string> = {};

	for (const [key, value] of Object.entries(headers)) {
		if (!value) continue;
		const lowerKey = key.toLowerCase();
		if (lowerKey === "reply-to") {
			if (!replyTo) replyTo = value;
			continue;
		}
		if (DISALLOWED_CLOUDFLARE_HEADERS.has(lowerKey)) {
			continue;
		}
		cleanHeaders[key] = value;
	}

	return {
		replyTo,
		cleanHeaders: Object.keys(cleanHeaders).length > 0 ? cleanHeaders : undefined,
	};
}

async function sendViaCloudflareRestApi(
	accountId: string,
	token: string,
	payload: {
		from: string;
		to: string[];
		cc?: string[];
		bcc?: string[];
		replyTo?: string;
		subject: string;
		headers?: Record<string, string>;
		html?: string;
		text?: string;
		attachments?: Array<{
			filename: string;
			type: string;
			content: ArrayBuffer;
			disposition: "attachment" | "inline";
			contentId?: string;
		}>;
	},
	messageId: string,
	timeoutMs = 15000,
): Promise<{ messageId: string }> {
	const extracted = extractCloudflareHeaders(payload.headers);
	const replyTo = payload.replyTo || extracted.replyTo;
	const response = await fetchWithTimeout(
		`https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/email/sending/send`,
		{
			method: "POST",
			headers: {
				Authorization: `Bearer ${token}`,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				from: payload.from,
				to: payload.to,
				...(payload.cc?.length ? { cc: payload.cc } : {}),
				...(payload.bcc?.length ? { bcc: payload.bcc } : {}),
				...(replyTo ? { reply_to: replyTo } : {}),
				subject: payload.subject,
				text: payload.text,
				html: payload.html,
				headers: { ...(extracted.cleanHeaders ?? {}), "Message-ID": messageId },
				attachments: payload.attachments?.map((attachment) => ({
					filename: attachment.filename,
					type: attachment.type,
					content: toBase64(attachment.content),
					disposition: attachment.disposition,
					...(attachment.contentId ? { content_id: attachment.contentId } : {}),
				})),
			}),
		},
		timeoutMs,
	);

	if (!response.ok) {
		const detail = await response.text().catch(() => "");
		const error = new Error(`Cloudflare Email Sending failed (${response.status}): ${detail.slice(0, 300)}`);
		(error as any).statusCode = response.status;
		throw error;
	}

	return { messageId };
}

export class CloudflareEmailAdapter implements ProviderAdapter<CloudflareCredentials> {
	readonly provider = "cloudflare" as const;

	async send(
		credentials: CloudflareCredentials,
		message: OutboundProviderMessage,
		options?: ProviderSendOptions,
		env?: any,
	): Promise<ProviderSendResult> {
		const emailBinding =
			credentials?.emailBinding && typeof credentials.emailBinding.send === "function"
				? credentials.emailBinding
				: env?.EMAIL && typeof env.EMAIL.send === "function"
					? env.EMAIL
					: undefined;

		const processEnv: Record<string, string | undefined> =
			typeof process !== "undefined" && process.env ? process.env : {};
		const cfAccountId = (credentials?.accountId || env?.CF_ACCOUNT_ID || processEnv.CF_ACCOUNT_ID || "").trim();
		let cfToken = (credentials?.token || credentials?.apiKey || env?.CF_TOKEN || processEnv.CF_TOKEN || "").trim();
		if (!cfToken && env?.DB) {
			try {
				const settingsRow = await env.DB.prepare(
					"SELECT cf_token FROM app_settings WHERE id = 'default' LIMIT 1",
				).first();
				if (settingsRow?.cf_token) {
					cfToken = String(settingsRow.cf_token).trim();
				}
			} catch {
				// Best-effort lookup; app_settings may not exist in unit tests
			}
		}

		if (!emailBinding && !(cfAccountId && cfToken)) {
			throw new ProviderError({
				message: "Cloudflare EMAIL binding is not available in environment or credentials",
				code: "AUTHENTICATION_ERROR",
				provider: this.provider,
			});
		}

		const dispatch = (payload: Parameters<NonNullable<CloudflareCredentials["emailBinding"]>["send"]>[0], msgId: string) =>
			emailBinding
				? emailBinding.send(payload)
				: sendViaCloudflareRestApi(cfAccountId, cfToken, payload, msgId, options?.timeoutMs);

		// Keep the sender's own domain when it is already an active Cloudflare sending domain;
		// otherwise normalize to the canonical verified mail.orbitsaas.cloud address (preserving display name & Reply-To).
		const rawFrom = typeof message.from === "string" ? message.from : (message.from as any)?.address || "";
		const senderAddress = getEmailAddress(rawFrom).trim().toLowerCase();
		const senderDomain = senderAddress ? extractDomain(senderAddress) : "";
		let canonicalTarget = CANONICAL_OUTBOUND_SENDER;
		if (senderDomain && env?.DB) {
			try {
				const ownDomainRow = await env.DB.prepare(
					"SELECT hostname FROM domains WHERE hostname = ? AND length(zone_id) = 32 AND status = 'active' AND sending_enabled = 1 LIMIT 1",
				).bind(senderDomain).first();
				if (ownDomainRow?.hostname) {
					canonicalTarget = senderAddress;
				}
			} catch {
				// Fall back to canonical outbound sender
			}
		}
		const canonical = resolveCanonicalOutboundSender(rawFrom, message.headers, canonicalTarget);

		const startTime = performance.now();
		const messageId = canonical.headers["Message-ID"] ?? mintMessageId(canonical.from);
		const attachments = message.attachments?.map((attachment) =>
			attachment.disposition === "inline" && attachment.contentId
				? {
						filename: attachment.filename,
						type: attachment.type,
						content: attachment.content,
						disposition: "inline" as const,
						contentId: attachment.contentId,
				  }
				: {
						filename: attachment.filename,
						type: attachment.type,
						content: attachment.content,
						disposition: "attachment" as const,
				  },
		);

		const buildSendPayload = (fromAddress: string, headersMap?: Record<string, string>) => {
			const { replyTo, cleanHeaders } = extractCloudflareHeaders(headersMap);
			return {
				from: fromAddress,
				to: message.to,
				...(message.cc?.length ? { cc: message.cc } : {}),
				...(message.bcc?.length ? { bcc: message.bcc } : {}),
				...(replyTo ? { replyTo } : {}),
				subject: message.subject,
				headers: cleanHeaders,
				html: message.html,
				text: message.text,
				attachments,
			};
		};

		const sendPayload = buildSendPayload(canonical.from, canonical.headers);

		try {
			const response = await dispatch(sendPayload, messageId);

			const latencyMs = Math.round(performance.now() - startTime);
			const returnedId = response?.messageId ?? messageId;

			return {
				success: true,
				provider: this.provider,
				messageId: returnedId,
				providerMessageId: returnedId,
				timestamp: Date.now(),
				latencyMs,
				raw: response,
			};
		} catch (err) {
			const errMsg = err instanceof Error ? err.message : String(err);
			const lowerErr = errMsg.toLowerCase();
			const isRateLimit =
				lowerErr.includes("rate limit") ||
				lowerErr.includes("quota exceeded") ||
				lowerErr.includes("too many requests") ||
				lowerErr.includes("429");

			if (emailBinding && !isRateLimit && cfAccountId && cfToken) {
				try {
					const restRes = await sendViaCloudflareRestApi(
						cfAccountId,
						cfToken,
						sendPayload,
						messageId,
						options?.timeoutMs,
					);
					const latencyMs = Math.round(performance.now() - startTime);
					const returnedId = restRes?.messageId ?? messageId;
					return {
						success: true,
						provider: this.provider,
						messageId: returnedId,
						providerMessageId: returnedId,
						timestamp: Date.now(),
						latencyMs,
						raw: restRes,
					};
				} catch {
					// Fall through to verified hostname / provider error handling
				}
			}

			if (!isRateLimit && env?.DB) {
				try {
					const row = await env.DB.prepare(
						"SELECT hostname FROM domains WHERE length(zone_id) = 32 AND status = 'active' AND sending_enabled = 1 ORDER BY CASE WHEN hostname = 'mail.orbitsaas.cloud' THEN 0 ELSE 1 END LIMIT 1",
					).first();
					const verifiedHostname = row?.hostname ? String(row.hostname).trim().toLowerCase() : "";

					if (verifiedHostname && !canonical.from.toLowerCase().includes(`@${verifiedHostname}`)) {
						const fallbackCanonical = resolveCanonicalOutboundSender(
							rawFrom,
							message.headers,
							`contact@${verifiedHostname}`,
						);
						const fallbackMsgId = fallbackCanonical.headers["Message-ID"] ?? mintMessageId(fallbackCanonical.from);
						const retryRes = await dispatch(
							buildSendPayload(fallbackCanonical.from, fallbackCanonical.headers),
							fallbackMsgId,
						);
						const latencyMs = Math.round(performance.now() - startTime);
						const returnedId = retryRes?.messageId ?? fallbackMsgId;
						return {
							success: true,
							provider: this.provider,
							messageId: returnedId,
							providerMessageId: returnedId,
							timestamp: Date.now(),
							latencyMs,
							raw: retryRes,
						};
					}
				} catch {
					// Fall through to throw original provider error
				}
			}

			throw this.parseError(err, (err as any)?.statusCode);
		}
	}

	parseError(error: unknown, responseStatus?: number, responseBody?: unknown): ProviderError {
		const message = error instanceof Error ? error.message : String(error);
		const lower = message.toLowerCase();

		let code: ProviderErrorCode = "TRANSIENT_SERVER_ERROR";
		const isUnverifiedDestination =
			lower.includes("destination address is not a verified address") ||
			lower.includes("not a verified address");

		// 1. Quota / Burst limit exceeded
		if (
			lower.includes("rate limit") ||
			lower.includes("quota exceeded") ||
			lower.includes("daily limit") ||
			lower.includes("too many requests") ||
			responseStatus === 429
		) {
			code = "QUOTA_EXCEEDED";
		}
		// 2. Authentication or binding missing
		else if (
			lower.includes("unauthorized") ||
			lower.includes("not enabled") ||
			lower.includes("permission denied") ||
			responseStatus === 401 ||
			responseStatus === 403
		) {
			code = "AUTHENTICATION_ERROR";
		}
		// 3. Unverified destination on Cloudflare Email Routing -> failover to transactional providers
		else if (isUnverifiedDestination) {
			code = "TRANSIENT_SERVER_ERROR";
		}
		// 4. Domain not verified / Invalid sender / Invalid recipient
		else if (
			lower.includes("not verified") ||
			lower.includes("invalid sender") ||
			lower.includes("invalid recipient") ||
			lower.includes("email routing is not configured") ||
			responseStatus === 400
		) {
			code = "INVALID_PAYLOAD";
		}

		return new ProviderError({
			message,
			code,
			provider: this.provider,
			statusCode: responseStatus,
			rawResponse: responseBody,
			cause: error,
		});
	}
}
