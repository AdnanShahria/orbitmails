# OrbitMails Future Plan: Zero-Lock-In, Always-On & Fee-Free Architecture

## Executive Summary

The goal of this plan is to decouple **OrbitMails** from any mandatory dependency on the **Cloudflare Workers Paid Plan (\$5/mo)**, eliminate all **monthly-subscription outbound email providers** (e.g., SendPulse paid tiers, Resend Pro, Brevo Starter/Standard, Mailgun paid tiers), and avoid **high-friction account/sandbox approval hurdles** (such as AWS SES Production Access and Oracle Cloud OCI account verification).

By leveraging the **self-hosted Node.js runtime (`server/`)**, the **free Cloudflare Email Routing relay (`deploy/cloudflare-email-relay/`)**, and **MailHub's multi-provider failover engine (`src/lib/mailhub/`)**, OrbitMails can stay **always-on**, run **faster**, and be **hosted anywhere** (any VPS, Coolify, Fly.io, Railway, Render, or a home server via Cloudflare Tunnel) with **\$0/month fixed provider fees**—while keeping your current Cloudflare Paid Worker setup running cleanly until you are ready to transition.

---

## 1. Full Codebase Dependency Audit (Cloudflare Paid vs. Already Portable)

A structural audit of the codebase shows that OrbitMails is already ~90% decoupled from Cloudflare-specific paid primitives. Every Cloudflare service has an existing Node.js/portable counterpart in `server/` and `src/`:

| Subsystem | Current Cloudflare Workers Implementation | Paid Plan Required? | Already-Built Portable / Self-Hosted Alternative |
| :--- | :--- | :--- | :--- |
| **Web App & API Runtime** | `worker.ts` (Vinext + Cloudflare Workers, ~`2.08 MiB` gzip) | No (under 3 MiB Free cap) | `server/index.ts`, `npm run build:node`, `Dockerfile`, `docker-compose.yml`, `next.config.ts` (`ORBITFLARE_RUNTIME=node` aliases `cloudflare:workers` to `server/runtime/cloudflare-workers.ts`) |
| **Inbound Email Receiving** | `worker.ts` `email()` handler $\rightarrow$ `INBOUND_QUEUE` | Indirectly (via Queue) | **Option A:** `deploy/cloudflare-email-relay/src/index.ts` (74-line Worker, zero queues, runs on **CF Workers Free Plan** + unlimited free Email Routing, signs v2 HMAC-SHA256 webhooks to `/api/inbound`)<br>**Option B:** Built-in SMTP listener (`server/runtime/smtp.ts` `startSmtpListener` on Port `25`) |
| **Background Queues** | `wrangler.jsonc` (`orbitflare-inbound`, `orbitflare-outbound`, `orbitflare-agent`) | **Yes (Paid-only)** | `server/runtime/queue.ts` (`InProcessQueue`, 3 retries, 10s backoff — needs DB persistence upgrade in Section 4) |
| **Database** | Cloudflare D1 (`DB`) | No (Free tier exists) | Triple-dialect Drizzle adapter (`src/db/with-database.ts`) + `server/runtime/sqlite-database.ts` (local SQLite via `better-sqlite3`), plus PostgreSQL, MySQL/MariaDB, and libSQL/Turso via `DATABASE_URL` |
| **Blob / Raw Mail Storage** | Cloudflare R2 (`BUCKET`) | No (10 GB/mo free) | `src/lib/storage/index.ts` (`withStorage`) + `server/runtime/file-bucket.ts` (local `/data/blobs`), Backblaze B2 (`B2_*`), or any S3-compatible bucket (`S3_*`, including R2 S3 API) |
| **Realtime WebSockets** | Durable Object `RealtimeHub` (`REALTIME`) | No (DO SQLite has Free tier) | `server/runtime/realtime.ts` (`RealtimeHubRegistry` + `ws` `WebSocketServer` on `/api/realtime`) |
| **Quota Coordination** | Durable Object `QuotaCoordinator` (`QUOTA_COORDINATOR`) | No | `LocalQuotaFallback` in `src/lib/router/quota-client.ts` (needs DB hydration in Section 4) |
| **Cron / Scheduled Jobs** | `wrangler.jsonc` (`*/15 * * * *`) | No (up to 5 crons Free) | `server/runtime/scheduler.ts` (`startScheduler` — 60s tick running maintenance, 10-min MailHub health checks, 08:00 UTC digest, 02:00 UTC backups & retention) |
| **AI Assistant** | Cloudflare Workers AI (`AI`) | Usage-based beyond free | OpenAI-compatible env vars (`AI_BASE_URL`, `AI_API_KEY`, `AI_MODEL` in `server/runtime/env.ts`) — works with Groq free tier, Gemini OpenAI endpoint, or local Ollama |
| **Rate Limiting** | `LOGIN_RATE_LIMIT`, `DEVICE_LOGIN_RATE_LIMIT`, `AGENT_RATE_LIMIT` | No | `openRateLimiter` in `server/runtime/misc.ts` |

---

## 2. Recommended Always-On, Zero-Lock-In Architecture

### Path A (Primary Recommendation): Host-Anywhere Container + Free Cloudflare Inbound Relay

Keep **MX and spam-edge filtering on Cloudflare Email Routing (100% Free & Unlimited)** while running the full OrbitMails application anywhere via Docker (`Dockerfile` + `docker-compose.yml`). You get zero Cloudflare Paid Worker lock-in, no Port 25 firewall issues, and full control over uptime.

```mermaid
flowchart LR
    Sender["External Senders"] -->|"MX (Free Unlimited)"| CFEmail["Cloudflare Email Routing"]
    CFEmail -->|"Workers Free Tier"| Relay["deploy/cloudflare-email-relay"]
    Relay -->|"HMAC-SHA256 v2 POST /api/inbound"| Tunnel["Cloudflare Tunnel or Reverse Proxy"]
    VPS["VPS / Home Server / PaaS (Optional Port 25 SMTP)"] -->|"Direct SMTP (server/runtime/smtp.ts)"| Core["OrbitMails Node Container (server/index.ts)"]
    Tunnel --> Core
    Core -->|"Persistent /data or DATABASE_URL"| Data["SQLite / Postgres + /data/blobs or B2/R2"]
    Core -->|"MailHub Failover Router"| Outbound["Free Pool (Resend + Brevo) + Future Azure ACS"]
```

- **Inbound (100% Free Forever, Zero Port-25 Hassle):**
  - Keep domain MX records on **Cloudflare Email Routing** (free & unlimited on all Cloudflare plans).
  - Deploy `deploy/cloudflare-email-relay` (`orbitflare-email-relay`) on the **Cloudflare Workers Free Plan** (it has no queues, no Durable Objects, and fits well under Free limits).
  - Set `ORBITFLARE_URL` and `INBOUND_WEBHOOK_SECRET` on both the relay Worker and your self-hosted server; set `INBOUND_REQUIRE_SIGNED_HEADERS=1` to block replay attacks.
  - *Alternative (Zero Cloudflare Dependency):* On a VPS with open Port 25 (e.g., Hetzner), `server/runtime/smtp.ts` accepts inbound mail directly via `SMTP_INBOUND_PORT=25`.
- **Core Server (Always-On Anywhere):**
  - Single Docker container running `node dist/server.mjs` (`PORT=3000`) with a persistent `/data` volume (SQLite DB + raw blobs + daily backups) or external free Postgres (Neon/Supabase) + Backblaze B2/R2.
  - Can run on any \$4–\$5 VPS, Coolify, Fly.io, Railway, Render, or a home mini-PC/Raspberry Pi exposed via **Cloudflare Tunnel (Free, zero open inbound ports)**.

### Path B (Optional Serverless Fallback): Cloudflare Workers **FREE** Tier Mode

If you ever want to run the Worker itself on the **Cloudflare Workers Free Plan** without a VPS:
- Your current Worker bundle is `2.08 MiB` gzipped (`7795.70 KiB` raw), which is **already under the 3 MiB Free Plan upload limit**.
- D1, R2 (10 GB free), Durable Objects (SQLite free tier), Cron triggers, and Email Routing all work on the Free Plan.
- **The only hard blocker** today in `wrangler.jsonc` is the 3 **Cloudflare Queues** (`orbitflare-inbound`, `orbitflare-outbound`, `orbitflare-agent`) and the Free-tier `send_email` restriction (only sends to verified destination addresses).
- Adding a future `wrangler.free.jsonc` profile (without `queues`) backed by a DB `pending_jobs` table + `ctx.waitUntil()` + the `*/15 * * * *` cron sweep would allow 100% serverless Free-tier operation with external outbound APIs.

---

## 3. Outbound Email Strategy — Eliminate Monthly Fees & Painful Approvals

### Explicit Eliminations
- **Eliminate all monthly subscriptions:** Remove dependence on SendPulse paid plans (and eliminate `SENDPULSE_API_KEY` if dropping SendPulse completely), Resend Pro (\$20/mo), Brevo Starter/Standard (\$9–\$18/mo), and Mailgun paid tiers.
- **Eliminate high-friction approval platforms:** Do **not** rely on **AWS SES** (strict Sandbox rejection hurdle) or **Oracle Cloud (OCI) Email Delivery** (complex account verification hurdle).

### Phase 1: Zero-Monthly-Fee Free Pool (Available Today via MailHub)

MailHub (`src/lib/mailhub/failover.ts` + `src/lib/mailhub/router.ts`) already supports per-provider daily quota slices, 3-strike circuit breakers, and automatic failover:

| Provider | Free Allowance | Monthly Fee | Codebase Adapter | Key Constraints |
| :--- | :--- | :--- | :--- | :--- |
| **Resend (Free)** | 3,000 / month | \$0 | `src/lib/mailhub/providers/resend.ts` | Hard cap of **100 emails/day** |
| **Brevo (Free)** | ~9,000 / month | \$0 | `src/lib/mailhub/providers/brevo.ts` | Hard cap of **300 emails/day**; adds "Sent with Brevo" footer on free tier |
| **ZeptoMail (Optional PAYG Bridge)** | 10,000 welcome credit | \$0 | `src/lib/mailhub/providers/zeptomail.ts` | \$2.50 per 10,000 emails (\$0.25/1k) thereafter; **credits expire in 6 months** |
| **Cloudflare Email Sending (Optional)** | 3,000 / month | \$0 (requires Workers Paid \$5/mo) | `src/lib/mailhub/providers/cloudflare.ts` | \$0.35/1k after 3k; on CF Free plan, only delivers to verified destination addresses |

By configuring **Resend Free (100/day slice)** + **Brevo Free (300/day slice)** inside MailHub, you can send up to **400 emails/day (~12,000/month) for \$0/month** with zero approval hurdles and automatic failover.

### Phase 2 (Future Plan — Do Not Implement Yet): Azure Communication Services (ACS) Email

When volume grows beyond free tiers or you want clean unbranded delivery with **\$0 monthly base fee**, **no credit expiration**, and **no AWS SES Sandbox wall**, implement **Azure Communication Services (ACS) Email**:

- **Pricing:** True Pay-As-You-Go at **\$0.25 per 1,000 emails** + ~\$0.00012/MB data transfer (~**\$0.27 per 1,000 emails** total). \$0 when idle.
- **Hurdle-Free Onboarding:** Verify custom domain DNS (`TXT` ownership + `SPF` + `DKIM` CNAME records) and send immediately—no separate Sandbox approval form.
- **Default Limits:** Starts at **30 emails/minute** and **100 emails/hour** (~2,400/day) on verified custom domains; expandable up to 1–2M/hr via an Azure support ticket after 2–4 weeks of warm-up with `< 1%` bounce rate.

#### Exact Implementation Blueprint (For Future Coding)
1. **Types (`src/lib/mailhub/providers/types.ts`):**
   - Add `"azure_acs"` to `MailHubProviderType`.
   - Define `AzureAcsCredentials` (`endpoint: string`, `accessKey: string`, `apiVersion?: string`).
2. **Adapter (`src/lib/mailhub/providers/azure-acs.ts`):**
   - Implement `AzureAcsEmailAdapter` using **pure Web Crypto API (`crypto.subtle`)** HMAC-SHA256 request signing (`x-ms-date`, `x-ms-content-sha256`, `Authorization: HMAC-SHA256 SignedHeaders=x-ms-date;host;x-ms-content-sha256&Signature=...`).
   - **Zero `@azure/communication-email` SDK dependency**—keeps the bundle tiny and runs identically on both Cloudflare Workers and Node.js.
   - Call `POST {endpoint}/emails:send?api-version=2023-03-31` mapping `senderAddress`, `recipients` (`to`/`cc`/`bcc`), `content` (`subject`, `plainText`, `html`), `headers`, `replyTo`, and base64 `attachments`.
   - Map HTTP `429` (`Retry-After`) $\rightarrow$ `QUOTA_EXCEEDED`, `401`/`403` $\rightarrow$ `AUTHENTICATION_ERROR`, and `5xx` $\rightarrow$ `TRANSIENT_SERVER_ERROR`.
3. **Registry & Wiring:**
   - Register `azure_acs: new AzureAcsEmailAdapter()` in `src/lib/mailhub/providers/registry.ts` (`adapters`).
   - Add `"azure_acs"` handling to `src/lib/email/outbound-provider.ts` (`sendThroughProvider`), `src/lib/mailhub/diagnostics.ts` (`inferDiagnosticHint`), and the MailHub Provider Keys UI.

### Codebase Cleanup Plan (When Eliminating Monthly/Unused Providers)
- Remove `SENDPULSE_API_KEY` from `.dev.vars` and disable/hide monthly-gated providers (SendPulse, Mailgun, paid-only tiers) in the MailHub UI provider selector, leaving only zero-monthly-fee providers (Resend Free, Brevo Free, optional ZeptoMail, and future Azure ACS).

---

## 4. Performance, Reliability & Zero-Hurdle Upgrade Roadmap

Codebase analysis surfaced specific gaps between `worker.ts` and `server/index.ts` that should be addressed to make the self-hosted setup faster and production-resilient:

1. **P0 — Port Fast-Path Ingestion Bypass to `server/index.ts` (5x–10x Faster API Sends)**
   - **Gap:** `worker.ts` (lines 48–111) intercepts `/health/live`, `/api/health/live`, `/api/v1/send`, `/v1/send`, `/api/v1/emails`, `/v1/emails`, `/emails`, `/v3/smtp/email`, and batch routes directly via `processIngestionRequest()` without entering SSR. In contrast, `server/index.ts` sends every HTTP request through Next.js `handle(request, response)`.
   - **Upgrade:** Add the exact same fast-path route matching in `server/index.ts` before `handle(request, response)` to bypass Next.js SSR overhead on ingestion APIs and liveness checks.

2. **P0 — Replace Volatile In-Memory Queue (`server/runtime/queue.ts`) with Durable DB Queue**
   - **Gap:** `InProcessQueue` stores pending jobs and retries in volatile `setTimeout` timers in memory. A container restart or crash drops in-flight outbound retries, webhook deliveries, and MailHub DLQ jobs.
   - **Upgrade:** Back `InProcessQueue` with a persistent `runtime_jobs` table in SQLite/Postgres/MySQL, polled every 1–2s with atomic job claiming, exponential backoff, and graceful shutdown draining so zero jobs are lost across restarts.

3. **P1 — Persist `LocalQuotaFallback` Counters (`src/lib/router/quota-client.ts`)**
   - **Gap:** On Node.js (without `QUOTA_COORDINATOR` Durable Object), `LocalQuotaFallback` keeps daily provider usage in an in-memory `Map`, which resets to `0` on restart—risking accidental breaches of Resend's 100/day or Brevo's 300/day free caps.
   - **Upgrade:** Hydrate today's `dateBucket` counts from DB logs on startup and persist increments atomically in the database.

4. **P1 — Environment Parity in `server/runtime/env.ts`**
   - **Gap:** `server/runtime/env.ts` does not forward `INBOUND_REQUIRE_SIGNED_HEADERS` or `CF_ACCOUNT_ID` onto the assembled `env` object (`Mailer` reads `CF_ACCOUNT_ID` from `process.env`, but shared `src/` helpers read `env.CF_ACCOUNT_ID` and `env.INBOUND_REQUIRE_SIGNED_HEADERS`).
   - **Upgrade:** Explicitly map both variables in `createNodeRuntime()` and default `INBOUND_REQUIRE_SIGNED_HEADERS="1"` whenever `INBOUND_WEBHOOK_SECRET` is set for `deploy/cloudflare-email-relay`.

5. **P2 — Optional Cloudflare Free Worker Profile (`wrangler.free.jsonc`)**
   - Abstract `env.*_QUEUE.send()` behind a thin queue dispatch helper that falls back to `ctx.waitUntil()` + DB job sweep on cron when Queue bindings are absent, enabling a zero-VPS Cloudflare Free Worker deployment option.

6. **P2 — Storage, SQLite Speed & Zero-Port-Forwarding Ops**
   - Verify `WAL` mode + `PRAGMA synchronous = NORMAL` in `server/runtime/sqlite-database.ts` for fast concurrent reads/writes.
   - Pair `runScheduledDatabaseBackup` (02:00 UTC) with `B2_*` (Backblaze B2 10 GB free) or `S3_*` (Cloudflare R2 10 GB free) for automatic offsite disaster recovery.
   - Add a `cloudflared` tunnel sidecar option to `docker-compose.yml` so the app runs anywhere (even behind NAT/home internet) with instant HTTPS and zero firewall/port-forwarding setup.

---

## 5. Step-by-Step Migration Checklist (Today $\rightarrow$ Fully Independent)

- [ ] **Phase 0 (Keep Running Today):** Leave the existing Cloudflare Workers Paid deployment operational while testing `docker compose up -d --build` locally or on a staging host.
- [ ] **Phase 1 (Free Inbound + Self-Hosted Core):**
  - [ ] Deploy `deploy/cloudflare-email-relay` to **Cloudflare Workers Free Plan** with `ORBITFLARE_URL` and `INBOUND_WEBHOOK_SECRET`.
  - [ ] Point domain Email Routing rules to `orbitflare-email-relay` (Free & Unlimited).
  - [ ] Run the OrbitMails Docker container (`server/index.ts`) behind a reverse proxy or Cloudflare Tunnel with persistent `/data` volume and `B2_*`/`S3_*` offsite backups.
- [ ] **Phase 2 (Eliminate Monthly Fees):**
  - [ ] Cancel/remove SendPulse and any paid monthly outbound subscriptions; clean up unused credentials in MailHub and `.dev.vars`.
  - [ ] Configure MailHub failover with **Resend Free** (100/day slice) + **Brevo Free** (300/day slice) for \$0/month outbound delivery.
- [ ] **Phase 3 (Scale & Hardening):**
  - [ ] Implement the P0/P1 upgrades (`server/index.ts` ingestion fast-path, durable `runtime_jobs` queue, persistent daily quota counters, `env.ts` parity).
  - [ ] When outbound volume exceeds free tiers, implement `AzureAcsEmailAdapter` (`src/lib/mailhub/providers/azure-acs.ts`) for \$0/mo pure pay-as-you-go (~\$0.27/1k, no credit expiry, no sandbox approval wall).
