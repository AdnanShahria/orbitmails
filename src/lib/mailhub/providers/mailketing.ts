import { getEmailAddress, getEmailDisplayName, parseEmailAddressParts } from "@/lib/email/address";
import type { OutboundProviderMessage } from "@/lib/email/outbound-provider-types";
import { ProviderError } from "./error";
import { sendSmtpMessage, SmtpError } from "./smtp-client";
import type {
	MailketingCredentials,
	ProviderAdapter,
	ProviderErrorCode,
	ProviderSendOptions,
	ProviderSendResult,
} from "./types";
import { fetchWithTimeout, mintMessageId } from "./utils";

export const MAILKETING_API_V2_SEND = "https://api.mailketing.co.id/api/v2/send";
export const MAILKETING_API_V2_CREDITS = "https://api.mailketing.co.id/api/v2/credits";
export const MAILKETING_DEFAULT_SMTP_HOST = "smtp.mailketing.id";
export const MAILKETING_DEFAULT_SMTP_PORT = 587;

const SMTP_AUTH_CODES = new Set([530, 534, 535, 538]);
const SMTP_QUOTA_CODES = new Set([421, 452, 552]);
const SMTP_REJECT_CODES = new Set([500, 501, 502, 503, 504, 550, 551, 553, 554]);

function hasHeaderCaseInsensitive(
	headers: Record<string, string> | undefined,
	targetName: string,
): boolean {
	if (!headers) return false;
	const target = targetName.toLowerCase();
	for (const [key, value] of Object.entries(headers)) {
		if (key.toLowerCase() === target && Boolean(value?.trim())) {
			return true;
		}
	}
	return false;
}

function deduplicateRecipientEmails(message: OutboundProviderMessage): string[] {
	const seen = new Set<string>();
	const result: string[] = [];
	const all = [...(message.to ?? []), ...(message.cc ?? []), ...(message.bcc ?? [])];
	for (const entry of all) {
		const addr = getEmailAddress(entry).trim();
		if (!addr) continue;
		const key = addr.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		result.push(addr);
	}
	return result;
}

function extractCreditsValue(body: unknown): number | undefined {
	if (!body || typeof body !== "object") return undefined;
	const record = body as Record<string, unknown>;
	const data =
		record.data && typeof record.data === "object"
			? (record.data as Record<string, unknown>)
			: undefined;

	const candidates = [
		data?.credits,
		data?.credit,
		data?.balance,
		record.credits,
		record.credit,
		record.balance,
	];

	for (const candidate of candidates) {
		if (typeof candidate === "number" && Number.isFinite(candidate)) {
			return candidate;
		}
		if (typeof candidate === "string" && candidate.trim() !== "") {
			const parsed = Number(candidate);
			if (Number.isFinite(parsed)) return parsed;
		}
	}

	return undefined;
}

export async function checkMailketingCredits(
	apiToken: string,
	timeoutMs = 15000,
): Promise<{ ok: boolean; credits?: number; raw?: unknown; status: number }> {
	const token = String(apiToken ?? "").trim();
	if (!token) {
		return { ok: false, status: 401, raw: { message: "Mailketing API token is missing" } };
	}

	try {
		const response = await fetchWithTimeout(
			MAILKETING_API_V2_CREDITS,
			{
				method: "GET",
				headers: {
					Accept: "application/json",
					"X-Api-Token": token,
					Authorization: `Bearer ${token}`,
				},
			},
			timeoutMs,
		);

		const raw = await response.json().catch(() => null);
		const body = raw as { success?: boolean; status?: string } | null;
		const ok = response.ok && body?.success !== false && body?.status !== "failed";
		const credits = extractCreditsValue(raw);

		return {
			ok,
			...(credits !== undefined ? { credits } : {}),
			raw,
			status: response.status,
		};
	} catch (err) {
		return {
			ok: false,
			status: 0,
			raw: { message: err instanceof Error ? err.message : String(err) },
		};
	}
}

export class MailketingAdapter implements ProviderAdapter<MailketingCredentials> {
	readonly provider = "mailketing" as const;

	async send(
		credentials: MailketingCredentials,
		message: OutboundProviderMessage,
		options?: ProviderSendOptions,
	): Promise<ProviderSendResult> {
		const apiToken = (credentials?.apiToken || credentials?.apiKey || "").trim();
		const hasSmtp = Boolean(credentials?.smtpUser?.trim() && credentials?.smtpPass?.trim());
		const mode = credentials?.transportMode || "auto";

		if (!apiToken && !hasSmtp) {
			throw new ProviderError({
				code: "AUTHENTICATION_ERROR",
				provider: this.provider,
				message: "Mailketing API token or SMTP credentials are missing",
			});
		}

		if (mode === "smtp" && !hasSmtp) {
			throw new ProviderError({
				code: "AUTHENTICATION_ERROR",
				provider: this.provider,
				message: "Mailketing SMTP credentials are missing",
			});
		}

		if (mode === "api" && !apiToken) {
			throw new ProviderError({
				code: "AUTHENTICATION_ERROR",
				provider: this.provider,
				message: "Mailketing API token is missing",
			});
		}

		const hasReplyTo = hasHeaderCaseInsensitive(message.headers, "reply-to");
		const needsSmtpFeatures = Boolean(
			message.attachments?.length ||
				message.cc?.length ||
				message.bcc?.length ||
				hasReplyTo,
		);

		const useSmtp =
			mode === "smtp" ||
			(mode === "auto" && (!apiToken || (hasSmtp && needsSmtpFeatures)));

		if (useSmtp) {
			return this.sendViaSmtp(credentials, message, options);
		}

		try {
			return await this.sendViaHttpApi(credentials, apiToken, message, options);
		} catch (err) {
			const providerError =
				err instanceof ProviderError ? err : this.parseError(err);

			if (
				mode === "auto" &&
				hasSmtp &&
				providerError.code === "TRANSIENT_SERVER_ERROR"
			) {
				return this.sendViaSmtp(credentials, message, options);
			}

			throw providerError;
		}
	}

	private async sendViaSmtp(
		credentials: MailketingCredentials,
		message: OutboundProviderMessage,
		options?: ProviderSendOptions,
	): Promise<ProviderSendResult> {
		const startTime = performance.now();
		try {
			const result = await sendSmtpMessage(
				{
					host: credentials.smtpHost?.trim() || MAILKETING_DEFAULT_SMTP_HOST,
					port: credentials.smtpPort || MAILKETING_DEFAULT_SMTP_PORT,
					secure: credentials.smtpSecure,
					username: credentials.smtpUser!.trim(),
					password: credentials.smtpPass!.trim(),
					timeoutMs: options?.timeoutMs ?? 15000,
				},
				message,
			);
			const latencyMs = Math.round(performance.now() - startTime);
			return {
				success: true,
				provider: this.provider,
				messageId: result.messageId,
				providerMessageId: result.messageId,
				timestamp: Date.now(),
				latencyMs,
				raw: {
					transport: "smtp",
					response: result.response,
					accepted: result.accepted,
				},
			};
		} catch (err) {
			throw this.parseError(err);
		}
	}

	private async sendViaHttpApi(
		credentials: MailketingCredentials,
		apiToken: string,
		message: OutboundProviderMessage,
		options?: ProviderSendOptions,
	): Promise<ProviderSendResult> {
		const recipients = deduplicateRecipientEmails(message);
		if (recipients.length === 0) {
			throw new ProviderError({
				code: "INVALID_PAYLOAD",
				provider: this.provider,
				message: "No recipient email address provided",
			});
		}

		const fromEmail = getEmailAddress(message.from).trim();
		const parsedFrom = parseEmailAddressParts(message.from);
		const fromName =
			parsedFrom.name?.trim() ||
			credentials.fromName?.trim() ||
			getEmailDisplayName(message.from) ||
			fromEmail.split("@")[0] ||
			"Sender";
		const content = message.html || message.text || "";
		const endpoint = credentials.apiEndpoint?.trim() || MAILKETING_API_V2_SEND;
		const timeoutMs = options?.timeoutMs ?? 15000;
		const messageId =
			message.headers?.["Message-ID"] ??
			message.headers?.["message-id"] ??
			mintMessageId(message.from);

		const startTime = performance.now();
		const responses: unknown[] = [];
		let providerMessageId = messageId;

		for (const recipient of recipients) {
			let response: Response;
			try {
				response = await fetchWithTimeout(
					endpoint,
					{
						method: "POST",
						headers: {
							"Content-Type": "application/json",
							Accept: "application/json",
							"X-Api-Token": apiToken,
							Authorization: `Bearer ${apiToken}`,
						},
						body: JSON.stringify({
							from_name: fromName,
							from_email: fromEmail,
							subject: message.subject,
							recipient,
							content,
						}),
					},
					timeoutMs,
				);
			} catch (err) {
				const latencyMs = Math.round(performance.now() - startTime);
				throw this.parseError(err, undefined, { latencyMs });
			}

			const body = (await response.json().catch(() => null)) as {
				success?: boolean;
				status?: string;
				message?: string;
				error?: string;
				response?: string;
				message_id?: string;
				data?: { message_id?: string };
			} | null;

			if (!response.ok || body?.success === false || body?.status === "failed") {
				const errMsg =
					body?.message ||
					body?.error ||
					body?.response ||
					`Mailketing HTTP error ${response.status}`;
				throw this.parseError(new Error(errMsg), response.status, body);
			}

			const returnedId = body?.data?.message_id || body?.message_id;
			if (returnedId) {
				providerMessageId = String(returnedId);
			}
			responses.push(body);
		}

		const latencyMs = Math.round(performance.now() - startTime);
		return {
			success: true,
			provider: this.provider,
			messageId,
			providerMessageId,
			timestamp: Date.now(),
			latencyMs,
			raw: responses.length === 1 ? responses[0] : responses,
		};
	}

	parseError(error: unknown, responseStatus?: number, responseBody?: unknown): ProviderError {
		if (error instanceof SmtpError) {
			const message = error.message || "SMTP error";
			const smtpCode = error.smtpCode;
			let code: ProviderErrorCode = "TRANSIENT_SERVER_ERROR";

			if (smtpCode !== undefined && SMTP_AUTH_CODES.has(smtpCode)) {
				code = "AUTHENTICATION_ERROR";
			} else if (
				(smtpCode !== undefined && SMTP_QUOTA_CODES.has(smtpCode)) ||
				/quota|credit|limit|rate/i.test(message)
			) {
				code = "QUOTA_EXCEEDED";
			} else if (smtpCode !== undefined && SMTP_REJECT_CODES.has(smtpCode)) {
				code = /sender|auth|unverified|verified|domain|forbidden/i.test(message)
					? "AUTHENTICATION_ERROR"
					: "INVALID_PAYLOAD";
			} else if (
				(smtpCode !== undefined && smtpCode >= 400 && smtpCode < 500) ||
				/timeout|abort/i.test(message)
			) {
				code = "TRANSIENT_SERVER_ERROR";
			}

			return new ProviderError({
				message,
				code,
				provider: this.provider,
				statusCode: smtpCode,
				rawResponse: {
					transport: "smtp",
					smtpCode,
					enhancedCode: error.enhancedCode,
					command: error.command,
				},
				cause: error,
			});
		}

		const raw = (responseBody || {}) as {
			message?: string;
			error?: string;
			response?: string;
			statusCode?: number;
			status_code?: number;
			code?: number;
		};
		const status =
			responseStatus ??
			(typeof raw.statusCode === "number" ? raw.statusCode : undefined) ??
			(typeof raw.status_code === "number" ? raw.status_code : undefined) ??
			(typeof raw.code === "number" ? raw.code : undefined);
		const errMessage =
			raw.message ||
			raw.error ||
			raw.response ||
			(error instanceof Error ? error.message : String(error));

		let code: ProviderErrorCode = "TRANSIENT_SERVER_ERROR";

		if (
			status === 402 ||
			status === 429 ||
			/no credits|credit|quota|rate limit|top up/i.test(errMessage)
		) {
			code = "QUOTA_EXCEEDED";
		} else if (
			status === 401 ||
			status === 403 ||
			/unauthorized|api token|wrong api|unknown sender|not verified|auth/i.test(errMessage)
		) {
			code = "AUTHENTICATION_ERROR";
		} else if (
			status === 400 ||
			status === 422 ||
			/invalid|required|validation/i.test(errMessage)
		) {
			code = "INVALID_PAYLOAD";
		} else if (!status || status >= 500 || /timeout|abort/i.test(errMessage)) {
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
