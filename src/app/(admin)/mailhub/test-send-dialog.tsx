"use client";

import { useEffect, useRef, useState } from "react";
import {
  Bold,
  CheckCircle2,
  Eye,
  FileCode,
  Italic,
  Link2,
  MailPlus,
  RefreshCw,
  Send,
  ShieldAlert,
  Sparkles,
  X,
} from "@/components/icons";
import { Button } from "@/components/ui/button";
import { authFetch } from "@/lib/auth/client";
import type { MailHubProject, ProviderId } from "./types";
import { getProviderDisplayName } from "./utils";

interface TestSendDialogProps {
  isOpen: boolean;
  onClose: () => void;
  project: MailHubProject | null;
  onSuccessSend?: (sentData: {
    projectId: string;
    recipient: string;
    subject: string;
    provider: ProviderId;
    latencyMs: number;
  }) => void;
}

type EditorTab = "html" | "preview";

const DEFAULT_MAILING_NAMES = ["contact", "noreply", "notifications", "billing", "support", "info"] as const;

function splitEmailParts(address: string, fallbackDomain: string): { localPart: string; domain: string } {
  const trimmed = address.trim();
  const atIndex = trimmed.lastIndexOf("@");
  if (atIndex > 0) {
    const localPart = trimmed.slice(0, atIndex).trim() || "contact";
    const domain = trimmed.slice(atIndex + 1).trim().toLowerCase() || fallbackDomain;
    return { localPart, domain };
  }
  return { localPart: trimmed || "contact", domain: fallbackDomain };
}

function buildDefaultHtml(
  project: MailHubProject,
  senderName: string,
  title: string,
  fromAddress = "contact@mail.orbitsaas.cloud",
): string {
  const safeName = senderName.trim() || project.name;
  const safeTitle = title.trim() || "MailHub Test Dispatch";
  return `<div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 560px; margin: 0 auto; padding: 24px; border: 1px solid #e5e7eb; border-radius: 14px; background: #ffffff; color: #111827;">
  <div style="font-size: 12px; font-weight: 600; color: #2563eb; text-transform: uppercase; letter-spacing: 0.06em; margin-bottom: 8px;">${safeName}</div>
  <h2 style="margin: 0 0 12px 0; font-size: 18px; line-height: 1.35;">${safeTitle}</h2>
  <p style="margin: 0 0 16px 0; font-size: 14px; line-height: 1.6; color: #4b5563;">
    Hello! This is a test email sent from <strong>${project.name}</strong> via OrbitMails MailHub.
  </p>
  <div style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 10px; padding: 12px 14px; font-size: 12px; color: #334155;">
    <div><strong>Project:</strong> ${project.name} (${project.slug})</div>
    <div><strong>Sender Name:</strong> ${safeName}</div>
    <div><strong>From:</strong> ${fromAddress}</div>
  </div>
</div>`;
}

function buildPresetHtml(
  preset: "default" | "notification" | "payment",
  project: MailHubProject,
  currentDomain: string,
): { senderName: string; mailingName: string; title: string; html: string } {
  if (preset === "notification") {
    const name = `${project.slug}_notification`;
    const title = `[${project.name}] New activity notification`;
    return {
      senderName: name,
      mailingName: "notifications",
      title,
      html: `<div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 560px; margin: 0 auto; padding: 24px; border: 1px solid #e5e7eb; border-radius: 14px; background: #ffffff; color: #111827;">
  <p style="margin: 0 0 6px 0; font-size: 12px; font-weight: 600; color: #2563eb;">${name}</p>
  <h2 style="margin: 0 0 12px 0; font-size: 18px;">You have a new update</h2>
  <p style="margin: 0 0 16px 0; font-size: 14px; line-height: 1.6; color: #4b5563;">
    A new event was triggered in <strong>${project.name}</strong>. Review the details in your dashboard.
  </p>
  <a href="https://mail.orbitsaas.cloud" style="display: inline-block; padding: 10px 16px; border-radius: 8px; background: #2563eb; color: #ffffff; text-decoration: none; font-size: 13px; font-weight: 600;">Open Dashboard</a>
</div>`,
    };
  }

  if (preset === "payment") {
    const name = `${project.slug}_payment`;
    const title = `Payment Receipt from ${project.name}`;
    return {
      senderName: name,
      mailingName: "billing",
      title,
      html: `<div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 560px; margin: 0 auto; padding: 24px; border: 1px solid #e5e7eb; border-radius: 14px; background: #ffffff; color: #111827;">
  <p style="margin: 0 0 6px 0; font-size: 12px; font-weight: 600; color: #059669;">${name}</p>
  <h2 style="margin: 0 0 12px 0; font-size: 18px;">Payment Confirmed</h2>
  <p style="margin: 0 0 16px 0; font-size: 14px; line-height: 1.6; color: #4b5563;">
    Thank you for your payment to <strong>${project.name}</strong>. Your receipt summary is below.
  </p>
  <table style="width: 100%; border-collapse: collapse; font-size: 13px; background: #f8fafc; border-radius: 8px;">
    <tr><td style="padding: 10px 12px; color: #64748b;">Status</td><td style="padding: 10px 12px; text-align: right; font-weight: 600; color: #059669;">Paid</td></tr>
    <tr><td style="padding: 10px 12px; color: #64748b; border-top: 1px solid #e2e8f0;">Amount</td><td style="padding: 10px 12px; text-align: right; font-weight: 600; border-top: 1px solid #e2e8f0;">$29.00 USD</td></tr>
  </table>
</div>`,
    };
  }

  const title = `MailHub Test Dispatch: ${project.name}`;
  return {
    senderName: project.name,
    mailingName: "contact",
    title,
    html: buildDefaultHtml(project, project.name, title, `contact@${currentDomain}`),
  };
}

export function TestSendDialog({
  isOpen,
  onClose,
  project,
  onSuccessSend,
}: TestSendDialogProps) {
  const [senderName, setSenderName] = useState("");
  const [senderAddress, setSenderAddress] = useState("contact@mail.orbitsaas.cloud");
  const [availableDomains, setAvailableDomains] = useState<string[]>(["mail.orbitsaas.cloud"]);
  const [replyTo, setReplyTo] = useState("");
  const [showReplyTo, setShowReplyTo] = useState(false);
  const [recipient, setRecipient] = useState("");
  const [subject, setSubject] = useState("MailHub Test Dispatch: Intelligent Failover Verification");
  const [htmlBody, setHtmlBody] = useState("");
  const [editorTab, setEditorTab] = useState<EditorTab>("html");
  const [routingMode, setRoutingMode] = useState<"auto" | ProviderId>("auto");
  const [isSending, setIsSending] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const [diagnosticHint, setDiagnosticHint] = useState<string | null>(null);
  const [resultTrace, setResultTrace] = useState<{
    success: boolean;
    providerUsed: ProviderId;
    latencyMs: number;
    messageId?: string;
    deliveryId?: string;
    waterfall: Array<{
      provider: string;
      status: number;
      code?: string;
      message?: string;
      error?: string;
      hint?: string;
      latencyMs?: number;
    }>;
  } | null>(null);

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    if (isOpen && project) {
      const initialTitle = `MailHub Test Dispatch: ${project.name}`;
      const defaultAddr = `contact@${availableDomains[0] || "mail.orbitsaas.cloud"}`;
      setSenderName(project.name);
      setSenderAddress(defaultAddr);
      setReplyTo("");
      setSubject(initialTitle);
      setHtmlBody(buildDefaultHtml(project, project.name, initialTitle, defaultAddr));
      setEditorTab("html");
      setErrorMessage(null);
      setErrorCode(null);
      setDiagnosticHint(null);
      setResultTrace(null);
    }
  }, [isOpen, project?.id]);

  useEffect(() => {
    if (!isOpen) return;
    let active = true;
    void authFetch("/api/domains", { cache: "no-store" })
      .then(async (res) => {
        if (!res.ok) return null;
        return (await res.json()) as { domains?: Array<{ hostname?: string; status?: string }> };
      })
      .then((data) => {
        if (!active || !data?.domains?.length) return;
        const hostnames = Array.from(
          new Set(
            data.domains
              .map((d) => String(d.hostname || "").trim().toLowerCase())
              .filter(Boolean),
          ),
        );
        if (hostnames.length > 0) {
          setAvailableDomains(hostnames);
          setSenderAddress((current) => {
            if (!current || current === "contact@mail.orbitsaas.cloud") {
              return `contact@${hostnames[0]}`;
            }
            return current;
          });
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [isOpen]);

  if (!isOpen || !project) return null;

  const fallbackDomain = availableDomains[0] || "mail.orbitsaas.cloud";
  const effectiveSenderAddress = senderAddress.trim() || `contact@${fallbackDomain}`;
  const currentSenderParts = splitEmailParts(effectiveSenderAddress, fallbackDomain);
  const effectiveDisplayName = senderName.trim() || project.name;
  const senderPreview = `"${effectiveDisplayName}" <${effectiveSenderAddress}>`;

  function wrapSelection(openTag: string, closeTag: string, fallbackText: string) {
    const el = textareaRef.current;
    if (!el) {
      setHtmlBody((prev) => `${prev}${openTag}${fallbackText}${closeTag}`);
      return;
    }
    const start = el.selectionStart ?? htmlBody.length;
    const end = el.selectionEnd ?? htmlBody.length;
    const selected = htmlBody.slice(start, end) || fallbackText;
    const next = `${htmlBody.slice(0, start)}${openTag}${selected}${closeTag}${htmlBody.slice(end)}`;
    setHtmlBody(next);
    setEditorTab("html");
    requestAnimationFrame(() => {
      el.focus();
      const cursor = start + openTag.length + selected.length + closeTag.length;
      el.setSelectionRange(cursor, cursor);
    });
  }

  function applyPreset(preset: "default" | "notification" | "payment") {
    if (!project) return;
    const next = buildPresetHtml(preset, project, currentSenderParts.domain);
    setSenderName(next.senderName);
    setSenderAddress(`${next.mailingName}@${currentSenderParts.domain}`);
    setSubject(next.title);
    setHtmlBody(next.html);
  }

  async function handleExecuteTest() {
    if (!project) return;
    setIsSending(true);
    setErrorMessage(null);
    setErrorCode(null);
    setDiagnosticHint(null);
    setResultTrace(null);

    try {
      const res = await authFetch("/api/admin/mailhub/test-send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectId: project.id,
          recipient: recipient.trim(),
          subject: subject.trim(),
          senderName: effectiveDisplayName,
          senderAddress: effectiveSenderAddress,
          replyTo: replyTo.trim() || undefined,
          html: htmlBody.trim() || undefined,
          routingMode: routingMode === "auto" ? undefined : routingMode,
        }),
      });

      const data = (await res.json().catch(() => null)) as any;

      if (!res.ok || !data?.success) {
        const errorText =
          data?.error ||
          data?.result?.waterfall?.find((w: any) => w.status !== 200)?.message ||
          data?.result?.attempts?.find((a: any) => a.code !== "SUCCESS")?.message ||
          `Failed to send test email (HTTP ${res.status})`;
        setErrorMessage(typeof errorText === "string" ? errorText : JSON.stringify(errorText));
        setErrorCode(data?.errorCode || null);
        setDiagnosticHint(data?.diagnosticHint || null);

        if (data?.result?.waterfall || data?.result?.attempts) {
          const resResult = data.result || {};
          const providerUsed: ProviderId = resResult.providerUsed || project.primaryProvider;
          const waterfall: Array<{
            provider: string;
            status: number;
            code?: string;
            message?: string;
            error?: string;
            hint?: string;
            latencyMs?: number;
          }> =
            resResult.waterfall ||
            resResult.attempts?.map((a: any) => ({
              provider: getProviderDisplayName(a.provider),
              status: a.status || (a.code === "SUCCESS" ? 200 : a.code === "QUOTA_EXCEEDED" ? 429 : 500),
              code: a.code,
              message: a.message || a.error || "Attempt failed",
              hint: a.hint,
              latencyMs: a.latencyMs,
            })) ||
            [];

          setResultTrace({
            success: false,
            providerUsed,
            latencyMs: resResult.latencyMs || 0,
            deliveryId: resResult.deliveryId,
            waterfall,
          });
        }

        onSuccessSend?.({
          projectId: project.id,
          recipient: recipient.trim(),
          subject: subject.trim(),
          provider: data?.result?.providerUsed || project.primaryProvider,
          latencyMs: data?.result?.latencyMs || 0,
        });

        setIsSending(false);
        return;
      }

      const resResult = data.result || {};
      const providerUsed: ProviderId = resResult.providerUsed || project.primaryProvider;
      const latencyMs: number = resResult.latencyMs || 150;
      const waterfall: Array<{ provider: string; status: number; message?: string; error?: string; latencyMs?: number }> =
        resResult.waterfall ||
        resResult.attempts?.map((a: any) => ({
          provider: getProviderDisplayName(a.provider),
          status: a.status || 200,
          message: a.status === 200 ? "Dispatched successfully" : a.error || "Attempt failed",
          latencyMs: a.latencyMs,
        })) || [
          {
            provider: getProviderDisplayName(providerUsed),
            status: 200,
            message: "Dispatched via live routing engine.",
            latencyMs,
          },
        ];

      setResultTrace({
        success: true,
        providerUsed,
        latencyMs,
        messageId: resResult.messageId,
        deliveryId: resResult.deliveryId,
        waterfall,
      });
      setIsSending(false);

      onSuccessSend?.({
        projectId: project.id,
        recipient: recipient.trim(),
        subject: subject.trim(),
        provider: providerUsed,
        latencyMs,
      });
    } catch (err: any) {
      setErrorMessage(err.message || "Network error while triggering test email");
      setIsSending(false);
    }
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="test-send-title"
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
    >
      {/* Backdrop */}
      <div
        className="fixed inset-0 bg-neutral-900/55 backdrop-blur-md transition-opacity"
        onClick={onClose}
      />

      {/* Compose Window Container */}
      <div className="relative flex max-h-[92vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-neutral-200/80 bg-white shadow-2xl dark:border-neutral-800 dark:bg-neutral-900 animate-in fade-in zoom-in-95 duration-200">
        {/* Top Compose Title Bar */}
        <div className="flex items-center justify-between border-b border-neutral-200/80 bg-neutral-50/90 px-5 py-3 dark:border-neutral-800 dark:bg-neutral-950/60">
          <div className="flex items-center gap-3 min-w-0">
            <div
              className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-xl text-[11px] font-bold text-white shadow-xs ${project.brandColor}`}
            >
              {project.avatarInitials}
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h3
                  id="test-send-title"
                  className="truncate text-sm font-semibold text-neutral-900 dark:text-neutral-100"
                >
                  New Test Email — {project.name}
                </h3>
                <span className="hidden sm:inline-flex items-center gap-1 rounded-full bg-blue-100/80 px-2 py-0.5 text-[10px] font-semibold text-blue-700 dark:bg-blue-950/60 dark:text-blue-300">
                  <MailPlus className="h-3 w-3" />
                  Compose
                </span>
              </div>
              <p className="truncate font-mono text-[11px] text-neutral-500 dark:text-neutral-400">
                From: {senderPreview}
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Close dialog"
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-neutral-400 hover:bg-neutral-200/70 hover:text-neutral-700 dark:hover:bg-neutral-800 dark:hover:text-neutral-200 transition-colors"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Scrollable Compose Body & Trace */}
        <div className="flex-1 overflow-y-auto">
          {/* Compose Header Fields */}
          <div className="divide-y divide-neutral-100 border-b border-neutral-200/80 dark:divide-neutral-800/80 dark:border-neutral-800">
            {/* Sender Name Row */}
            <div className="flex flex-wrap items-center gap-2 px-5 py-2.5">
              <label
                htmlFor="test-send-sender-name"
                className="w-16 shrink-0 text-xs font-medium text-neutral-500 dark:text-neutral-400"
              >
                Name
              </label>
              <input
                id="test-send-sender-name"
                type="text"
                value={senderName}
                placeholder={`e.g. ${project.slug}_notification or ${project.name}`}
                onChange={(e) => setSenderName(e.target.value)}
                className="min-w-0 flex-1 bg-transparent text-xs font-medium text-neutral-900 placeholder:text-neutral-400 focus:outline-none dark:text-neutral-100"
              />
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => setSenderName(project.name)}
                  className="rounded-md border border-neutral-200 bg-neutral-50 px-2 py-0.5 text-[10px] font-medium text-neutral-600 hover:border-blue-300 hover:text-blue-700 dark:border-neutral-700 dark:bg-neutral-800 dark:text-neutral-300"
                >
                  {project.name}
                </button>
                <button
                  type="button"
                  onClick={() => setSenderName(`${project.slug}_notification`)}
                  className="rounded-md border border-neutral-200 bg-neutral-50 px-2 py-0.5 font-mono text-[10px] font-medium text-neutral-600 hover:border-blue-300 hover:text-blue-700 dark:border-neutral-700 dark:bg-neutral-800 dark:text-neutral-300"
                >
                  _notification
                </button>
                <button
                  type="button"
                  onClick={() => setSenderName(`${project.slug}_payment`)}
                  className="rounded-md border border-neutral-200 bg-neutral-50 px-2 py-0.5 font-mono text-[10px] font-medium text-neutral-600 hover:border-blue-300 hover:text-blue-700 dark:border-neutral-700 dark:bg-neutral-800 dark:text-neutral-300"
                >
                  _payment
                </button>
                <button
                  type="button"
                  onClick={() => setShowReplyTo((prev) => !prev)}
                  className="ml-1 rounded-md px-1.5 py-0.5 text-[10px] font-semibold text-blue-600 hover:bg-blue-50 dark:text-blue-400 dark:hover:bg-blue-950/40"
                >
                  {showReplyTo ? "Hide Reply-To" : "Reply-To"}
                </button>
              </div>
            </div>

            {/* Sender From Address Row (Any Mailing Name & Any Domain) */}
            <div className="space-y-1.5 px-5 py-2.5">
              <div className="flex items-center gap-2">
                <label
                  htmlFor="test-send-from"
                  className="w-16 shrink-0 text-xs font-medium text-neutral-500 dark:text-neutral-400"
                >
                  From
                </label>
                <input
                  id="test-send-from"
                  type="email"
                  value={senderAddress}
                  placeholder={`e.g. noreply@${fallbackDomain} or any@yourdomain.com`}
                  onChange={(e) => setSenderAddress(e.target.value)}
                  className="min-w-0 flex-1 bg-transparent font-mono text-xs text-neutral-900 placeholder:text-neutral-400 focus:outline-none dark:text-neutral-100"
                />
              </div>
              <div className="flex flex-wrap items-center gap-1 pl-18">
                {DEFAULT_MAILING_NAMES.map((local) => (
                  <button
                    key={local}
                    type="button"
                    onClick={() => setSenderAddress(`${local}@${currentSenderParts.domain}`)}
                    className={`rounded-md border px-1.5 py-0.5 font-mono text-[10px] transition-colors ${
                      currentSenderParts.localPart.toLowerCase() === local
                        ? "border-blue-400 bg-blue-50 font-semibold text-blue-700 dark:border-blue-700 dark:bg-blue-950/50 dark:text-blue-300"
                        : "border-neutral-200 bg-neutral-50 text-neutral-600 hover:border-blue-300 hover:text-blue-700 dark:border-neutral-700 dark:bg-neutral-800 dark:text-neutral-300"
                    }`}
                  >
                    {local}@
                  </button>
                ))}
                {availableDomains.map((dom) => (
                  <button
                    key={dom}
                    type="button"
                    onClick={() => setSenderAddress(`${currentSenderParts.localPart}@${dom}`)}
                    className={`rounded-md border px-1.5 py-0.5 font-mono text-[10px] transition-colors ${
                      currentSenderParts.domain === dom
                        ? "border-emerald-400 bg-emerald-50 font-semibold text-emerald-700 dark:border-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300"
                        : "border-neutral-200 bg-neutral-50 text-neutral-600 hover:border-emerald-300 hover:text-emerald-700 dark:border-neutral-700 dark:bg-neutral-800 dark:text-neutral-300"
                    }`}
                  >
                    @{dom}
                  </button>
                ))}
              </div>
            </div>

            {/* Optional Reply-To Row */}
            {showReplyTo && (
              <div className="flex items-center gap-2 bg-neutral-50/50 px-5 py-2 dark:bg-neutral-950/30">
                <label
                  htmlFor="test-send-reply-to"
                  className="w-16 shrink-0 text-xs font-medium text-neutral-500 dark:text-neutral-400"
                >
                  Reply-To
                </label>
                <input
                  id="test-send-reply-to"
                  type="email"
                  value={replyTo}
                  placeholder="Optional Reply-To address (e.g. support@yourdomain.com)"
                  onChange={(e) => setReplyTo(e.target.value)}
                  className="min-w-0 flex-1 bg-transparent text-xs text-neutral-900 placeholder:text-neutral-400 focus:outline-none dark:text-neutral-100"
                />
              </div>
            )}

            {/* Recipient Row */}
            <div className="flex items-center gap-2 px-5 py-2.5">
              <label
                htmlFor="test-send-recipient"
                className="w-16 shrink-0 text-xs font-medium text-neutral-500 dark:text-neutral-400"
              >
                To
              </label>
              <input
                id="test-send-recipient"
                type="email"
                value={recipient}
                placeholder="recipient@example.com"
                onChange={(e) => setRecipient(e.target.value)}
                className="min-w-0 flex-1 bg-transparent text-xs text-neutral-900 placeholder:text-neutral-400 focus:outline-none dark:text-neutral-100"
              />
            </div>

            {/* Title / Subject Row */}
            <div className="flex items-center gap-2 px-5 py-2.5">
              <label
                htmlFor="test-send-subject"
                className="w-16 shrink-0 text-xs font-medium text-neutral-500 dark:text-neutral-400"
              >
                Title
              </label>
              <input
                id="test-send-subject"
                type="text"
                value={subject}
                placeholder="Email subject / title"
                onChange={(e) => setSubject(e.target.value)}
                className="min-w-0 flex-1 bg-transparent text-xs font-semibold text-neutral-900 placeholder:text-neutral-400 focus:outline-none dark:text-neutral-100"
              />
            </div>
          </div>

          {/* HTML Formatting Toolbar */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-neutral-200/80 bg-neutral-50/70 px-5 py-2 dark:border-neutral-800 dark:bg-neutral-950/40">
            <div className="flex items-center gap-1">
              <div className="inline-flex rounded-lg bg-neutral-200/70 p-0.5 dark:bg-neutral-800">
                <button
                  type="button"
                  onClick={() => setEditorTab("html")}
                  className={`flex items-center gap-1 rounded-md px-2.5 py-1 text-[11px] font-medium transition-colors ${
                    editorTab === "html"
                      ? "bg-white text-blue-700 shadow-2xs dark:bg-neutral-900 dark:text-blue-400 font-semibold"
                      : "text-neutral-600 hover:text-neutral-900 dark:text-neutral-400"
                  }`}
                >
                  <FileCode className="h-3 w-3" />
                  <span>HTML Format</span>
                </button>
                <button
                  type="button"
                  onClick={() => setEditorTab("preview")}
                  className={`flex items-center gap-1 rounded-md px-2.5 py-1 text-[11px] font-medium transition-colors ${
                    editorTab === "preview"
                      ? "bg-white text-blue-700 shadow-2xs dark:bg-neutral-900 dark:text-blue-400 font-semibold"
                      : "text-neutral-600 hover:text-neutral-900 dark:text-neutral-400"
                  }`}
                >
                  <Eye className="h-3 w-3" />
                  <span>Preview</span>
                </button>
              </div>

              {editorTab === "html" && (
                <div className="ml-2 flex items-center gap-0.5 border-l border-neutral-200 pl-2 dark:border-neutral-700">
                  <button
                    type="button"
                    title="Wrap selection with <strong>"
                    onClick={() => wrapSelection("<strong>", "</strong>", "Bold text")}
                    className="flex h-7 w-7 items-center justify-center rounded-md text-neutral-600 hover:bg-neutral-200/70 hover:text-neutral-900 dark:text-neutral-300 dark:hover:bg-neutral-800"
                  >
                    <Bold className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    title="Wrap selection with <em>"
                    onClick={() => wrapSelection("<em>", "</em>", "Italic text")}
                    className="flex h-7 w-7 items-center justify-center rounded-md text-neutral-600 hover:bg-neutral-200/70 hover:text-neutral-900 dark:text-neutral-300 dark:hover:bg-neutral-800"
                  >
                    <Italic className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    title="Insert HTML link"
                    onClick={() => wrapSelection('<a href="https://mail.orbitsaas.cloud" style="color:#2563eb;">', "</a>", "Click here")}
                    className="flex h-7 w-7 items-center justify-center rounded-md text-neutral-600 hover:bg-neutral-200/70 hover:text-neutral-900 dark:text-neutral-300 dark:hover:bg-neutral-800"
                  >
                    <Link2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              )}
            </div>

            {/* Quick Template Presets */}
            <div className="flex items-center gap-1.5 text-[11px]">
              <Sparkles className="h-3 w-3 text-blue-600 dark:text-blue-400" />
              <span className="text-neutral-500">Templates:</span>
              <button
                type="button"
                onClick={() => applyPreset("default")}
                className="rounded-md border border-neutral-200 bg-white px-2 py-0.5 text-[10px] font-medium text-neutral-700 hover:border-blue-300 hover:text-blue-700 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-300"
              >
                Default
              </button>
              <button
                type="button"
                onClick={() => applyPreset("notification")}
                className="rounded-md border border-neutral-200 bg-white px-2 py-0.5 text-[10px] font-medium text-neutral-700 hover:border-blue-300 hover:text-blue-700 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-300"
              >
                Notification
              </button>
              <button
                type="button"
                onClick={() => applyPreset("payment")}
                className="rounded-md border border-neutral-200 bg-white px-2 py-0.5 text-[10px] font-medium text-neutral-700 hover:border-blue-300 hover:text-blue-700 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-300"
              >
                Payment
              </button>
            </div>
          </div>

          {/* HTML Editor / Live Preview Body */}
          <div className="p-4">
            {editorTab === "html" ? (
              <textarea
                ref={textareaRef}
                aria-label="HTML email body"
                value={htmlBody}
                onChange={(e) => setHtmlBody(e.target.value)}
                rows={9}
                placeholder="<div>Write or paste your HTML email content here...</div>"
                className="w-full resize-y rounded-xl border border-neutral-200 bg-neutral-950 p-3.5 font-mono text-[11.5px] leading-relaxed text-neutral-100 placeholder:text-neutral-500 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500 dark:border-neutral-800"
              />
            ) : (
              <div className="overflow-hidden rounded-xl border border-neutral-200 bg-neutral-50 dark:border-neutral-800 dark:bg-neutral-950">
                <iframe
                  title="Test email HTML preview"
                  sandbox=""
                  srcDoc={htmlBody || "<p style='font-family:sans-serif;color:#6b7280;padding:16px;'>No HTML content yet.</p>"}
                  className="h-60 w-full bg-white"
                />
              </div>
            )}

            {/* Error Banner */}
            {errorMessage && (
              <div className="mt-4 space-y-2 rounded-2xl border border-rose-200/80 bg-rose-50/80 p-3.5 text-xs dark:border-rose-900/60 dark:bg-rose-950/30">
                <div className="flex items-start gap-2 text-rose-800 dark:text-rose-300">
                  <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-rose-600 dark:text-rose-400" />
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-semibold">Dispatch Failed:</span>
                      {errorCode && (
                        <span className="rounded bg-rose-200/70 px-1.5 py-0.5 font-mono text-[10px] font-bold text-rose-900 dark:bg-rose-900/60 dark:text-rose-200">
                          {errorCode}
                        </span>
                      )}
                    </div>
                    <div className="whitespace-pre-wrap wrap-break-word font-mono text-[11px]">{errorMessage}</div>
                  </div>
                </div>
                {diagnosticHint && (
                  <div className="rounded-xl border border-amber-200/80 bg-amber-50/90 px-3 py-2 text-[11px] text-amber-950 dark:border-amber-800/50 dark:bg-amber-950/40 dark:text-amber-200">
                    <span className="font-bold">How to fix: </span>
                    <span>{diagnosticHint}</span>
                  </div>
                )}
              </div>
            )}

            {/* Live Result Waterfall Trace */}
            {resultTrace && (
              <div
                className={`mt-4 rounded-2xl border p-4 text-xs ${
                  resultTrace.success
                    ? "border-emerald-200/80 bg-emerald-50/60 dark:border-emerald-900/60 dark:bg-emerald-950/30"
                    : "border-amber-200/80 bg-amber-50/60 dark:border-amber-900/60 dark:bg-amber-950/30"
                }`}
              >
                <div className="flex items-center justify-between font-semibold">
                  <span
                    className={`flex items-center gap-2 ${
                      resultTrace.success
                        ? "text-emerald-800 dark:text-emerald-300"
                        : "text-amber-800 dark:text-amber-300"
                    }`}
                  >
                    {resultTrace.success ? (
                      <>
                        <CheckCircle2 className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
                        Live Dispatch Completed
                      </>
                    ) : (
                      <>
                        <ShieldAlert className="h-4 w-4 text-amber-600 dark:text-amber-400" />
                        Routing Waterfall Traversed
                      </>
                    )}
                  </span>
                  <span
                    className={`rounded-md px-2 py-0.5 font-mono text-xs ${
                      resultTrace.success
                        ? "bg-emerald-100/70 text-emerald-800 dark:bg-emerald-900/50 dark:text-emerald-200"
                        : "bg-amber-100/70 text-amber-800 dark:bg-amber-900/50 dark:text-amber-200"
                    }`}
                  >
                    {resultTrace.latencyMs}ms
                  </span>
                </div>

                {resultTrace.messageId && (
                  <div className="mt-2 truncate font-mono text-[11px] text-emerald-900/80 dark:text-emerald-300/80">
                    Message-ID: {resultTrace.messageId}
                  </div>
                )}

                <div
                  className={`mt-3 space-y-2 border-t pt-2.5 text-neutral-800 dark:text-neutral-200 ${
                    resultTrace.success
                      ? "border-emerald-200/60 dark:border-emerald-900/50"
                      : "border-amber-200/60 dark:border-amber-900/50"
                  }`}
                >
                  <div className="text-[11px] font-semibold uppercase tracking-wider text-neutral-500 dark:text-neutral-400">
                    Live Waterfall Steps:
                  </div>
                  {resultTrace.waterfall.map((step, idx) => (
                    <div
                      key={idx}
                      className="flex items-start justify-between gap-2 rounded-xl border border-neutral-200/50 bg-white/70 p-2.5 dark:border-neutral-700/50 dark:bg-neutral-800/60"
                    >
                      <div className="min-w-0">
                        <span className="font-semibold text-neutral-900 dark:text-neutral-100">
                          {step.provider}:
                        </span>{" "}
                        <span className="text-neutral-600 dark:text-neutral-300">
                          {step.message || step.error || "Processed"}
                        </span>
                      </div>
                      <div className="flex shrink-0 items-center gap-1.5">
                        <span
                          className={`rounded px-1.5 py-0.5 font-mono text-[11px] font-bold ${
                            step.status === 200
                              ? "bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300"
                              : "bg-rose-100 text-rose-700 dark:bg-rose-900/40 dark:text-rose-300"
                          }`}
                        >
                          HTTP {step.status}
                        </span>
                        {step.latencyMs !== undefined && (
                          <span className="font-mono text-[10px] text-neutral-400">
                            {step.latencyMs}ms
                          </span>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>

        {/* Compose Footer Action Bar */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-neutral-200/80 bg-neutral-50/80 px-5 py-3 dark:border-neutral-800 dark:bg-neutral-950/60">
          <div className="flex items-center gap-2">
            <label
              htmlFor="test-send-routing-policy"
              className="text-[11px] font-medium text-neutral-500 dark:text-neutral-400"
            >
              Route:
            </label>
            <select
              id="test-send-routing-policy"
              value={routingMode}
              onChange={(e) => setRoutingMode(e.target.value as "auto" | ProviderId)}
              className="h-9 rounded-xl border border-neutral-200 bg-white px-2.5 text-xs font-medium text-neutral-800 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-200"
            >
              <option value="auto">Smart Waterfall (Auto)</option>
              <option value="brevo">Force Brevo</option>
              <option value="resend">Force Resend</option>
              <option value="sendpulse">Force SendPulse</option>
              <option value="ses">Force Amazon SES</option>
              <option value="zepto">Force ZeptoMail</option>
              <option value="mailketing">Force Mailketing (API v2 / SMTP)</option>
              <option value="cloudflare">Force Cloudflare Direct</option>
            </select>
          </div>

          <div className="flex items-center gap-2.5">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={onClose}
              className="h-9 rounded-xl border-neutral-200 px-3.5 text-xs font-medium text-neutral-700 hover:bg-neutral-100 dark:border-neutral-700 dark:text-neutral-200 dark:hover:bg-neutral-800"
            >
              Discard
            </Button>

            <Button
              type="button"
              variant="default"
              size="sm"
              disabled={isSending || !recipient.trim() || !subject.trim()}
              onClick={handleExecuteTest}
              className="h-9 gap-2 rounded-xl bg-blue-600 px-4 text-xs font-semibold text-white shadow-sm hover:bg-blue-700 disabled:opacity-50"
            >
              {isSending ? (
                <RefreshCw className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Send className="h-3.5 w-3.5" />
              )}
              {isSending ? "Sending..." : "Send"}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
