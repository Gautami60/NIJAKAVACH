import * as http from "node:http";
import * as crypto from "node:crypto";
import { Pool } from "pg";
import { validateEnv, BaseEnvSchema } from "@nijakavach/config";
import { createLogger } from "@nijakavach/logger";
import { HealthChecker, generateCorrelationId } from "@nijakavach/observability";
import { validateInternalServiceKey } from "@nijakavach/security";

import {
  AuditEventRecord,
  AuditRepositoryBundle,
  AuditActorType,
  AuditOutcome
} from "./repositories/interfaces";
import { PostgresAuditEventRepository } from "./repositories/postgres-repositories";
import { MemoryAuditEventRepository } from "./repositories/memory-repositories";
import {
  createDatabasePool,
  checkDatabaseHealth,
  closeDatabasePool
} from "./db/pool";
import { AuditMigrator } from "./db/migrator";

export {
  AuditEventRecord,
  AuditRepositoryBundle,
  AuditActorType,
  AuditOutcome
};

export interface AuditLedgerEntry {
  id: string;
  eventType: string;
  actor: string;
  correlationId: string;
  timestamp: string;
  previousHash: string;
  entryHash: string;
}

export interface AuditServerOptions {
  port?: number;
  internalApiKey?: string;
  dbPool?: Pool;
  usePostgres?: boolean;
  repositories?: AuditRepositoryBundle;
}

export function createAuditServer(options?: AuditServerOptions): {
  server: http.Server;
  healthChecker: HealthChecker;
  dbPool?: Pool;
  repos: AuditRepositoryBundle;
  migrator?: AuditMigrator;
  ledger: AuditEventRecord[];
  appendAuditEntry: (eventType: string, actor: string, correlationId: string) => Promise<AuditEventRecord>;
  close: () => Promise<void>;
} {
  const env = validateEnv(BaseEnvSchema);
  const internalApiKey = options?.internalApiKey || env.INTERNAL_SERVICE_API_KEY;
  const logger = createLogger("audit-service", env.LOG_LEVEL);
  const healthChecker = new HealthChecker("audit-service");

  let dbPool: Pool | undefined = options?.dbPool;
  let migrator: AuditMigrator | undefined;
  let repos: AuditRepositoryBundle;

  const memoryRepo = new MemoryAuditEventRepository();

  const isProduction = process.env.NODE_ENV === "production";
  const shouldTryPostgres = options?.usePostgres ?? (process.env.USE_POSTGRES === "true" || isProduction);

  if (options?.repositories) {
    repos = options.repositories;
  } else if (shouldTryPostgres) {
    try {
      if (!dbPool) {
        dbPool = createDatabasePool();
      }
      migrator = new AuditMigrator(dbPool);
      repos = {
        events: new PostgresAuditEventRepository(dbPool)
      };
    } catch (err: any) {
      if (isProduction) {
        logger.error("FATAL: Failed to initialize PostgreSQL pool for audit-service in production", { error: err.message });
        throw err;
      }
      logger.warn("PostgreSQL unavailable; falling back to in-memory repositories in non-production", { error: err.message });
      repos = {
        events: memoryRepo
      };
    }
  } else {
    repos = {
      events: memoryRepo
    };
  }

  // Health Component Checks
  if (dbPool) {
    healthChecker.registerComponentCheck("audit_database_pool", async () => {
      const health = await checkDatabaseHealth(dbPool!);
      return {
        status: health.isHealthy ? "UP" : "DOWN",
        message: health.isHealthy
          ? `PostgreSQL audit pool connected (${health.latencyMs}ms)`
          : `PostgreSQL connection error: ${health.error}`
      };
    });
  } else {
    healthChecker.registerComponentCheck("audit_db_schema", async () => ({
      status: isProduction ? "DOWN" : "UP",
      message: isProduction
        ? "Production database unconfigured"
        : "Schema 'audit' active in memory (development mode)"
    }));
  }

  async function appendAuditEntry(
    eventType: string,
    actor: string,
    correlationId: string,
    actorType: AuditActorType = "SYSTEM_DAEMON",
    entityType = "system",
    entityId = "audit-entry",
    outcome: AuditOutcome = "SUCCESS"
  ): Promise<AuditEventRecord> {
    const payloadDigest = crypto.createHash("sha256").update(`${eventType}:${actor}:${correlationId}`).digest("hex");
    return repos.events.append({
      actorType,
      actorId: actor,
      action: eventType,
      entityType,
      entityId,
      correlationId,
      payloadDigestSha256: payloadDigest,
      outcome
    });
  }

  const server = http.createServer(async (req, res) => {
    const correlationId = (req.headers["x-correlation-id"] as string) || generateCorrelationId();
    logger.info("Audit service request", { method: req.method, path: req.url, correlationId });
    res.setHeader("Content-Type", "application/json");
    res.setHeader("X-Correlation-Id", correlationId);

    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);

    const sendJson = (statusCode: number, payload: unknown) => {
      res.writeHead(statusCode);
      res.end(JSON.stringify(payload));
    };

    const sendError = (statusCode: number, code: string, message: string) => {
      sendJson(statusCode, {
        success: false,
        error: { code, message },
        requestId: correlationId
      });
    };

    if (url.pathname === "/health") {
      sendJson(200, healthChecker.executeLiveness());
      return;
    }

    if (url.pathname === "/ready") {
      const ready = await healthChecker.executeReadiness();
      sendJson(ready.status === "DOWN" ? 503 : 200, ready);
      return;
    }

    // Validate internal key
    const providedKey = req.headers["x-internal-service-key"] as string | undefined;
    if (!validateInternalServiceKey(providedKey, internalApiKey)) {
      sendError(403, "FORBIDDEN", "Direct service access prohibited; requests must route through API Gateway.");
      return;
    }

    if (req.method === "POST" && url.pathname === "/v1/audit/events") {
      try {
        let body = "";
        req.on("data", chunk => { body += chunk; });
        req.on("end", async () => {
          try {
            const data = body ? JSON.parse(body) : {};
            const record = await repos.events.append({
              actorType: data.actorType || "SYSTEM_DAEMON",
              actorId: data.actorId || "system",
              action: data.action || data.eventType || "GENERIC_EVENT",
              entityType: data.entityType || "general",
              entityId: data.entityId || "default",
              correlationId: data.correlationId || correlationId,
              payloadDigestSha256: data.payloadDigestSha256 || crypto.createHash("sha256").update(body).digest("hex"),
              outcome: data.outcome || "SUCCESS"
            });
            sendJson(201, { success: true, data: record, requestId: correlationId });
          } catch (e: any) {
            sendError(400, "VALIDATION_ERROR", e.message || "Failed to parse body");
          }
        });
        return;
      } catch (err: any) {
        sendError(500, "INTERNAL_ERROR", err.message || "Internal error recording event");
        return;
      }
    }

    if (req.method === "GET" && url.pathname === "/v1/audit/logs") {
      const records = await repos.events.list(100);
      sendJson(200, {
        success: true,
        data: records,
        requestId: correlationId
      });
      return;
    }

    if (req.method === "GET" && url.pathname === "/v1/audit/verify-chain") {
      const result = await repos.events.verifyChain(500);
      sendJson(200, {
        success: true,
        data: result,
        requestId: correlationId
      });
      return;
    }

    sendError(404, "NOT_FOUND", "Endpoint not found");
  });

  const close = async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (dbPool) {
      await closeDatabasePool(dbPool);
    }
  };

  return {
    server,
    healthChecker,
    dbPool,
    repos,
    migrator,
    ledger: (repos.events as any).ledger || [],
    appendAuditEntry,
    close
  };
}

if (require.main === module) {
  const env = validateEnv(BaseEnvSchema);
  const logger = createLogger("audit-service", env.LOG_LEVEL);
  const { server } = createAuditServer({
    usePostgres: process.env.USE_POSTGRES === "true"
  });
  const PORT = 4009;

  server.listen(PORT, () => {
    logger.info(`NIJAKAVACH Audit Service listening on port ${PORT}`);
  });

  process.on("SIGTERM", () => server.close(() => process.exit(0)));
  process.on("SIGINT", () => server.close(() => process.exit(0)));
}
