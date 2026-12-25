import { getEmailAddress, parseEmailAddressParts } from "@/lib/email/address";
import type { OutboundProviderMessage } from "@/lib/email/outbound-provider-types";
import { extractDomain, mintMessageId, toBase64 } from "./utils";

export interface CloudflareReadableSocket {
	readable: ReadableStream<Uint8Array>;
	writable: WritableStream<Uint8Array>;
	close(): Promise<void>;
	startTls(options?: { expectedServerHostname?: string }): CloudflareReadableSocket;
}

export type CloudflareSocketConnect = (
	address: { hostname: string; port: number },
	options: { secureTransport: "on" | "off" | "starttls"; allowHalfOpen: boolean },
) => CloudflareReadableSocket | Socket;

export interface SmtpConnectionConfig {
	host: string;
	port: number;
	secure?: boolean;
	username: string;
	password: string;
	timeoutMs?: number;
	ehloDomain?: string;
	socketConnect?: CloudflareSocketConnect;
}

export interface SmtpSendResult {
	messageId: string;
	response: string;
	accepted: string[];
}

export class SmtpError extends Error {
	readonly smtpCode?: number;
	readonly enhancedCode?: string;
	readonly command?: string;

	constructor(
		message: string,
		options?: {
			smtpCode?: number;
			enhancedCode?: string;
			command?: string;
			cause?: unknown;
		},
	) {
		super(message);
		this.name = "SmtpError";
		this.smtpCode = options?.smtpCode;
		this.enhancedCode = options?.enhancedCode;
		this.command = options?.command;
		if (options?.cause !== undefined) {
			this.cause = options.cause;
		}
	}
}

const RESERVED_HEADERS = new Set([
	"from",
	"to",
	"cc",
	"bcc",
	"subject",
	"message-id",
	"content-type",
	"mime-version",
	"reply-to",
]);

function sanitizeHeaderValue(value: string): string {
	return String(value ?? "").replace(/[\r\n]+/g, " ").trim();
}

function sanitizeEnvelopeAddress(address: string): string {
	return String(address ?? "").replace(/[\r\n<>]+/g, "").trim();
}

function sanitizeEhloDomain(domain: string): string {
	return String(domain ?? "").replace(/[\r\n\s]+/g, "").trim();
}

function sanitizeFilename(filename: string): string {
	return sanitizeHeaderValue(filename).replace(/["\\]/g, "_") || "attachment";
}

function toMailboxInput(raw: string): { addr: string; name?: string } | null {
	const sanitized = sanitizeHeaderValue(raw);
	if (!sanitized) return null;
	const parts = parseEmailAddressParts(sanitized);
	const addr = sanitizeEnvelopeAddress(parts.address);
	if (!addr) return null;
	const name = parts.name ? sanitizeHeaderValue(parts.name) : undefined;
	return name ? { addr, name } : { addr };
}

function encodeBase64Utf8(value: string): string {
	const bytes = new TextEncoder().encode(value);
	const copy = new Uint8Array(bytes.byteLength);
	copy.set(bytes);
	return toBase64(copy.buffer);
}

function findHeaderValue(
	headers: Record<string, string> | undefined,
	name: string,
): string | undefined {
	if (!headers) return undefined;
	const target = name.toLowerCase();
	for (const [key, value] of Object.entries(headers)) {
		if (key.toLowerCase() === target && value) {
			return value;
		}
	}
	return undefined;
}

function collectRecipients(message: OutboundProviderMessage): string[] {
	const seen = new Set<string>();
	const recipients: string[] = [];
	const all = [...(message.to ?? []), ...(message.cc ?? []), ...(message.bcc ?? [])];
	for (const raw of all) {
		const addr = sanitizeEnvelopeAddress(getEmailAddress(raw));
		if (!addr) continue;
		const key = addr.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		recipients.push(addr);
	}
	return recipients;
}

function normalizeCrlf(input: string): string {
	return input.replace(/\r?\n/g, "\r\n");
}

function dotStuffSmtpData(rawMime: string): string {
	let data = normalizeCrlf(rawMime);
	if (data.startsWith(".")) {
		data = `.${data}`;
	}
	data = data.replace(/\r\n\./g, "\r\n..");
	if (!data.endsWith("\r\n")) {
		data += "\r\n";
	}
	return `${data}.\r\n`;
}

function formatMailboxHeader(entry: { addr: string; name?: string }): string {
	if (!entry.name) return entry.addr;
	const escaped = entry.name.replace(/["\\]/g, "\\$&");
	return /^[\x20-\x7e]+$/.test(entry.name)
		? `"${escaped}" <${entry.addr}>`
		: `=?UTF-8?B?${encodeBase64Utf8(entry.name)}?= <${entry.addr}>`;
}

function foldBase64(b64: string): string {
	return b64.match(/.{1,76}/g)?.join("\r\n") ?? b64;
}

function encodeSubjectHeader(subject: string): string {
	const clean = sanitizeHeaderValue(subject);
	return /^[\x20-\x7e]*$/.test(clean)
		? clean
		: `=?UTF-8?B?${encodeBase64Utf8(clean)}?=`;
}

function makeBoundary(label: string): string {
	const rand = Math.random().toString(36).slice(2, 12);
	return `----=_OrbitMails_${label}_${Date.now().toString(36)}_${rand}`;
}

export function buildSmtpMimeMessage(
	message: OutboundProviderMessage,
	explicitMessageId?: string,
): { rawMime: string; messageId: string } {
	const fromMailbox = toMailboxInput(message.from);
	if (!fromMailbox) {
		throw new SmtpError("Invalid or missing From address", { command: "MIME" });
	}

	const toMailboxes = (message.to ?? [])
		.map(toMailboxInput)
		.filter((entry): entry is { addr: string; name?: string } => entry !== null);
	const ccMailboxes = (message.cc ?? [])
		.map(toMailboxInput)
		.filter((entry): entry is { addr: string; name?: string } => entry !== null);

	const messageId =
		sanitizeHeaderValue(
			explicitMessageId ??
				findHeaderValue(message.headers, "message-id") ??
				mintMessageId(fromMailbox.addr),
		) || mintMessageId(fromMailbox.addr);

	const headerLines: string[] = [
		`From: ${formatMailboxHeader(fromMailbox)}`,
		...(toMailboxes.length > 0 ? [`To: ${toMailboxes.map(formatMailboxHeader).join(", ")}`] : []),
		...(ccMailboxes.length > 0 ? [`Cc: ${ccMailboxes.map(formatMailboxHeader).join(", ")}`] : []),
		// Intentionally omit BCC from transmitted MIME headers; BCC recipients are only sent via RCPT TO.
	];

	const replyToRaw =
		message.headers?.["Reply-To"] ??
		message.headers?.["reply-to"] ??
		findHeaderValue(message.headers, "reply-to");
	if (replyToRaw) {
		const replyToMailbox = toMailboxInput(replyToRaw);
		if (replyToMailbox) {
			headerLines.push(`Reply-To: ${formatMailboxHeader(replyToMailbox)}`);
		}
	}

	headerLines.push(`Subject: ${encodeSubjectHeader(message.subject)}`);
	headerLines.push(`Date: ${new Date().toUTCString()}`);
	headerLines.push(`Message-ID: ${messageId}`);
	headerLines.push("MIME-Version: 1.0");

	if (message.headers) {
		for (const [rawKey, rawValue] of Object.entries(message.headers)) {
			const key = sanitizeHeaderValue(rawKey);
			if (!key || RESERVED_HEADERS.has(key.toLowerCase())) continue;
			const value = sanitizeHeaderValue(rawValue);
			if (!value) continue;
			headerLines.push(`${key}: ${value}`);
		}
	}

	const hasText = typeof message.text === "string" && message.text.length > 0;
	const hasHtml = typeof message.html === "string" && message.html.length > 0;
	const attachments = message.attachments ?? [];

	let bodyPart: string;
	if (hasText && hasHtml) {
		const altBoundary = makeBoundary("alt");
		bodyPart = [
			`Content-Type: multipart/alternative; boundary="${altBoundary}"`,
			"",
			`--${altBoundary}`,
			'Content-Type: text/plain; charset="utf-8"',
			"Content-Transfer-Encoding: base64",
			"",
			foldBase64(encodeBase64Utf8(message.text!)),
			`--${altBoundary}`,
			'Content-Type: text/html; charset="utf-8"',
			"Content-Transfer-Encoding: base64",
			"",
			foldBase64(encodeBase64Utf8(message.html!)),
			`--${altBoundary}--`,
		].join("\r\n");
	} else if (hasHtml) {
		bodyPart = [
			'Content-Type: text/html; charset="utf-8"',
			"Content-Transfer-Encoding: base64",
			"",
			foldBase64(encodeBase64Utf8(message.html!)),
		].join("\r\n");
	} else {
		bodyPart = [
			'Content-Type: text/plain; charset="utf-8"',
			"Content-Transfer-Encoding: base64",
			"",
			foldBase64(encodeBase64Utf8(message.text ?? "")),
		].join("\r\n");
	}

	let rawMime: string;
	if (attachments.length === 0) {
		rawMime = `${headerLines.join("\r\n")}\r\n${bodyPart}`;
	} else {
		const mixedBoundary = makeBoundary("mixed");
		const parts: string[] = [
			`--${mixedBoundary}`,
			bodyPart,
		];
		for (const attachment of attachments) {
			const filename = sanitizeFilename(attachment.filename);
			const isInline = attachment.disposition === "inline";
			const contentType = sanitizeHeaderValue(attachment.type) || "application/octet-stream";
			const disp = isInline ? "inline" : "attachment";
			const attLines = [
				`--${mixedBoundary}`,
				`Content-Type: ${contentType}; name="${filename}"`,
				`Content-Disposition: ${disp}; filename="${filename}"`,
				"Content-Transfer-Encoding: base64",
			];
			if (isInline && attachment.contentId) {
				attLines.push(`Content-ID: ${sanitizeHeaderValue(attachment.contentId)}`);
			}
			attLines.push("", foldBase64(toBase64(attachment.content)));
			parts.push(attLines.join("\r\n"));
		}
		parts.push(`--${mixedBoundary}--`);
		rawMime = [
			...headerLines,
			`Content-Type: multipart/mixed; boundary="${mixedBoundary}"`,
			"",
			...parts,
		].join("\r\n");
	}

	return {
		rawMime: normalizeCrlf(rawMime),
		messageId,
	};
}

interface SmtpResponse {
	code: number;
	enhancedCode?: string;
	lines: string[];
	text: string;
}

class SmtpSocketSession {
	private socket: CloudflareReadableSocket;
	private reader: ReadableStreamDefaultReader<Uint8Array>;
	private writer: WritableStreamDefaultWriter<Uint8Array>;
	private decoder = new TextDecoder("utf-8", { fatal: false });
	private encoder = new TextEncoder();
	private lineBuffer = "";
	private deadline: number;

	constructor(socket: CloudflareReadableSocket, timeoutMs: number) {
		this.socket = socket;
		this.reader = socket.readable.getReader();
		this.writer = socket.writable.getWriter();
		this.deadline = Date.now() + timeoutMs;
	}

	private remainingMs(command?: string): number {
		const remaining = this.deadline - Date.now();
		if (remaining <= 0) {
			throw new SmtpError("SMTP operation timed out", { command });
		}
		return remaining;
	}

	private async withTimeout<T>(promise: Promise<T>, command?: string): Promise<T> {
		const ms = this.remainingMs(command);
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			return await Promise.race([
				promise,
				new Promise<never>((_, reject) => {
					timer = setTimeout(() => {
						reject(new SmtpError(`SMTP timeout after ${ms}ms`, { command }));
					}, ms);
				}),
			]);
		} finally {
			if (timer !== undefined) {
				clearTimeout(timer);
			}
		}
	}

	async upgradeToTls(expectedServerHostname?: string): Promise<void> {
		try {
			this.reader.releaseLock();
		} catch {
			// Best-effort release before upgrade.
		}
		try {
			this.writer.releaseLock();
		} catch {
			// Best-effort release before upgrade.
		}

		const upgraded = expectedServerHostname
			? this.socket.startTls({ expectedServerHostname })
			: this.socket.startTls();
		this.socket = upgraded;
		this.decoder = new TextDecoder("utf-8", { fatal: false });
		this.lineBuffer = "";
		this.reader = upgraded.readable.getReader();
		this.writer = upgraded.writable.getWriter();
	}

	async writeRaw(payload: string, commandLabel?: string): Promise<void> {
		const bytes = this.encoder.encode(payload);
		await this.withTimeout(this.writer.write(bytes), commandLabel);
	}

	async readLine(command?: string): Promise<string> {
		while (true) {
			const newlineIndex = this.lineBuffer.indexOf("\n");
			if (newlineIndex !== -1) {
				const rawLine = this.lineBuffer.slice(0, newlineIndex);
				this.lineBuffer = this.lineBuffer.slice(newlineIndex + 1);
				return rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
			}

			const { value, done } = await this.withTimeout(this.reader.read(), command);
			if (done) {
				if (this.lineBuffer.length > 0) {
					const trailing = this.lineBuffer;
					this.lineBuffer = "";
					return trailing.endsWith("\r") ? trailing.slice(0, -1) : trailing;
				}
				throw new SmtpError("SMTP server closed connection unexpectedly", { command });
			}
			if (value && value.byteLength > 0) {
				this.lineBuffer += this.decoder.decode(value, { stream: true });
			}
		}
	}

	async readResponse(command?: string): Promise<SmtpResponse> {
		const lines: string[] = [];
		let code = 0;

		while (true) {
			const line = await this.readLine(command);
			lines.push(line);
			const match = line.match(/^(\d{3})( |$)/);
			if (match) {
				code = Number(match[1]);
				break;
			}
		}

		const text = lines.join("\n");
		const enhancedMatch = text.match(/\b([245]\.\d{1,3}\.\d{1,3})\b/);
		return {
			code,
			enhancedCode: enhancedMatch?.[1],
			lines,
			text,
		};
	}

	async command(line: string, expectedCodes: number[], label?: string): Promise<SmtpResponse> {
		const cmdLabel = label ?? line.split(" ")[0];
		await this.writeRaw(`${line}\r\n`, cmdLabel);
		const response = await this.readResponse(cmdLabel);
		if (!expectedCodes.includes(response.code)) {
			throw new SmtpError(`SMTP ${cmdLabel} failed: ${response.text}`, {
				smtpCode: response.code,
				enhancedCode: response.enhancedCode,
				command: cmdLabel,
			});
		}
		return response;
	}

	async close(): Promise<void> {
		try {
			await this.writer.close();
		} catch {
			// Ignore close errors.
		}
		try {
			await this.socket.close();
		} catch {
			// Ignore close errors.
		}
	}
}

function supportsAuthPlain(ehloResponse: SmtpResponse): boolean {
	for (const line of ehloResponse.lines) {
		const match = line.match(/^250[- ]AUTH[= ](.+)$/i);
		if (match) {
			const mechanisms = match[1].toUpperCase().split(/\s+/);
			if (mechanisms.includes("PLAIN")) return true;
		}
	}
	return false;
}

async function resolveCloudflareSocketConnect(
	customConnect?: CloudflareSocketConnect,
): Promise<CloudflareSocketConnect | null> {
	if (customConnect) return customConnect;
	try {
		const moduleName = "cloudflare:sockets";
		const sockets = (await import(
			/* webpackIgnore: true */
			/* @vite-ignore */
			moduleName
		)) as { connect: CloudflareSocketConnect };
		return typeof sockets?.connect === "function" ? sockets.connect : null;
	} catch {
		return null;
	}
}

async function sendViaCloudflareSocket(
	connect: CloudflareSocketConnect,
	config: SmtpConnectionConfig,
	fromAddr: string,
	recipients: string[],
	rawMime: string,
	messageId: string,
	timeoutMs: number,
): Promise<SmtpSendResult> {
	const useImplicitTls = config.secure ?? config.port === 465;
	const ehloDomain =
		sanitizeEhloDomain(config.ehloDomain ?? "") ||
		extractDomain(fromAddr) ||
		"mail.orbitsaas.cloud";

	const socket = connect(
		{ hostname: config.host, port: config.port },
		{
			secureTransport: useImplicitTls ? "on" : "starttls",
			allowHalfOpen: false,
		},
	) as CloudflareReadableSocket;

	const session = new SmtpSocketSession(socket, timeoutMs);
	const accepted: string[] = [];

	try {
		const greeting = await session.readResponse("GREETING");
		if (greeting.code !== 220) {
			throw new SmtpError(`SMTP greeting failed: ${greeting.text}`, {
				smtpCode: greeting.code,
				enhancedCode: greeting.enhancedCode,
				command: "GREETING",
			});
		}

		let ehloResponse = await session.command(`EHLO ${ehloDomain}`, [250], "EHLO");

		if (!useImplicitTls) {
			await session.command("STARTTLS", [220], "STARTTLS");
			await session.upgradeToTls();
			ehloResponse = await session.command(`EHLO ${ehloDomain}`, [250], "EHLO");
		}

		if (supportsAuthPlain(ehloResponse)) {
			const authToken = encodeBase64Utf8(`\0${config.username}\0${config.password}`);
			await session.command(`AUTH PLAIN ${authToken}`, [235], "AUTH PLAIN");
		} else {
			await session.command("AUTH LOGIN", [334], "AUTH LOGIN");
			await session.command(
				encodeBase64Utf8(config.username),
				[334],
				"AUTH LOGIN (username)",
			);
			await session.command(
				encodeBase64Utf8(config.password),
				[235],
				"AUTH LOGIN (password)",
			);
		}

		await session.command(`MAIL FROM:<${fromAddr}>`, [250], "MAIL FROM");

		for (const recipient of recipients) {
			await session.command(`RCPT TO:<${recipient}>`, [250, 251], "RCPT TO");
			accepted.push(recipient);
		}

		await session.command("DATA", [354], "DATA");
		await session.writeRaw(dotStuffSmtpData(rawMime), "DATA");
		const dataResponse = await session.readResponse("DATA");
		if (dataResponse.code !== 250) {
			throw new SmtpError(`SMTP DATA rejected: ${dataResponse.text}`, {
				smtpCode: dataResponse.code,
				enhancedCode: dataResponse.enhancedCode,
				command: "DATA",
			});
		}

		try {
			await session.command("QUIT", [221], "QUIT");
		} catch {
			// Best-effort QUIT; delivery is already accepted.
		}

		return {
			messageId,
			response: dataResponse.text,
			accepted,
		};
	} finally {
		await session.close();
	}
}

async function sendViaNodemailerFallback(
	config: SmtpConnectionConfig,
	fromAddr: string,
	recipients: string[],
	rawMime: string,
	messageId: string,
	timeoutMs: number,
): Promise<SmtpSendResult> {
	const mod = "nodemailer";
	const nodemailer = (await import(
		/* webpackIgnore: true */
		/* @vite-ignore */
		mod
	)) as typeof import("nodemailer");

	const transport = nodemailer.createTransport({
		host: config.host,
		port: config.port,
		secure: config.secure ?? config.port === 465,
		auth: {
			user: config.username,
			pass: config.password,
		},
		connectionTimeout: timeoutMs,
		socketTimeout: timeoutMs,
	});

	try {
		const info = await transport.sendMail({
			envelope: {
				from: fromAddr,
				to: recipients,
			},
			raw: rawMime,
		});
		const accepted = Array.isArray(info.accepted)
			? info.accepted.map((item) => String(item))
			: recipients;
		return {
			messageId: info.messageId || messageId,
			response: String(info.response ?? ""),
			accepted,
		};
	} catch (err) {
		if (err instanceof SmtpError) throw err;
		const e = err as {
			message?: string;
			responseCode?: number;
			code?: string;
			command?: string;
			response?: string;
		};
		const enhancedMatch = String(e?.response ?? e?.message ?? "").match(
			/\b([245]\.\d{1,3}\.\d{1,3})\b/,
		);
		throw new SmtpError(e?.message || String(err), {
			smtpCode: typeof e?.responseCode === "number" ? e.responseCode : undefined,
			enhancedCode: enhancedMatch?.[1],
			command: typeof e?.command === "string" ? e.command : undefined,
			cause: err,
		});
	} finally {
		try {
			transport.close();
		} catch {
			// Ignore close errors.
		}
	}
}

export async function sendSmtpMessage(
	config: SmtpConnectionConfig,
	message: OutboundProviderMessage,
): Promise<SmtpSendResult> {
	const timeoutMs = config.timeoutMs ?? 15000;
	const fromAddr = sanitizeEnvelopeAddress(getEmailAddress(message.from));
	if (!fromAddr) {
		throw new SmtpError("Invalid or missing sender email address", {
			command: "MAIL FROM",
		});
	}

	const recipients = collectRecipients(message);
	if (recipients.length === 0) {
		throw new SmtpError("No valid recipients provided", {
			command: "RCPT TO",
		});
	}

	const { rawMime, messageId } = buildSmtpMimeMessage(message);

	const socketConnect = await resolveCloudflareSocketConnect(config.socketConnect);
	if (socketConnect) {
		return sendViaCloudflareSocket(
			socketConnect,
			config,
			fromAddr,
			recipients,
			rawMime,
			messageId,
			timeoutMs,
		);
	}

	return sendViaNodemailerFallback(
		config,
		fromAddr,
		recipients,
		rawMime,
		messageId,
		timeoutMs,
	);
}
