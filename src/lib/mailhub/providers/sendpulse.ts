import { getEmailAddress, getEmailDisplayName } from "@/lib/email/address";
import type { OutboundProviderMessage } from "@/lib/email/outbound-provider-types";
import { ProviderError } from "./error";
import type {
	ProviderAdapter,
	ProviderErrorCode,
	ProviderSendOptions,
	ProviderSendResult,
	SendPulseCredentials,
} from "./types";
import { fetchWithTimeout, mintMessageId, toBase64 } from "./utils";

const SENDPULSE_ENDPOINT = "https://api.sendpulse.com/smtp/emails";
const SENDPULSE_OAUTH_ENDPOINT = "https://api.sendpulse.com/oauth/access_token";

let cachedOAuthToken: { key: string; token: string; expiresAt: number } | null = null;

async function resolveSendPulseBearerToken(
	credentials: SendPulseCredentials,
	timeoutMs = 10000,
): Promise<string> {
	const rawKey = credentials?.apiKey?.trim() || "";
	const userId = (credentials as any)?.apiUserId?.trim?.() || "";
	const secret = (credentials as any)?.apiSecret?.trim?.() || "";

	// Support `client_id:client_secret` packed in apiKey, or explicit apiUserId + apiSecret
	let oauthId = userId;
	let oauthSecret = secret;
	if (!oauthId && !oauthSecret && rawKey.includes(":") && !rawKey.startsWith("sp_")) {
		const idx = rawKey.indexOf(":");
		oauthId = rawKey.slice(0, idx).trim();
		oauthSecret = rawKey.slice(idx + 1).trim();
	}

	if (oauthId && oauthSecret) {
		const cacheKey = `${oauthId}:${oauthSecret.slice(0, 6)}`;
		if (cachedOAuthToken && cachedOAuthToken.key === cacheKey && Date.now() < cachedOAuthToken.expiresAt) {
			return cachedOAuthToken.token;
		}
		const tokenRes = await fetchWithTimeout(
			SENDPULSE_OAUTH_ENDPOINT,
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					grant_type: "client_credentials",
					client_id: oauthId,
					client_secret: oauthSecret,
				}),
			},
			timeoutMs,
		);
		const tokenData = (await tokenRes.json().catch(() => null)) as {
			access_token?: string;
			expires_in?: number;
			message?: string;
		} | null;
		if (!tokenRes.ok || !tokenData?.access_token) {
			throw new ProviderError({
				message: tokenData?.message || `SendPulse OAuth failed (${tokenRes.status})`,
				code: "AUTHENTICATION_ERROR",
				provider: "sendpulse",
				statusCode: tokenRes.status,
				rawResponse: tokenData,
			});
		}
		const ttlMs = Math.max(60, Number(tokenData.expires_in || 3600) - 60) * 1000;
		cachedOAuthToken = { key: cacheKey, token: tokenData.access_token, expiresAt: Date.now() + ttlMs };
		return tokenData.access_token;
	}

	return rawKey;
}

function toSendPulseRecipient(addr: string): { email: string; name?: string } {
	const email = getEmailAddress(addr);
	const name = getEmailDisplayName(addr);
	return name ? { email, name } : { email };
}

/**
 * SendPulse transactional SMTP REST adapter.
 * Supports both static API key (`sp_apikey_...`) and OAuth (`SENDPULSE_API_USER_ID` + `SENDPULSE_API_SECRET`).
 */
export class SendPulseAdapter implements ProviderAdapter<SendPulseCredentials> {
	readonly provider = "sendpulse" as const;

	async send(
		credentials: SendPulseCredentials,
		message: OutboundProviderMessage,
		options?: ProviderSendOptions,
	): Promise<ProviderSendResult> {
		const hasOAuth = Boolean((credentials as any)?.apiUserId?.trim?.() && (credentials as any)?.apiSecret?.trim?.());
		if (!credentials?.apiKey?.trim() && !hasOAuth) {
			throw new ProviderError({
				message: "SendPulse API key is missing or empty",
				code: "AUTHENTICATION_ERROR",
				provider: this.provider,
			});
		}

		const bearerToken = await resolveSendPulseBearerToken(credentials, options?.timeoutMs ?? 10000);
		const senderEmail = getEmailAddress(message.from);
		const senderName = getEmailDisplayName(message.from);
		const messageId = message.headers?.["Message-ID"] ?? mintMessageId(message.from);

		const emailPayload: Record<string, any> = {
			subject: message.subject,
			from: senderName ? { name: senderName, email: senderEmail } : { email: senderEmail },
			to: message.to.map(toSendPulseRecipient),
			...(message.cc?.length ? { cc: message.cc.map(toSendPulseRecipient) } : {}),
			...(message.bcc?.length ? { bcc: message.bcc.map(toSendPulseRecipient) } : {}),
			...(message.text ? { text: message.text } : {}),
			...(message.html
				? { html: toBase64(new TextEncoder().encode(message.html).buffer as ArrayBuffer) }
				: {}),
			...(message.attachments?.length
				? {
						attachments_binary: Object.fromEntries(
							message.attachments.map((att) => [att.filename, toBase64(att.content)]),
						),
					}
				: {}),
		};

		const startTime = performance.now();
		let response: Response;

		try {
			response = await fetchWithTimeout(
				SENDPULSE_ENDPOINT,
				{
					method: "POST",
					headers: {
						Authorization: `Bearer ${bearerToken}`,
						"Content-Type": "application/json",
						Accept: "application/json",
					},
					body: JSON.stringify({ email: emailPayload }),
				},
				options?.timeoutMs ?? 15000,
			);
		} catch (err) {
			const latencyMs = Math.round(performance.now() - startTime);
			throw this.parseError(err, undefined, { latencyMs });
		}

		const latencyMs = Math.round(performance.now() - startTime);
		const data = (await response.json().catch(() => null)) as {
			result?: boolean;
			is_error?: boolean;
			id?: string;
			message?: string;
			error_code?: number;
		} | null;

		if (!response.ok || data?.result === false || data?.is_error === true) {
			throw this.parseError(
				new Error(data?.message ?? `SendPulse HTTP error ${response.status}`),
				response.status,
				data,
			);
		}

		return {
			success: true,
			provider: this.provider,
			messageId,
			providerMessageId: data?.id ? String(data.id) : messageId,
			timestamp: Date.now(),
			latencyMs,
			raw: data,
		};
	}

	parseError(error: unknown, responseStatus?: number, responseBody?: unknown): ProviderError {
		const raw = (responseBody || {}) as {
			message?: string;
			error?: string;
			error_code?: number;
		};
		const status = responseStatus;
		const errMessage = raw.message || raw.error || (error instanceof Error ? error.message : String(error));
		const lowerMsg = errMessage.toLowerCase();

		let code: ProviderErrorCode = "TRANSIENT_SERVER_ERROR";

		if (
			status === 429 ||
			status === 402 ||
			lowerMsg.includes("quota") ||
			lowerMsg.includes("limit") ||
			lowerMsg.includes("too many requests")
		) {
			code = "QUOTA_EXCEEDED";
		} else if (
			status === 401 ||
			status === 403 ||
			lowerMsg.includes("unauthorized") ||
			lowerMsg.includes("invalid token") ||
			lowerMsg.includes("api key") ||
			lowerMsg.includes("authentication") ||
			lowerMsg.includes("not verified") ||
			lowerMsg.includes("unverified") ||
			lowerMsg.includes("sender")
		) {
			code = "AUTHENTICATION_ERROR";
		} else if (
			status === 400 ||
			status === 422 ||
			lowerMsg.includes("invalid") ||
			lowerMsg.includes("recipient") ||
			lowerMsg.includes("empty")
		) {
			code = "INVALID_PAYLOAD";
		} else if (!status || status >= 500 || lowerMsg.includes("abort") || lowerMsg.includes("timeout")) {
			code = "TRANSIENT_SERVER_ERROR";
		}

		return new ProviderError({
			message: errMessage,
			code,
			provider: this.provider,
			statusCode: status,
			rawResponse: responseBody,
			cause: error,
		});
	}
}
