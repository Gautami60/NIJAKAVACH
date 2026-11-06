import { Pool, PoolClient } from "pg";
import { createLogger } from "@nijakavach/logger";

const logger = createLogger("discovery-db");

export interface DatabasePoolConfig {
  connectionString?: string;
  maxConnections?: number;
  idleTimeoutMillis?: number;
  connectionTimeoutMillis?: number;
  statementTimeoutMs?: number;
}

export function createDatabasePool(config?: DatabasePoolConfig): Pool {
  const defaultUrl = "postgresql://discovery_svc_role:discovery_dev_pwd@localhost:5432/nijakavach_dev?schema=discovery";
  const connectionString =
    config?.connectionString ||
    process.env.DISCOVERY_DB_URL ||
    process.env.DATABASE_URL ||
    defaultUrl;

  const pool = new Pool({
    connectionString,
    max: config?.maxConnections || 10,
    idleTimeoutMillis: config?.idleTimeoutMillis || 30000,
    connectionTimeoutMillis: config?.connectionTimeoutMillis || 5000
  });

  pool.on("connect", async (client: PoolClient) => {
    try {
      const statementTimeout = config?.statementTimeoutMs || 10000;
      await client.query(`SET statement_timeout = '${statementTimeout}';`);
      await client.query("SET search_path TO discovery, public;");
    } catch (err: any) {
      logger.error("Failed to initialize discovery database client session settings", { error: err.message });
    }
  });

  pool.on("error", (err: Error) => {
    logger.error("Unexpected discovery PostgreSQL pool client error", { error: err.message });
  });

  return pool;
}

export async function checkDatabaseHealth(pool: Pool): Promise<{ isHealthy: boolean; latencyMs: number; error?: string }> {
  const start = Date.now();
  try {
    const res = await pool.query("SELECT 1 as ping;");
    const latencyMs = Date.now() - start;
    if (res.rows[0]?.ping === 1) {
      return { isHealthy: true, latencyMs };
    }
    return { isHealthy: false, latencyMs, error: "Unexpected ping response" };
  } catch (err: any) {
    return { isHealthy: false, latencyMs: Date.now() - start, error: err.message || "Database ping failed" };
  }
}

export async function withTransaction<T>(
  pool: Pool,
  action: (client: PoolClient) => Promise<T>
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN;");
    const result = await action(client);
    await client.query("COMMIT;");
    return result;
  } catch (err) {
    try {
      await client.query("ROLLBACK;");
    } catch (rollbackErr: any) {
      logger.error("Failed to rollback discovery transaction", { error: rollbackErr.message });
    }
    throw err;
  } finally {
    client.release();
  }
}

export async function closeDatabasePool(pool: Pool): Promise<void> {
  try {
    await pool.end();
    logger.info("Discovery PostgreSQL pool closed successfully");
  } catch (err: any) {
    logger.error("Error closing discovery PostgreSQL pool", { error: err.message });
  }
}

