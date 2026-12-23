import * as crypto from "node:crypto";
import { createLogger } from "@nijakavach/logger";

const logger = createLogger("cases-audit-client");

export interface AuditEventParams {
  actorType: "USER" | "SYSTEM_WORKER" | "SYSTEM_DAEMON" | "COMPLIANCE_OPERATOR" | "COMPLIANCE_OFFICER";
  actorId: string;
  action: string;
  entityType?: string;
  entityId: string;
  correlationId: string;
  payloadDigestSha256?: string;
  metadata?: Record<string, unknown>;
  outcome?: "SUCCESS" | "DENIED" | "FAILURE";
}

function normalizeAuditActorType(
  actorType: AuditEventParams["actorType"]
): "USER" | "SYSTEM_DAEMON" | "COMPLIANCE_OFFICER" {
  if (actorType === "SYSTEM_WORKER") return "SYSTEM_DAEMON";
  if (actorType === "COMPLIANCE_OPERATOR") return "COMPLIANCE_OFFICER";
  return actorType;
}

export interface IAuditClient {
  recordEvent(params: AuditEventParams): Promise<void>;
}

export class HttpAuditClient implements IAuditClient {
  constructor(
    private readonly auditServiceUrl: string = process.env.AUDIT_SERVICE_URL || "http://localhost:4009",
    private readonly internalApiKey: string = process.env.INTERNAL_SERVICE_API_KEY || "internal_dev_secret"
  ) {}

  async recordEvent(params: AuditEventParams): Promise<void> {
    const payloadDigest =
      params.payloadDigestSha256 ||
      crypto
        .createHash("sha256")
        .update(JSON.stringify({ ...params.metadata, action: params.action, entityId: params.entityId }))
        .digest("hex");

    try {
      const res = await fetch(`${this.auditServiceUrl}/v1/audit/events`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Internal-Service-Key": this.internalApiKey,
          "X-Correlation-Id": params.correlationId
        },
        body: JSON.stringify({
          actorType: normalizeAuditActorType(params.actorType),
          actorId: params.actorId,
          action: params.action,
          entityType: params.entityType || "exposure_case",
          entityId: params.entityId,
          correlationId: params.correlationId,
          payloadDigestSha256: payloadDigest,
          outcome: params.outcome || "SUCCESS"
        }),
        signal: AbortSignal.timeout(2000)
      });

      if (!res.ok) {
        const errorBody = await res.text().catch(() => "");
        logger.warn("Audit service returned non-OK status", {
          status: res.status,
          action: params.action,
          entityId: params.entityId,
          errorBody
        });
      }
    } catch (err: any) {
      // In offline or non-mock environments, log warning without failing primary case action
      logger.warn("Failed to dispatch audit log to audit-service", {
        error: err.message,
        action: params.action,
        entityId: params.entityId
      });
    }
  }
}

export class MemoryAuditClient implements IAuditClient {
  public readonly recordedEvents: AuditEventParams[] = [];

  async recordEvent(params: AuditEventParams): Promise<void> {
    this.recordedEvents.push({
      ...params,
      payloadDigestSha256:
        params.payloadDigestSha256 ||
        crypto
          .createHash("sha256")
          .update(JSON.stringify({ ...params.metadata, action: params.action, entityId: params.entityId }))
          .digest("hex")
    });
  }

  public clear(): void {
    this.recordedEvents.length = 0;
  }
}

