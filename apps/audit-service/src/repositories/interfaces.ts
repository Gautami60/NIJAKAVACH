import { PoolClient } from "pg";

export type AuditActorType = "USER" | "SYSTEM_DAEMON" | "COMPLIANCE_OFFICER";
export type AuditOutcome = "SUCCESS" | "DENIED" | "FAILURE";

export interface AuditEventRecord {
  id: string;
  actorType: AuditActorType;
  actorId: string;
  action: string;
  entityType: string;
  entityId: string;
  correlationId: string;
  payloadDigestSha256: string;
  outcome: AuditOutcome;
  previousBlockHash: string;
  blockHash: string;
  timestamp: string;
}

export interface IAuditEventRepository {
  append(
    entry: Omit<AuditEventRecord, "id" | "timestamp" | "blockHash" | "previousBlockHash">,
    client?: PoolClient
  ): Promise<AuditEventRecord>;
  getLatest(client?: PoolClient): Promise<AuditEventRecord | null>;
  list(limit?: number, client?: PoolClient): Promise<AuditEventRecord[]>;
  verifyChain(limit?: number, client?: PoolClient): Promise<{ chainValid: boolean; totalBlocks: number }>;
}

export interface AuditRepositoryBundle {
  events: IAuditEventRepository;
}

