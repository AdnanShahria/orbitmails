import { formatEmailAddress, getEmailAddress, parseEmailAddressParts } from "@/lib/email/address";

export const CANONICAL_OUTBOUND_SENDER = "contact@mail.orbitsaas.cloud";

export function isNonRoutableInternalAddress(address: string): boolean {
	const trimmed = address.trim().toLowerCase();
	if (!trimmed) return true;
	const atIndex = trimmed.lastIndexOf("@");
	if (atIndex <= 0) return true;
	const domain = trimmed.slice(atIndex + 1);
	if (!domain || !domain.includes(".")) return true;
	return trimmed.endsWith(".internal") || trimmed.endsWith("@internal");
}

/**
 * Resolves an outbound sender address while preserving any routable domain and mailing name.
 * Non-routable/internal addresses (e.g. `*.internal` or invalid addresses) fall back to
 * `canonicalAddress`. When `options.forceCanonical` is true, addresses outside the canonical
 * domain are rewritten to `canonicalAddress` with the original address preserved in `Reply-To`.
 */
export function resolveCanonicalOutboundSender(
	from: string,
	existingHeaders?: Record<string, string>,
	canonicalAddress: string = CANONICAL_OUTBOUND_SENDER,
	options?: { forceCanonical?: boolean },
): { from: string; originalAddress: string; headers: Record<string, string> } {
	const raw = String(from || "").trim();
	const parts = parseEmailAddressParts(raw);
	const displayName = parts.name?.replace(/["\r\n]/g, "").trim() || null;
	const originalAddress = (parts.address || getEmailAddress(raw)).trim().toLowerCase();
	const headers: Record<string, string> = { ...(existingHeaders ?? {}) };
	const canonicalDomain = extractDomain(canonicalAddress);
	const originalDomain = extractDomain(originalAddress);
	const isRoutable = !isNonRoutableInternalAddress(originalAddress);

	if (!options?.forceCanonical) {
		if (originalAddress && isRoutable) {
			return {
				from: formatEmailAddress(originalAddress, displayName),
				originalAddress,
				headers,
			};
		}
		return {
			from: formatEmailAddress(canonicalAddress, displayName),
			originalAddress,
			headers,
		};
	}

	if (originalAddress && canonicalDomain && originalDomain === canonicalDomain) {
		return {
			from: formatEmailAddress(originalAddress, displayName),
			originalAddress,
			headers,
		};
	}

	if (
		originalAddress &&
		isRoutable &&
		originalAddress !== canonicalAddress.toLowerCase() &&
		!headers["Reply-To"] &&
		!headers["reply-to"]
	) {
		headers["Reply-To"] = originalAddress;
	}

	return {
		from: formatEmailAddress(canonicalAddress, displayName),
		originalAddress,
		headers,
	};
}

export function resolveOutboundSender(
	from: string,
	existingHeaders?: Record<string, string>,
	fallbackAddress: string = CANONICAL_OUTBOUND_SENDER,
): { from: string; originalAddress: string; headers: Record<string, string> } {
	return resolveCanonicalOutboundSender(from, existingHeaders, fallbackAddress, { forceCanonical: false });
}

export function toBase64(buffer: ArrayBuffer): string {
	const bytes = new Uint8Array(buffer);
	let binary = "";
	for (let offset = 0; offset < bytes.length; offset += 0x8000) {
		binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
	}
	return btoa(binary);
}

export function extractDomain(emailOrHostname: string): string {
	const address = getEmailAddress(emailOrHostname);
	const parts = address.split("@");
	return parts.length > 1 ? parts[1].toLowerCase() : address.toLowerCase();
}

export function mintMessageId(from: string): string {
	const domain = extractDomain(from) || "mail.orbitsaas.cloud";
	const id = typeof crypto !== "undefined" && crypto.randomUUID
		? crypto.randomUUID()
		: `${Date.now()}-${Math.random().toString(36).substring(2, 10)}`;
	return `<${id}@${domain}>`;
}

export async function fetchWithTimeout(
	url: string,
	init: RequestInit,
	timeoutMs = 15000,
): Promise<Response> {
	let signal: AbortSignal;
	let timeoutId: any;

	if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
		signal = AbortSignal.timeout(timeoutMs);
	} else {
		const controller = new AbortController();
		timeoutId = setTimeout(() => controller.abort(), timeoutMs);
		signal = controller.signal;
	}

	try {
		const response = await fetch(url, {
			...init,
			signal: init.signal || signal,
		});
		return response;
	} finally {
		if (timeoutId) {
			clearTimeout(timeoutId);
		}
	}
}
