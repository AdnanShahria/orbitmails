/**
 * Persistent D1-backed MailHub retry queue for Cloudflare Workers Free plan.
 * Cloudflare Queues require Workers Paid, and in-memory queues are wiped when an isolate stops.
 * Jobs written here survive isolate restarts and are drained in small batches by the cron trigger.
 * @module lib/mailhub/d1-retry-queue
 */

import type { MailHubDlqJob } from "./dlq";
import { getExponentialBackoffSeconds } from "./dlq";
import type { MailHubEnv } from "./types";

const ensuredRetryQueueDbs = new WeakSet<object>();

export async function ensureD1RetryQueueTable(db: D1Database): Promise<void> {
	if (ensuredRetryQueueDbs.has(db as unknown as object)) return;
	await db
		.prepare(
			`CREATE TABLE IF NOT EXISTS mailhub_retry_queue (
				delivery_id TEXT PRIMARY KEY,
				project_id TEXT NOT NULL,
				date_bucket TEXT NOT NULL,
				payload_json TEXT NOT NULL,
				retry_count INTEGER NOT NULL DEFAULT 0,
				max_retries INTEGER NOT NULL DEFAULT 5,
				status TEXT NOT NULL DEFAULT 'pending',
				last_error TEXT,
				next_retry_at INTEGER NOT NULL,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL
			)`,
		)
		.run();
	await db
		.prepare(
			`CREATE INDEX IF NOT EXISTS idx_mailhub_retry_queue_due
			 ON mailhub_retry_queue (status, next_retry_at)`,
		)
		.run();
	ensuredRetryQueueDbs.add(db as unknown as object);
}

/**
 * Persists a failed MailHub delivery job in D1 so the cron worker retries it later.
 */
export async function enqueueD1RetryJob(
	env: MailHubEnv,
	job: MailHubDlqJob,
	delaySeconds: number,
): Promise<boolean> {
	if (!env.DB || typeof env.DB.prepare !== "function") return false;
	try {
		await ensureD1RetryQueueTable(env.DB);
		const now = Date.now();
		const nextRetryAt = now + Math.max(15, delaySeconds) * 1000;
		const lastError =
			job.failedAttempts?.[job.failedAttempts.length - 1]?.message?.slice(0, 500) || null;
		await env.DB.prepare(
			`INSERT INTO mailhub_retry_queue (
				delivery_id, project_id, date_bucket, payload_json,
				retry_count, max_retries, status, last_error,
				next_retry_at, created_at, updated_at
			) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)
			ON CONFLICT(delivery_id) DO UPDATE SET
				retry_count = excluded.retry_count,
				status = 'pending',
				last_error = excluded.last_error,
				next_retry_at = excluded.next_retry_at,
				updated_at = excluded.updated_at`,
		)
			.bind(
				job.deliveryId,
				job.projectId,
				job.dateBucket,
				JSON.stringify(job),
				job.retryCount,
				job.maxRetries,
				lastError,
				nextRetryAt,
				now,
				now,
			)
			.run();
		return true;
	} catch (err) {
		console.warn("[MailHub:D1RetryQueue] Failed to persist retry job:", err);
		return false;
	}
}

/**
 * Drains a small batch of due D1 retry jobs safely within Workers Free limits (CPU + 50 subrequests).
 */
export async function processD1RetryQueue(
	env: CloudflareEnv,
	batchLimit = 5,
): Promise<{ processed: number; sent: number; rescheduled: number; dead: number }> {
	const result = { processed: 0, sent: 0, rescheduled: 0, dead: 0 };
	if (!env.DB || typeof env.DB.prepare !== "function") return result;

	try {
		await ensureD1RetryQueueTable(env.DB);
		const now = Date.now();
		const safeLimit = Math.min(10, Math.max(1, batchLimit));
		const dueRows = await env.DB.prepare(
			`SELECT delivery_id, payload_json, retry_count, max_retries
			 FROM mailhub_retry_queue
			 WHERE status = 'pending' AND next_retry_at <= ?
			 ORDER BY next_retry_at ASC
			 LIMIT ?`,
		)
			.bind(now, safeLimit)
			.all<{
				delivery_id: string;
				payload_json: string;
				retry_count: number;
				max_retries: number;
			}>();

		const rows = dueRows?.results || [];
		if (rows.length === 0) return result;

		const { sendWithFailover } = await import("./failover");
		// Mask queue bindings so a failed retry updates this D1 row instead of re-enqueueing recursively.
		const retryEnv = new Proxy(env as any, {
			get: (target, property) =>
				property === "SEND_QUEUE" ||
				property === "OUTBOUND_QUEUE" ||
				property === "MAILHUB_DLQ" ||
				property === "DB_RETRY_DISABLED"
					? property === "DB_RETRY_DISABLED"
						? true
						: undefined
					: Reflect.get(target, property),
		});

		for (const row of rows) {
			result.processed++;
			// Atomically claim row to avoid overlapping cron executions double-sending
			const claim = await env.DB.prepare(
				`UPDATE mailhub_retry_queue
				 SET status = 'processing', updated_at = ?
				 WHERE delivery_id = ? AND status = 'pending'`,
			)
				.bind(Date.now(), row.delivery_id)
				.run();
			if ((claim?.meta?.changes ?? 0) === 0) continue;

			let job: MailHubDlqJob;
			try {
				job = JSON.parse(row.payload_json) as MailHubDlqJob;
			} catch {
				await env.DB.prepare(
					`UPDATE mailhub_retry_queue SET status = 'dead', last_error = 'Corrupt payload JSON', updated_at = ? WHERE delivery_id = ?`,
				)
					.bind(Date.now(), row.delivery_id)
					.run();
				result.dead++;
				continue;
			}

			try {
				const sendRes = await sendWithFailover({
					env: retryEnv,
					projectId: job.projectId,
					deliveryId: job.deliveryId,
					dateBucket: job.dateBucket,
					message: job.message,
					options: job.options,
					failoverHoldMs: 0,
				});

				if (sendRes.success) {
					await env.DB.prepare(
						`UPDATE mailhub_retry_queue SET status = 'sent', last_error = NULL, updated_at = ? WHERE delivery_id = ?`,
					)
						.bind(Date.now(), row.delivery_id)
						.run();
					result.sent++;
					continue;
				}

				const nextAttempt = row.retry_count + 1;
				const errMsg =
					sendRes.failedAttempts?.[sendRes.failedAttempts.length - 1]?.message ||
					sendRes.message ||
					"All providers failed";
				if (nextAttempt >= row.max_retries) {
					await env.DB.prepare(
						`UPDATE mailhub_retry_queue SET status = 'dead', retry_count = ?, last_error = ?, updated_at = ? WHERE delivery_id = ?`,
					)
						.bind(nextAttempt, errMsg.slice(0, 500), Date.now(), row.delivery_id)
						.run();
					result.dead++;
				} else {
					const delaySec = getExponentialBackoffSeconds(nextAttempt);
					await env.DB.prepare(
						`UPDATE mailhub_retry_queue SET status = 'pending', retry_count = ?, last_error = ?, next_retry_at = ?, updated_at = ? WHERE delivery_id = ?`,
					)
						.bind(
							nextAttempt,
							errMsg.slice(0, 500),
							Date.now() + delaySec * 1000,
							Date.now(),
							row.delivery_id,
						)
						.run();
					result.rescheduled++;
				}
			} catch (err) {
				const nextAttempt = row.retry_count + 1;
				const errMsg = err instanceof Error ? err.message : String(err);
				if (nextAttempt >= row.max_retries) {
					await env.DB.prepare(
						`UPDATE mailhub_retry_queue SET status = 'dead', retry_count = ?, last_error = ?, updated_at = ? WHERE delivery_id = ?`,
					)
						.bind(nextAttempt, errMsg.slice(0, 500), Date.now(), row.delivery_id)
						.run();
					result.dead++;
				} else {
					const delaySec = getExponentialBackoffSeconds(nextAttempt);
					await env.DB.prepare(
						`UPDATE mailhub_retry_queue SET status = 'pending', retry_count = ?, last_error = ?, next_retry_at = ?, updated_at = ? WHERE delivery_id = ?`,
					)
						.bind(
							nextAttempt,
							errMsg.slice(0, 500),
							Date.now() + delaySec * 1000,
							Date.now(),
							row.delivery_id,
						)
						.run();
					result.rescheduled++;
				}
			}
		}
	} catch (err) {
		console.error("[MailHub:D1RetryQueue] Cron drain error:", err);
	}

	return result;
}
