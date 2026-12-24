import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(tmpdir(), "mailhub-monitoring-test-"));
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
		alias: { "@": join(root, "src"), "@/server": join(root, "server") },
	});
	return import(pathToFileURL(join(outDir, outfile)).href);
}

const monitoring = await bundle("src/lib/mailhub/monitoring/index.ts", "monitoring.mjs");
const {
	checkQuotaThresholds,
	checkCircuitBreakers,
	checkDeadLetterQueue,
	generateDailyDigestData,
	sendDailyDigest,
	runHealthMonitoringJob,
	runDailyDigestJob,
	renderQuotaAlert,
	renderCircuitBreakerAlert,
	renderDeadLetterAlert,
	renderDailyDigest,
	dispatchAlertEmail,
	isAlertSuppressed,
	markAlertDispatched,
	DEFAULT_ALERT_THRESHOLDS,
} = monitoring;

test("1. Quota Threshold Alert (>85% consumed before midday)", async () => {
	// Create mock environment
	const mockEnv = {
		MAILHUB_ADMIN_EMAIL: "developer@orbitsaas.cloud",
		KV: {
			data: new Map(),
			async get(key) {
				return this.data.get(key) || null;
			},
			async put(key, val) {
				this.data.set(key, val);
			},
		},
		EMAIL: {
			sentMessages: [],
			async send(msg) {
				this.sentMessages.push(msg);
				return { messageId: "msg_quota_test_001" };
			},
		},
	};

	// Mock 10:00 AM UTC (before midday cutoff of 12:00)
	const tenAmUtc = new Date("2026-11-02T10:00:00Z");

	// Project Aurelia: slice is 120. It has consumed 105 emails (87.5% > 85%)
	const mockAllocations = [
		{
			projectId: "proj_aurelia",
			projectName: "Aurelia",
			providerCredId: "cred_brevo_main",
			providerName: "Brevo Shared",
			dailySlice: 120,
		},
		{
			projectId: "proj_lifesolver",
			projectName: "LifeSolver",
			providerCredId: "cred_brevo_main",
			providerName: "Brevo Shared",
			dailySlice: 80,
		},
	];

	// Put usage count in mock KV
	mockEnv.KV.data.set("quota:proj_aurelia:cred_brevo_main:2026-11-02", { used: 105 });
	mockEnv.KV.data.set("quota:proj_lifesolver:cred_brevo_main:2026-11-02", { used: 40 }); // 50% - should not alert

	const alerts = await checkQuotaThresholds(mockEnv, tenAmUtc, {
		allocationsOverride: mockAllocations,
	});

	assert.equal(alerts.length, 1, "Exactly one project should breach 85% threshold");
	assert.equal(alerts[0].projectId, "proj_aurelia");
	assert.equal(alerts[0].usedToday, 105);
	assert.equal(alerts[0].remaining, 15);
	assert.equal(alerts[0].percentage, 87.5);
	assert.equal(alerts[0].hourUtc, 10);
	assert.ok(alerts[0].estimatedDepletionHours > 0, "Should compute estimated hours to depletion");

	// Verify email was sent to developer
	assert.equal(mockEnv.EMAIL.sentMessages.length, 1);
	const sent = mockEnv.EMAIL.sentMessages[0];
	assert.match(sent.subject, /87.5%/);
	assert.match(sent.html, /Aurelia/);
	assert.match(sent.html, /Brevo Shared/);
	assert.match(sent.html, /progress-bar-fill/);

	// Verify deduplication: a subsequent check within the same day does not resend
	const alertsSecondRun = await checkQuotaThresholds(mockEnv, tenAmUtc, {
		allocationsOverride: mockAllocations,
	});
	assert.equal(alertsSecondRun.length, 1, "Alert is detected");
	assert.equal(mockEnv.EMAIL.sentMessages.length, 1, "Email is suppressed on duplicate run");

	// Verify midday cutoff: Same usage at 1:00 PM UTC (13:00) should NOT trigger morning warning
	const onePmUtc = new Date("2026-11-02T13:00:00Z");
	const afternoonAlerts = await checkQuotaThresholds(mockEnv, onePmUtc, {
		allocationsOverride: mockAllocations,
	});
	assert.equal(afternoonAlerts.length, 0, "No early warning sent after 12:00 PM UTC");
});

test("2. Provider Circuit Breaker Alert (3 consecutive failures)", async () => {
	const mockEnv = {
		MAILHUB_ADMIN_EMAIL: "admin@orbitsaas.cloud",
		EMAIL: {
			sentMessages: [],
			async send(msg) {
				this.sentMessages.push(msg);
				return { messageId: "msg_cb_test_001" };
			},
		},
	};

	const now = new Date("2026-11-02T14:30:00Z");

	const mockProviders = [
		{
			providerCredId: "cred_brevo_main",
			providerName: "Brevo Primary Account",
			circuitState: "open",
			consecutiveFailures: 3,
			lastError: "Brevo API HTTP 503 Service Unavailable (Gateway Timeout)",
			trippedAt: now.getTime() - 60000,
			affectedProjects: ["Aurelia", "LifeSolver", "Luvio"],
			fallbackProvider: "Resend Secondary",
		},
		{
			providerCredId: "cred_resend_main",
			providerName: "Resend Secondary",
			circuitState: "closed",
			consecutiveFailures: 0,
		},
	];

	const alerts = await checkCircuitBreakers(mockEnv, now, {
		providersOverride: mockProviders,
	});

	assert.equal(alerts.length, 1, "Should detect 1 tripped circuit breaker");
	assert.equal(alerts[0].providerCredId, "cred_brevo_main");
	assert.equal(alerts[0].consecutiveFailures, 3);
	assert.equal(alerts[0].circuitState, "open");
	assert.match(alerts[0].lastError, /503 Service Unavailable/);
	assert.equal(alerts[0].fallbackProvider, "Resend Secondary");

	// Verify email was dispatched
	assert.equal(mockEnv.EMAIL.sentMessages.length, 1);
	const sent = mockEnv.EMAIL.sentMessages[0];
	assert.match(sent.subject, /🚨 \[MailHub CRITICAL\]/);
	assert.match(sent.subject, /Brevo Primary Account/);
	assert.match(sent.html, /503 Service Unavailable/);
	assert.match(sent.html, /Isolation Window/);
});

test("3. Dead Letter Queue (DLQ) Critical Alert", async () => {
	const mockEnv = {
		MAILHUB_ADMIN_EMAIL: "admin@orbitsaas.cloud",
		EMAIL: {
			sentMessages: [],
			async send(msg) {
				this.sentMessages.push(msg);
				return { messageId: "msg_dlq_test_001" };
			},
		},
	};

	const now = new Date("2026-11-02T15:00:00Z");
	const mockDlq = [
		{
			dlqId: "dlq_msg_8849204",
			projectId: "proj_aurelia",
			projectName: "Aurelia",
			recipient: "user@example.com",
			subject: "Your Aurelia Verification Code",
			attemptedProviders: [
				{ provider: "brevo", error: "401 Unauthorized" },
				{ provider: "resend", error: "Rate limit exceeded" },
				{ provider: "ses", error: "Account sending paused" },
			],
			lastError: "SES: Account sending paused",
			enqueuedAt: now.getTime() - 120000,
		},
	];

	const alerts = await checkDeadLetterQueue(mockEnv, now, {
		dlqOverride: mockDlq,
	});

	assert.equal(alerts.length, 1);
	assert.equal(alerts[0].dlqId, "dlq_msg_8849204");
	assert.equal(alerts[0].recipient, "user@example.com");
	assert.equal(alerts[0].attemptedProviders.length, 3);

	// Verify email
	assert.equal(mockEnv.EMAIL.sentMessages.length, 1);
	const sent = mockEnv.EMAIL.sentMessages[0];
	assert.match(sent.subject, /🔥 \[MailHub CRITICAL\]/);
	assert.match(sent.html, /dlq_msg_8849204/);
	assert.match(sent.html, /user@example.com/);
	assert.match(sent.html, /Your Aurelia Verification Code/);
});

function createMockDigestDb({ projectRows = [], providerRows = [], latencyRows = [] } = {}) {
	return {
		prepare(sql) {
			const normalized = sql.replace(/\s+/g, " ").trim().toLowerCase();
			return {
				params: [],
				bind(...args) {
					this.params = args;
					return this;
				},
				async first() {
					return null;
				},
				async all() {
					if (normalized.includes("from email_router_send_logs")) {
						if (normalized.includes("group by project_id, provider_cred_id, provider")) {
							return { results: projectRows };
						}
						if (normalized.includes("group by provider_cred_id, provider")) {
							return { results: providerRows };
						}
						if (normalized.includes("ordered_latencies")) {
							return { results: latencyRows };
						}
					}
					return { results: [] };
				},
				async run() {
					return { success: true };
				},
			};
		},
	};
}

test("4. Daily Developer Digest (8:00 AM UTC) aggregates real send logs and renders Gmail-safe HTML", async () => {
	const mockEnv = {
		APP_URL: "https://mail.orbitsaas.cloud",
		MAILHUB_ADMIN_EMAIL: "admin@orbitsaas.cloud",
		DB: createMockDigestDb({
			projectRows: [
				{
					project_id: "proj_aurelia",
					provider_cred_id: "cred_brevo_main",
					provider: "brevo",
					sent_count: 110,
					failed_count: 0,
				},
				{
					project_id: "proj_lifesolver",
					provider_cred_id: "cred_ses_backup",
					provider: "ses",
					sent_count: 10,
					failed_count: 1,
				},
			],
			providerRows: [
				{
					provider_cred_id: "cred_brevo_main",
					provider: "brevo",
					total_requests: 110,
					success_count: 110,
					avg_latency: 134,
				},
				{
					provider_cred_id: "cred_ses_backup",
					provider: "ses",
					total_requests: 11,
					success_count: 10,
					avg_latency: 185,
				},
			],
			latencyRows: [
				{ provider: "brevo", totalCount: 110, minMs: 80, p50Ms: 120, p90Ms: 160, p95Ms: 175, p99Ms: 210, maxMs: 250, avgMs: 134 },
				{ provider: "ses", totalCount: 11, minMs: 110, p50Ms: 170, p90Ms: 210, p95Ms: 230, p99Ms: 240, maxMs: 240, avgMs: 185 },
			],
		}),
		EMAIL: {
			sentMessages: [],
			async send(msg) {
				this.sentMessages.push(msg);
				return { messageId: "msg_digest_test_001" };
			},
		},
	};

	const digestData = await generateDailyDigestData(mockEnv, "2026-11-01");
	assert.equal(digestData.type, "daily_digest");
	assert.equal(digestData.totalSent, 120);
	assert.equal(digestData.totalFailed, 1);
	assert.ok(Math.abs(digestData.totalCostUsd - 0.001) < 1e-6, "Cost should be computed from real SES costPerK");
	assert.ok(digestData.projects.length >= 2);
	assert.ok(digestData.providers.length >= 2);
	assert.ok(digestData.recommendations.length > 0);

	// Render templates and verify Gmail-safe markup (no escaped &bull;, table-based header/metrics)
	const rendered = renderDailyDigest(digestData, mockEnv.APP_URL);
	assert.match(rendered.subject, /Daily Developer Briefing: 120 emails sent/);
	assert.ok(rendered.html.includes("Daily Developer Digest • 2026-11-01"), "Should render literal bullet character");
	assert.ok(!rendered.html.includes("&amp;bull;") && !rendered.html.includes("&bull;"), "Should not contain literal &bull; entity");
	assert.match(rendered.html, /<table class="header" role="presentation"/);
	assert.match(rendered.html, /<table class="metric-row" role="presentation"/);
	assert.match(rendered.html, /https:\/\/mail\.orbitsaas\.cloud\/admin\/mailhub/);
	assert.match(rendered.html, /Project Utilization Breakdown/);
	assert.match(rendered.html, /Provider Reliability &amp; Latency Matrix/);
	assert.match(rendered.text, /PROJECT USAGE SUMMARY/);

	// Test dispatch function
	const summary = await sendDailyDigest(mockEnv, "2026-11-01");
	assert.equal(summary.sent, true);
	assert.equal(summary.recipient, "admin@orbitsaas.cloud");
	assert.equal(summary.totalVolume, 121);
	assert.ok(summary.projectsSummarized >= 2);
	assert.ok(summary.providersSummarized >= 2);
});

test("5. Health Monitoring & Daily Digest Cron Runners", async () => {
	const mockEnv = {
		MAILHUB_ADMIN_EMAIL: "admin@orbitsaas.cloud",
		DB: createMockDigestDb({
			projectRows: [
				{
					project_id: "proj_aurelia",
					provider_cred_id: "cred_brevo_main",
					provider: "brevo",
					sent_count: 25,
					failed_count: 0,
				},
			],
			providerRows: [
				{
					provider_cred_id: "cred_brevo_main",
					provider: "brevo",
					total_requests: 25,
					success_count: 25,
					avg_latency: 112,
				},
			],
		}),
		EMAIL: {
			sentMessages: [],
			async send(msg) {
				this.sentMessages.push(msg);
				return { messageId: "msg_runner_test" };
			},
		},
	};

	const now = new Date("2026-11-05T08:00:00Z");

	// 10-Minute Health Job
	const healthSummary = await runHealthMonitoringJob(mockEnv, now);
	assert.ok(healthSummary.durationMs >= 0);
	assert.equal(healthSummary.errors.length, 0);

	// 8:00 AM Daily Digest Job
	const digestSummary = await runDailyDigestJob(mockEnv, now);
	assert.equal(digestSummary.sent, true);
	assert.equal(digestSummary.totalVolume, 25);
});

test("6. Alert Deduplication & TTL Suppression", async () => {
	const mockEnv = {
		KV: {
			data: new Map(),
			async get(key) {
				return this.data.get(key) || null;
			},
			async put(key, val) {
				this.data.set(key, val);
			},
		},
	};

	const testKey = "alert:test:quota:proj_test_01";
	assert.equal(await isAlertSuppressed(testKey, mockEnv), false);

	await markAlertDispatched(testKey, 3600, mockEnv);
	assert.equal(await isAlertSuppressed(testKey, mockEnv), true);
});

test("7. Empty send logs produce zero metrics without fake fallback numbers", async () => {
	const mockEnv = {
		MAILHUB_ADMIN_EMAIL: "admin@orbitsaas.cloud",
		DB: createMockDigestDb(),
		EMAIL: {
			sentMessages: [],
			async send(msg) {
				this.sentMessages.push(msg);
				return { messageId: "msg_empty_digest_test" };
			},
		},
	};

	const digestData = await generateDailyDigestData(mockEnv, "2026-12-01");
	assert.equal(digestData.totalSent, 0);
	assert.equal(digestData.totalFailed, 0);
	assert.equal(digestData.totalCostUsd, 0);
	assert.equal(digestData.deliverySuccessRatePct, 100);
	assert.equal(digestData.warnings.length, 0);
	assert.ok(digestData.projects.every((p) => p.sent === 0 && p.failed === 0 && p.costUsd === 0));

	const rendered = renderDailyDigest(digestData, "https://mail.orbitsaas.cloud");
	assert.match(rendered.subject, /0 emails sent/);
	assert.ok(!rendered.html.includes("249"), "Must not contain hardcoded fake 249 emails");
	assert.ok(!rendered.html.includes("$0.0010"), "Must not contain hardcoded fake $0.0010 cost");
});

test("8. dispatchAlertEmail falls back to Resend when env.EMAIL is missing or fails", async () => {
	const originalFetch = globalThis.fetch;
	const calls = [];
	globalThis.fetch = async (url, init) => {
		calls.push({ url: String(url), init });
		return new Response(JSON.stringify({ id: "resend_alert_001" }), {
			status: 200,
			headers: { "Content-Type": "application/json" },
		});
	};

	try {
		// Case A: no env.EMAIL binding at all (Workers Free without send_email)
		const resA = await dispatchAlertEmail(
			{
				MAILHUB_ADMIN_EMAIL: "admin@orbitsaas.cloud",
				RESEND_API_KEY: "re_test_key_123",
				SENDPULSE_API_KEY: "sp_test_key_should_be_after_resend",
			},
			{
				subject: "Alert without binding",
				html: "<p>Hello</p>",
				text: "Hello",
			},
		);
		assert.equal(resA.sent, true);
		assert.equal(resA.messageId, "<resend_alert_001@resend.com>");
		assert.equal(calls.length, 1);
		assert.equal(calls[0].url, "https://api.resend.com/emails");
		assert.equal(calls[0].init.headers.Authorization, "Bearer re_test_key_123");

		// Case B: env.EMAIL fails with unverified destination error
		const resB = await dispatchAlertEmail(
			{
				MAILHUB_ADMIN_EMAIL: "admin@orbitsaas.cloud",
				RESEND_API_KEY: "re_test_key_456",
				EMAIL: {
					async send() {
						throw new Error("destination address is not a verified address");
					},
				},
			},
			{
				subject: "Alert after binding failure",
				html: "<p>Fallback</p>",
				text: "Fallback",
			},
		);
		assert.equal(resB.sent, true);
		assert.equal(resB.messageId, "<resend_alert_001@resend.com>");
		assert.equal(calls.length, 2);
		assert.equal(calls[1].url, "https://api.resend.com/emails");
		assert.equal(calls[1].init.headers.Authorization, "Bearer re_test_key_456");
	} finally {
		globalThis.fetch = originalFetch;
	}
});
