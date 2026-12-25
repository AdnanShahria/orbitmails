"use client";

import React, { useEffect, useState } from "react";
import { Check, KeyRound, Server, Settings } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";

export interface ProviderConfigItem {
	id: string;
	provider: string;
	label?: string | null;
	dailyLimit: number;
	configured: boolean;
	enabled: boolean;
	apiKeyMasked?: string;
	region?: string;
	bounceAddress?: string;
	smtpHost?: string;
	smtpPort?: number;
	smtpUser?: string;
	smtpPassMasked?: string;
	smtpSecure?: boolean;
	transportMode?: "auto" | "api" | "smtp";
}

interface ProviderCredentialsModalProps {
	isOpen: boolean;
	onClose: () => void;
	provider: ProviderConfigItem | null;
	onSaveProvider: (
		providerId: string,
		updates: {
			dailyLimit?: number;
			label?: string;
			apiKey?: string;
			secretKey?: string;
			region?: string;
			bounceAddress?: string;
			smtpHost?: string;
			smtpPort?: number;
			smtpUser?: string;
			smtpPass?: string;
			smtpSecure?: boolean;
			transportMode?: "auto" | "api" | "smtp";
			enabled?: boolean;
		}
	) => Promise<void>;
}

export function ProviderCredentialsModal({
	isOpen,
	onClose,
	provider,
	onSaveProvider,
}: ProviderCredentialsModalProps) {
	const [dailyLimit, setDailyLimit] = useState(provider?.dailyLimit ?? 100);
	const [apiKey, setApiKey] = useState("");
	const [secretKey, setSecretKey] = useState("");
	const [region, setRegion] = useState(provider?.region || "us-east-1");
	const [bounceAddress, setBounceAddress] = useState(provider?.bounceAddress || "");
	const [transportMode, setTransportMode] = useState<"auto" | "api" | "smtp">(provider?.transportMode || "auto");
	const [smtpHost, setSmtpHost] = useState(provider?.smtpHost || "smtp.mailketing.id");
	const [smtpPort, setSmtpPort] = useState(provider?.smtpPort ?? 587);
	const [smtpUser, setSmtpUser] = useState(provider?.smtpUser || "");
	const [smtpPass, setSmtpPass] = useState("");
	const [smtpSecure, setSmtpSecure] = useState(provider?.smtpSecure ?? false);
	const [isSaving, setIsSaving] = useState(false);
	const [savedSuccess, setSavedSuccess] = useState(false);

	useEffect(() => {
		if (!provider) return;
		setDailyLimit(provider.dailyLimit);
		setApiKey("");
		setSecretKey("");
		setRegion(provider.region || "us-east-1");
		setBounceAddress(provider.bounceAddress || "");
		setTransportMode(provider.transportMode || "auto");
		setSmtpHost(provider.smtpHost || "smtp.mailketing.id");
		setSmtpPort(provider.smtpPort ?? 587);
		setSmtpUser(provider.smtpUser || "");
		setSmtpPass("");
		setSmtpSecure(provider.smtpSecure ?? false);
		setSavedSuccess(false);
	}, [
		provider?.id,
		provider?.dailyLimit,
		provider?.region,
		provider?.bounceAddress,
		provider?.transportMode,
		provider?.smtpHost,
		provider?.smtpPort,
		provider?.smtpUser,
		provider?.smtpSecure,
		isOpen,
	]);

	if (!provider) return null;

	const isMailketing = provider.provider === "mailketing";

	const handleSave = async (e: React.FormEvent) => {
		e.preventDefault();
		try {
			setIsSaving(true);
			await onSaveProvider(provider.id, {
				dailyLimit: Number(dailyLimit),
				apiKey: apiKey.trim() || undefined,
				secretKey: secretKey.trim() || undefined,
				region: region.trim() || undefined,
				bounceAddress: bounceAddress.trim() || undefined,
				...(isMailketing
					? {
							transportMode,
							smtpHost: smtpHost.trim() || undefined,
							smtpPort: Number(smtpPort) || 587,
							smtpUser: smtpUser.trim() || undefined,
							smtpPass: smtpPass.trim() || undefined,
							smtpSecure,
						}
					: {}),
			});
			setSavedSuccess(true);
			setTimeout(() => {
				setSavedSuccess(false);
				onClose();
			}, 1000);
		} catch (err) {
			console.error("Failed to save provider credentials:", err);
		} finally {
			setIsSaving(false);
		}
	};

	return (
		<Dialog open={isOpen} onOpenChange={(open) => { if (!open) onClose(); }}>
			<DialogContent className="max-h-[90vh] max-w-md overflow-y-auto">
				<DialogHeader>
					<div className="flex items-center gap-2">
						<Server className="h-5 w-5 text-neutral-700 dark:text-neutral-300" />
						<DialogTitle>Configure Provider: {provider.label || provider.provider.toUpperCase()}</DialogTitle>
					</div>
					<DialogDescription>
						Update API credentials and daily quota capacity for {provider.provider.toUpperCase()}.
					</DialogDescription>
				</DialogHeader>

				<form onSubmit={handleSave} className="space-y-4 pt-2">
					{/* Daily Quota Limit */}
					<div className="space-y-1.5">
						<Label htmlFor="provider-daily-limit" className="text-xs font-semibold">
							Provider Daily Hard Quota Limit
						</Label>
						<div className="relative">
							<Input
								id="provider-daily-limit"
								type="number"
								min={1}
								value={dailyLimit}
								onChange={(e) => setDailyLimit(Math.max(1, parseInt(e.target.value, 10) || 1))}
								className="h-9 pr-14 text-sm font-semibold"
							/>
							<span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-xs text-neutral-400">
								/day
							</span>
						</div>
						<p className="text-[11px] text-neutral-500">
							The maximum emails this provider allows per day across all projects combined.
						</p>
					</div>

					{/* Mailketing Transport Mode */}
					{isMailketing && (
						<div className="space-y-1.5">
							<Label htmlFor="provider-transport-mode" className="text-xs font-semibold">
								Transport Mode
							</Label>
							<select
								id="provider-transport-mode"
								value={transportMode}
								onChange={(e) => setTransportMode(e.target.value as "auto" | "api" | "smtp")}
								className="flex h-9 w-full rounded-md border border-neutral-200 bg-white px-3 text-xs font-medium text-neutral-900 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500 dark:border-neutral-800 dark:bg-neutral-950 dark:text-neutral-100"
							>
								<option value="auto">Auto (API v2 + SMTP fallback)</option>
								<option value="api">HTTP API v2 (Workers native)</option>
								<option value="smtp">SMTP Relay (smtp.mailketing.id)</option>
							</select>
						</div>
					)}

					{/* API Key / Binding Notice */}
					{provider.provider === "cloudflare" ? (
						<div className="rounded-xl border border-blue-200/80 bg-blue-50/70 p-3 text-xs text-blue-900 dark:border-blue-900/50 dark:bg-blue-950/30 dark:text-blue-200">
							<p className="font-semibold">Cloudflare Worker Email Binding</p>
							<p className="mt-1 text-[11px] leading-relaxed opacity-90">
								Cloudflare Email Routing uses the Worker <code className="font-mono">EMAIL</code> binding automatically and dispatches using your requested sender address and display name across all enabled domains.
							</p>
						</div>
					) : (
						<div className="space-y-1.5">
							<Label htmlFor="provider-api-key" className="text-xs font-semibold">
								{provider.provider === "ses"
									? "AWS Access Key ID"
									: isMailketing
										? "Mailketing API Token"
										: `${provider.provider.toUpperCase()} API Key`}
							</Label>
							<Input
								id="provider-api-key"
								type="password"
								placeholder={
									provider.apiKeyMasked ||
									(isMailketing ? "Paste Mailketing API Token..." : "Paste new API Key...")
								}
								value={apiKey}
								onChange={(e) => setApiKey(e.target.value)}
								className="h-9 font-mono text-xs"
							/>
							{provider.apiKeyMasked && (
								<p className="text-[11px] text-neutral-400">
									Currently configured: <code className="font-mono text-neutral-600 dark:text-neutral-300">{provider.apiKeyMasked}</code>
								</p>
							)}
						</div>
					)}

					{/* Mailketing SMTP Relay Specifics */}
					{isMailketing && (
						<div className="space-y-3 rounded-xl border border-teal-200/80 bg-teal-50/50 p-3 dark:border-teal-900/50 dark:bg-teal-950/20">
							<div>
								<p className="text-xs font-semibold text-teal-900 dark:text-teal-200">
									SMTP Relay Settings (Optional)
								</p>
								<p className="mt-0.5 text-[11px] text-teal-800/80 dark:text-teal-300/80">
									Used when Transport Mode is set to SMTP or as fallback from API v2.
								</p>
							</div>

							<div className="grid grid-cols-3 gap-2">
								<div className="col-span-2 space-y-1">
									<Label htmlFor="provider-smtp-host" className="text-[11px] font-semibold">
										SMTP Host
									</Label>
									<Input
										id="provider-smtp-host"
										value={smtpHost}
										onChange={(e) => setSmtpHost(e.target.value)}
										placeholder="smtp.mailketing.id"
										className="h-8 bg-white font-mono text-xs dark:bg-neutral-950"
									/>
								</div>
								<div className="space-y-1">
									<Label htmlFor="provider-smtp-port" className="text-[11px] font-semibold">
										SMTP Port
									</Label>
									<Input
										id="provider-smtp-port"
										type="number"
										min={1}
										max={65535}
										value={smtpPort}
										onChange={(e) => {
											const port = parseInt(e.target.value, 10) || 587;
											setSmtpPort(port);
											if (port === 465) setSmtpSecure(true);
											else if (port === 587) setSmtpSecure(false);
										}}
										placeholder="587"
										className="h-8 bg-white font-mono text-xs dark:bg-neutral-950"
									/>
								</div>
							</div>

							<div className="space-y-1">
								<Label htmlFor="provider-smtp-user" className="text-[11px] font-semibold">
									SMTP Username
								</Label>
								<Input
									id="provider-smtp-user"
									value={smtpUser}
									onChange={(e) => setSmtpUser(e.target.value)}
									placeholder="e.g. your-mailketing-user@domain.com"
									className="h-8 bg-white font-mono text-xs dark:bg-neutral-950"
								/>
							</div>

							<div className="space-y-1">
								<Label htmlFor="provider-smtp-pass" className="text-[11px] font-semibold">
									SMTP Password
								</Label>
								<Input
									id="provider-smtp-pass"
									type="password"
									value={smtpPass}
									onChange={(e) => setSmtpPass(e.target.value)}
									placeholder={provider.smtpPassMasked || "Paste SMTP Password..."}
									className="h-8 bg-white font-mono text-xs dark:bg-neutral-950"
								/>
								{provider.smtpPassMasked && (
									<p className="text-[10px] text-neutral-500">
										Currently configured: <code className="font-mono text-neutral-700 dark:text-neutral-300">{provider.smtpPassMasked}</code>
									</p>
								)}
							</div>

							<label
								htmlFor="provider-smtp-secure"
								className="flex cursor-pointer items-center gap-2 text-[11px] font-medium text-neutral-800 dark:text-neutral-200"
							>
								<input
									id="provider-smtp-secure"
									type="checkbox"
									checked={smtpSecure}
									onChange={(e) => setSmtpSecure(e.target.checked)}
									className="h-3.5 w-3.5 rounded border-neutral-300 text-teal-600 focus:ring-teal-500"
								/>
								<span>Use implicit SSL/TLS (port 465)</span>
							</label>

							<p className="border-t border-teal-200/70 pt-2 text-[11px] leading-relaxed text-teal-900/90 dark:border-teal-900/50 dark:text-teal-200/90">
								Reminder: Verify your sender domain in the Mailketing Dashboard (<span className="font-semibold">Pengaturan → Sender &amp; Domain</span>) before dispatching.
							</p>
						</div>
					)}

					{/* AWS SES Specifics */}
					{provider.provider === "ses" && (
						<>
							<div className="space-y-1.5">
								<Label htmlFor="provider-secret-key" className="text-xs font-semibold">
									AWS Secret Access Key
								</Label>
								<Input
									id="provider-secret-key"
									type="password"
									placeholder="Paste AWS Secret Access Key..."
									value={secretKey}
									onChange={(e) => setSecretKey(e.target.value)}
									className="h-9 font-mono text-xs"
								/>
							</div>

							<div className="space-y-1.5">
								<Label htmlFor="provider-region" className="text-xs font-semibold">
									AWS Region
								</Label>
								<Input
									id="provider-region"
									value={region}
									onChange={(e) => setRegion(e.target.value)}
									placeholder="e.g. us-east-1"
									className="h-9 font-mono text-xs"
								/>
							</div>
						</>
					)}

					{/* Zepto Specifics */}
					{(provider.provider === "zepto" || provider.provider === "zeptomail") && (
						<div className="space-y-1.5">
							<Label htmlFor="provider-bounce" className="text-xs font-semibold">
								Bounce Address
							</Label>
							<Input
								id="provider-bounce"
								value={bounceAddress}
								onChange={(e) => setBounceAddress(e.target.value)}
								placeholder="e.g. bounce@yourdomain.com"
								className="h-9 text-xs"
							/>
						</div>
					)}

					<div className="flex items-center justify-end gap-2 pt-3">
						<Button type="button" variant="outline" size="sm" onClick={onClose} className="h-8 text-xs">
							Cancel
						</Button>
						<Button type="submit" size="sm" disabled={isSaving} className="h-8 gap-1.5 text-xs font-semibold">
							{savedSuccess ? (
								<>
									<Check className="h-3.5 w-3.5 text-emerald-400" />
									Saved!
								</>
							) : isSaving ? (
								"Saving..."
							) : (
								"Save Credentials"
							)}
						</Button>
					</div>
				</form>
			</DialogContent>
		</Dialog>
	);
}
