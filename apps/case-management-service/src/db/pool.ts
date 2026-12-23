import { Pool, PoolConfig } from "pg";
import { createLogger } from "@nijakavach/logger";

const logger = createLogger("cases-db");

export function createDatabasePool(customConfig?: PoolConfig): Pool {
  const connectionString =
    process.env.CASES_DB_URL ||
    process.env.DATABASE_URL ||
    "postgresql://cases_svc_role:cases_dev_pwd@localhost:5432/nijakavach_dev?schema=cases";

  const config: PoolConfig = {
    connectionString,
    options: "-c search_path=cases,public -c statement_timeout=10000",
    max: parseInt(process.env.DB_POOL_MAX || "10", 10),
    idleTimeoutMillis: parseInt(process.env.DB_POOL_IDLE_TIMEOUT_MS || "30000", 10),
    connectionTimeoutMillis: parseInt(process.env.DB_POOL_CONN_TIMEOUT_MS || "5000", 10),
    ...customConfig
  };

  const pool = new Pool(config);

  pool.on("error", (err) => {
    logger.error("Unexpected error on idle PostgreSQL client (cases pool)", { error: err.message });
  });

  return pool;
}

export async function checkDatabaseHealth(pool: Pool): Promise<{ isHealthy: boolean; latencyMs: number; error?: string }> {
  const start = Date.now();
  try {
    const res = await pool.query("SELECT 1 AS ping;");
    const latencyMs = Date.now() - start;
    if (res.rows[0]?.ping === 1) {
      return { isHealthy: true, latencyMs };
    }
    return { isHealthy: false, latencyMs, error: "Unexpected query result" };
  } catch (err: any) {
    return { isHealthy: false, latencyMs: Date.now() - start, error: err.message || "Database ping failed" };
  }
}

export async function closeDatabasePool(pool: Pool): Promise<void> {
  try {
    await pool.end();
    logger.info("Case Management PostgreSQL pool closed successfully");
  } catch (err: any) {
    logger.warn("Error closing Case Management PostgreSQL pool", { error: err.message });
  }
}

