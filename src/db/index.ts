import { drizzle } from "drizzle-orm/d1";
import { schema } from "@/db/schema";
import { isExternalDatabase } from "./external";

export type AppDatabase = ReturnType<typeof createD1Db>;

const dbCache = new WeakMap<D1Database, AppDatabase>();

function createD1Db(d1: D1Database) {
	return drizzle(d1, { schema });
}

/**
 * The drizzle instance for `env.DB`. That is the D1 binding by default; when `DATABASE_URL` selects another
 * database `env.DB` is an external database (see `withDatabase`) that builds its own dialect's instance.
 * Everything is typed as SQLite, the dialect the app is written against (see compat.ts).
 */
export function createDb(d1: D1Database): AppDatabase {
	const cached = dbCache.get(d1);
	if (cached) return cached;
	const db = isExternalDatabase(d1) ? (d1.createDrizzle(schema as never) as AppDatabase) : createD1Db(d1);
	dbCache.set(d1, db);
	return db;
}

export function getDb(env: Pick<CloudflareEnv, "DB">) {
	if (!env.DB) {
		throw new Error("No database binding configured");
	}
	return createDb(env.DB);
}

export { schema };
