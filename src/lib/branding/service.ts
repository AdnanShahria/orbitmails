import { eq } from "drizzle-orm";
import { getDb } from "@/db";
import { appSettings } from "@/db/schema";
import type { Branding } from "./types";
import { getLicenseEntitlements } from "@/lib/licenses/service";

export const APP_SETTINGS_ID = "default";
export const DEFAULT_APP_NAME = "Orbitmails";
export const BRANDING_ICON_KEY = "branding/app-icon";

const BRANDING_CACHE_TTL_MS = 60_000;
const brandingCache = new WeakMap<object, { value: Branding; expiresAt: number }>();

function invalidateBrandingCache(env: CloudflareEnv) {
	if (typeof env.DB === "object" && env.DB !== null) {
		brandingCache.delete(env.DB);
	}
}

export async function getBranding(env: CloudflareEnv): Promise<Branding> {
	const entitlements = await getLicenseEntitlements(env);
	if (!entitlements.canCustomizeBranding) {
		return { appName: DEFAULT_APP_NAME, hasCustomIcon: false, canCustomizeBranding: false };
	}

	const now = Date.now();
	const dbKey = typeof env.DB === "object" && env.DB !== null ? env.DB : null;
	const cached = dbKey ? brandingCache.get(dbKey) : undefined;
	if (cached && now < cached.expiresAt) {
		return cached.value;
	}

	try {
		const [settings] = await getDb(env)
			.select()
			.from(appSettings)
			.where(eq(appSettings.id, APP_SETTINGS_ID))
			.limit(1);
		const branding: Branding = {
			appName: (!settings?.appName || settings.appName === "Orbitflare") ? DEFAULT_APP_NAME : settings.appName,
			hasCustomIcon: !!settings?.iconKey,
			canCustomizeBranding: true,
		};
		if (dbKey) {
			brandingCache.set(dbKey, { value: branding, expiresAt: now + BRANDING_CACHE_TTL_MS });
		}
		return branding;
	} catch {
		return { appName: DEFAULT_APP_NAME, hasCustomIcon: false, canCustomizeBranding: true };
	}
}

export async function updateBranding(
	env: CloudflareEnv,
	input: { appName: string; icon?: File | null },
): Promise<Branding> {
	if (!(await getLicenseEntitlements(env)).canCustomizeBranding) {
		throw new Error("A Pro or Team license is required to customize branding");
	}
	let iconKey: string | undefined;
	if (input.icon) {
		iconKey = BRANDING_ICON_KEY;
		await env.BUCKET.put(iconKey, await input.icon.arrayBuffer(), {
			httpMetadata: { contentType: input.icon.type },
		});
	}

	await getDb(env)
		.insert(appSettings)
		.values({
			id: APP_SETTINGS_ID,
			appName: input.appName,
			iconKey: iconKey ?? null,
		})
		.onConflictDoUpdate({
			target: appSettings.id,
			set: {
				appName: input.appName,
				...(iconKey ? { iconKey } : {}),
				updatedAt: new Date(),
			},
		});
	invalidateBrandingCache(env);
	return getBranding(env);
}
