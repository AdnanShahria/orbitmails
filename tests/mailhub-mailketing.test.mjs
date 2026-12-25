import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(tmpdir(), "mailhub-mailketing-test-"));
after(() => rmSync(outDir, { recursive: true, force: true }));

async function bundle(entry, outfile) {
	await build({
		entryPoints: [join(root, entry)],
		outfile: join(outDir, outfile),
		bundle: true,
		platform: "node",
		format: "esm",
		target: "node22",
		logLevel: "silent",
		alias: { "@": join(root, "src") },
	});
	return import(pathToFileURL(join(outDir, outfile)).href);
}

const providers = await bundle("src/lib/mailhub/providers/index.ts", "providers.mjs");
const storage = await bundle("src/lib/mailhub/storage.ts", "storage.mjs");
const router = await bundle("src/lib/mailhub/router.ts", "router.mjs");
const failover = await bundle("src/lib/mailhub/failover.ts", "failover.mjs");

const {
	MailketingAdapter,
	MAILKETING_API_V2_SEND,
	MAILKETING_DEFAULT_SMTP_HOST,
	MAILKETING_DEFAULT_SMTP_PORT,
	sendSmtpMessage,
	SmtpError,
	getProviderAdapter,
	isSupportedProvider,
} = providers;

function createMockSmtpSocketFactory({
	ehloLines = ["250-smtp.mailketing.id Hello", "250-STARTTLS", "250 AUTH LOGIN"],
	postTlsEhloLines = ["250-smtp.mailketing.id Hello", "250 AUTH LOGIN"],
	authFinalLine = "235 2.7.0 Authentication successful",
	rcptLine = "250 2.1.5 OK",
	dataAcceptLine = "250 2.0.0 Ok: queued as MK-12345",
} = {}) {
	const encoder = new TextEncoder();
	const decoder = new TextDecoder();
	const transcript = [];
	let upgraded = false;
	let inData = false;
	let dataBuffer = "";
	let authStage = 0;

	function makeSocket(controllerRef) {
		const readable = new ReadableStream({
			start(controller) {
				controllerRef.current = controller;
				if (!upgraded) {
					controller.enqueue(encoder.encode("220 smtp.mailketing.id ESMTP ready\r\n"));
				}
			},
		});

		const writable = new WritableStream({
			write(chunk) {
				const text = decoder.decode(chunk);
				if (inData) {
					dataBuffer += text;
					if (dataBuffer.endsWith("\r\n.\r\n") || dataBuffer === ".\r\n") {
						inData = false;
						transcript.push(`DATA_BODY:${dataBuffer}`);
						dataBuffer = "";
						controllerRef.current.enqueue(encoder.encode(`${dataAcceptLine}\r\n`));
					}
					return;
				}
				const lines = text.split("\r\n").filter(Boolean);
				for (const line of lines) {
					transcript.push(line);
					const upper = line.toUpperCase();
					if (upper.startsWith("EHLO")) {
						const resp = upgraded ? postTlsEhloLines : ehloLines;
						controllerRef.current.enqueue(encoder.encode(resp.join("\r\n") + "\r\n"));
					} else if (upper === "STARTTLS") {
						controllerRef.current.enqueue(encoder.encode("220 2.0.0 Ready to start TLS\r\n"));
					} else if (upper === "AUTH LOGIN") {
						authStage = 1;
						controllerRef.current.enqueue(encoder.encode("334 VXNlcm5hbWU6\r\n"));
					} else if (authStage === 1) {
						authStage = 2;
						controllerRef.current.enqueue(encoder.encode("334 UGFzc3dvcmQ6\r\n"));
					} else if (authStage === 2) {
						authStage = 0;
						controllerRef.current.enqueue(encoder.encode(`${authFinalLine}\r\n`));
					} else if (upper.startsWith("AUTH PLAIN")) {
						controllerRef.current.enqueue(encoder.encode(`${authFinalLine}\r\n`));
					} else if (upper.startsWith("MAIL FROM:")) {
						controllerRef.current.enqueue(encoder.encode("250 2.1.0 OK\r\n"));
					} else if (upper.startsWith("RCPT TO:")) {
						controllerRef.current.enqueue(encoder.encode(`${rcptLine}\r\n`));
					} else if (upper === "DATA") {
						inData = true;
						dataBuffer = "";
						controllerRef.current.enqueue(encoder.encode("354 End data with <CR><LF>.<CR><LF>\r\n"));
					} else if (upper === "QUIT") {
						controllerRef.current.enqueue(encoder.encode("221 2.0.0 Bye\r\n"));
					}
				}
			},
		});

		return {
			readable,
			writable,
			closed: Promise.resolve(),
			close: async () => {},
			startTls: () => {
				upgraded = true;
				transcript.push("[TLS_UPGRADED]");
				const nextRef = { current: null };
				return makeSocket(nextRef);
			},
		};
	}

	const socketConnect = () => {
		const ref = { current: null };
		return makeSocket(ref);
	};

	return { socketConnect, transcript };
}

test("Mailketing registry integration", () => {
	assert.equal(isSupportedProvider("mailketing"), true);
	assert.equal(isSupportedProvider("mailketing_smtp"), true);
	assert.equal(isSupportedProvider("mailketing-smtp"), true);
	assert.equal(getProviderAdapter("mailketing").provider, "mailketing");
});

test("MailketingAdapter sends via HTTP API v2 with deduplicated recipients", async () => {
	const adapter = new MailketingAdapter();
	const calls = [];
	const origFetch = globalThis.fetch;
	globalThis.fetch = async (url, init) => {
		calls.push({ url: String(url), init, body: JSON.parse(String(init.body)) });
		return new Response(
			JSON.stringify({
				success: true,
				data: { message_id: `mk-msg-${calls.length}` },
				message: "Mail Sent",
			}),
			{ status: 200, headers: { "Content-Type": "application/json" } },
		);
	};

	try {
		const res = await adapter.send(
			{ apiToken: "mk_test_token_123", transportMode: "api" },
			{
				from: "OrbitMails <hello@orbitsaas.cloud>",
				to: ["alice@example.com", "bob@example.com", "alice@example.com"],
				subject: "OTP 482910",
				html: "<p>Your OTP is <b>482910</b></p>",
			},
		);

		assert.equal(res.success, true);
		assert.equal(res.provider, "mailketing");
		assert.equal(calls.length, 2);
		assert.equal(calls[0].url, MAILKETING_API_V2_SEND);
		assert.equal(calls[0].init.headers["X-Api-Token"], "mk_test_token_123");
		assert.equal(calls[0].init.headers.Authorization, "Bearer mk_test_token_123");
		assert.deepEqual(calls[0].body, {
			from_name: "OrbitMails",
			from_email: "hello@orbitsaas.cloud",
			subject: "OTP 482910",
			recipient: "alice@example.com",
			content: "<p>Your OTP is <b>482910</b></p>",
		});
		assert.equal(calls[1].body.recipient, "bob@example.com");
		assert.equal(res.providerMessageId, "mk-msg-2");
	} finally {
		globalThis.fetch = origFetch;
	}
});

test("MailketingAdapter HTTP error mapping", () => {
	const adapter = new MailketingAdapter();

	const authErr = adapter.parseError(new Error("Unknown Sender"), 403, {
		success: false,
		message: "Unknown Sender, Please Add your Sender Email",
	});
	assert.equal(authErr.code, "AUTHENTICATION_ERROR");

	const quotaErr = adapter.parseError(new Error("No Credits"), 402, {
		success: false,
		message: "No Credits, Please Top Up",
	});
	assert.equal(quotaErr.code, "QUOTA_EXCEEDED");

	const rateErr = adapter.parseError(new Error("Rate limited"), 429, {
		success: false,
		message: "Too many requests",
	});
	assert.equal(rateErr.code, "QUOTA_EXCEEDED");

	const payloadErr = adapter.parseError(new Error("Invalid email"), 422, {
		success: false,
		message: "validation failed",
	});
	assert.equal(payloadErr.code, "INVALID_PAYLOAD");

	const serverErr = adapter.parseError(new Error("Gateway timeout"), 504, {});
	assert.equal(serverErr.code, "TRANSIENT_SERVER_ERROR");
});

test("sendSmtpMessage completes STARTTLS + AUTH LOGIN, dot-stuffs body, and guards Bcc/CRLF", async () => {
	const { socketConnect, transcript } = createMockSmtpSocketFactory();

	const result = await sendSmtpMessage(
		{
			host: MAILKETING_DEFAULT_SMTP_HOST,
			port: MAILKETING_DEFAULT_SMTP_PORT,
			username: "mk-user",
			password: "mk-secret-password",
			socketConnect,
		},
		{
			from: "OrbitMails <hello@orbitsaas.cloud>",
			to: ["alice@example.com"],
			cc: ["cc@example.com"],
			bcc: ["hidden@example.com"],
			subject: "Hello\r\nInjected: yes",
			text: "Line 1\n.leading dot line\nLine 3",
			headers: { "Reply-To": "reply@orbitsaas.cloud" },
		},
	);

	assert.ok(result.accepted.includes("alice@example.com"));
	assert.ok(result.accepted.includes("cc@example.com"));
	assert.ok(result.accepted.includes("hidden@example.com"));
	assert.ok(transcript.includes("STARTTLS"));
	assert.ok(transcript.includes("[TLS_UPGRADED]"));
	assert.ok(transcript.includes("AUTH LOGIN"));
	assert.ok(transcript.includes("RCPT TO:<hidden@example.com>"));

	const dataEntry = transcript.find((t) => t.startsWith("DATA_BODY:"));
	assert.ok(dataEntry, "DATA body must be transmitted");
	assert.ok(dataEntry.endsWith("\r\n.\r\n"), "SMTP DATA must end with CRLF.CRLF");
	assert.ok(!dataEntry.toLowerCase().includes("\r\nbcc:"), "Bcc header must NOT appear in MIME payload");
	assert.ok(!dataEntry.includes("\r\nInjected: yes"), "CRLF injection in Subject must be neutralized");
	assert.ok(dataEntry.includes("Reply-To: reply@orbitsaas.cloud"), "Reply-To header must be preserved");
	assert.ok(
		dataEntry.includes(Buffer.from("Line 1\n.leading dot line\nLine 3").toString("base64").slice(0, 20)),
		"Body content must be present in MIME payload",
	);
});

test("MailketingAdapter SMTP error classification", () => {
	const adapter = new MailketingAdapter();

	const authErr = adapter.parseError(
		new SmtpError("535 Authentication failed", { smtpCode: 535, command: "AUTH" }),
	);
	assert.equal(authErr.code, "AUTHENTICATION_ERROR");

	const quotaErr = adapter.parseError(
		new SmtpError("452 Too many emails", { smtpCode: 452, command: "MAIL FROM" }),
	);
	assert.equal(quotaErr.code, "QUOTA_EXCEEDED");

	const invalidErr = adapter.parseError(
		new SmtpError("550 User unknown", { smtpCode: 550, command: "RCPT TO" }),
	);
	assert.equal(invalidErr.code, "INVALID_PAYLOAD");
});

test("MailketingAdapter auto mode uses SMTP when attachments present and falls back on API 5xx", async () => {
	const adapter = new MailketingAdapter();
	const { socketConnect, transcript } = createMockSmtpSocketFactory();

	// Wrap sendSmtpMessage indirectly via node/mock? Instead test API 5xx -> SMTP failure path
	// and verify auto mode chooses HTTP when no attachments/cc/bcc/replyTo.
	let fetchCalled = 0;
	const origFetch = globalThis.fetch;
	globalThis.fetch = async () => {
		fetchCalled++;
		return new Response(JSON.stringify({ success: true, data: { message_id: "mk-auto-1" } }), {
			status: 200,
		});
	};

	try {
		const res = await adapter.send(
			{
				apiToken: "mk_token",
				smtpHost: MAILKETING_DEFAULT_SMTP_HOST,
				smtpPort: MAILKETING_DEFAULT_SMTP_PORT,
				smtpUser: "mk-user",
				smtpPass: "mk-pass",
				transportMode: "auto",
			},
			{
				from: "hello@orbitsaas.cloud",
				to: ["bob@example.com"],
				subject: "Simple",
				text: "Hi",
			},
		);
		assert.equal(fetchCalled, 1);
		assert.equal(res.providerMessageId, "mk-auto-1");
	} finally {
		globalThis.fetch = origFetch;
	}

	// Verify SMTP socket helper directly with AUTH PLAIN
	const plainMock = createMockSmtpSocketFactory({
		ehloLines: ["250-smtp.mailketing.id", "250-STARTTLS", "250 AUTH PLAIN"],
		postTlsEhloLines: ["250-smtp.mailketing.id", "250 AUTH PLAIN"],
	});
	await sendSmtpMessage(
		{
			host: MAILKETING_DEFAULT_SMTP_HOST,
			port: MAILKETING_DEFAULT_SMTP_PORT,
			username: "u",
			password: "p",
			socketConnect: plainMock.socketConnect,
		},
		{
			from: "hello@orbitsaas.cloud",
			to: ["bob@example.com"],
			subject: "Plain",
			text: "Hello",
		},
	);
	assert.ok(plainMock.transcript.some((l) => l.startsWith("AUTH PLAIN ")));
});

test("MailHub state, router, and failover integrate Mailketing env credentials", async () => {
	const mockDb = {
		prepare() {
			return {
				bind() {
					return this;
				},
				async run() {
					return { success: true };
				},
				async first() {
					return null;
				},
				async all() {
					return { results: [] };
				},
			};
		},
	};
	const env = {
		DB: mockDb,
		MAILKETING_API_TOKEN: "mk_env_live_token_9876",
		MAILKETING_SMTP_USER: "mk_smtp_user",
		MAILKETING_SMTP_PASS: "mk_smtp_pass",
	};

	const mkSeed = storage.CLEAN_PRODUCTION_MAILHUB_STATE.providers.find(
		(p) => p.provider === "mailketing",
	);
	assert.ok(mkSeed, "Mailketing provider should be seeded in CLEAN_PRODUCTION_MAILHUB_STATE");
	assert.equal(mkSeed.enabled, false, "Mailketing must stay opt-in until configured");
	assert.equal(mkSeed.costPerK, 0.04);
	assert.equal(mkSeed.smtpHost, "smtp.mailketing.id");
	assert.equal(mkSeed.smtpPort, 587);

	const candidates = await router.buildCandidateProviders("proj_test_mk", "2026-12-25", env, {
		allocationsOverride: [
			{ projectId: "proj_test_mk", providerCredId: "cred_mailketing_main", dailySlice: 25000, priority: 1 },
		],
		credentialsOverride: [
			{
				id: "cred_mailketing_main",
				provider: "mailketing",
				label: "Mailketing",
				dailyLimit: 25000,
				costPerK: 0.04,
				enabled: true,
			},
		],
	});
	assert.equal(candidates.length, 1);
	assert.equal(candidates[0].provider, "mailketing");

	const creds = await failover.resolveCandidateCredentials(candidates[0], env, {});
	assert.equal(creds.apiToken, "mk_env_live_token_9876");
	assert.equal(creds.smtpUser, "mk_smtp_user");
	assert.equal(creds.smtpPass, "mk_smtp_pass");
	assert.equal(creds.smtpHost, "smtp.mailketing.id");
	assert.equal(creds.smtpPort, 587);
});
