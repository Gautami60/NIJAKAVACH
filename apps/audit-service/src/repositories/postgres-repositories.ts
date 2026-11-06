import * as crypto from "node:crypto";
import { Pool, PoolClient } from "pg";
import { AuditEventRecord, IAuditEventRepository, AuditActorType, AuditOutcome } from "./interfaces";

const GENESIS_HASH = "0000000000000000000000000000000000000000000000000000000000000000";

export class PostgresAuditEventRepository implements IAuditEventRepository {
  constructor(private pool: Pool) {}

  private getExecutor(client?: PoolClient) {
    return client || this.pool;
  }

  private computeHash(
    previousHash: string,
    timestamp: string,
    actorType: string,
    actorId: string,
    action: string,
    entityType: string,
    entityId: string,
    correlationId: string,
    payloadDigest: string,
    outcome: string
  ): string {
    return crypto
      .createHash("sha256")
      .update(
        `${previousHash}:${timestamp}:${actorType}:${actorId}:${action}:${entityType}:${entityId}:${correlationId}:${payloadDigest}:${outcome}`
      )
      .digest("hex");
  }

  async getLatest(client?: PoolClient): Promise<AuditEventRecord | null> {
    const exec = this.getExecutor(client);
    const res = await exec.query(
      `SELECT id, actor_type, actor_id, action, entity_type, entity_id, correlation_id,
              payload_digest_sha256, outcome, previous_block_hash, block_hash, timestamp
       FROM audit.audit_events
       ORDER BY timestamp DESC, id DESC
       LIMIT 1;`
    );

    if (res.rows.length === 0) return null;
    const row = res.rows[0];
    return {
      id: row.id,
      actorType: row.actor_type as AuditActorType,
      actorId: row.actor_id,
      action: row.action,
      entityType: row.entity_type,
      entityId: row.entity_id,
      correlationId: row.correlation_id,
      payloadDigestSha256: row.payload_digest_sha256,
      outcome: row.outcome as AuditOutcome,
      previousBlockHash: row.previous_block_hash,
      blockHash: row.block_hash,
      timestamp: row.timestamp.toISOString()
    };
  }

  async append(
    entry: Omit<AuditEventRecord, "id" | "timestamp" | "blockHash" | "previousBlockHash">,
    client?: PoolClient
  ): Promise<AuditEventRecord> {
    const exec = this.getExecutor(client);
    const latest = await this.getLatest(client);
    const previousBlockHash = latest ? latest.blockHash : GENESIS_HASH;

    const id = crypto.randomUUID();
    const timestamp = new Date().toISOString();
    const blockHash = this.computeHash(
      previousBlockHash,
      timestamp,
      entry.actorType,
      entry.actorId,
      entry.action,
      entry.entityType,
      entry.entityId,
      entry.correlationId,
      entry.payloadDigestSha256,
      entry.outcome
    );

    const res = await exec.query(
      `INSERT INTO audit.audit_events (
         id, actor_type, actor_id, action, entity_type, entity_id, correlation_id,
         payload_digest_sha256, outcome, previous_block_hash, block_hash, timestamp
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
       RETURNING id, actor_type, actor_id, action, entity_type, entity_id, correlation_id,
                 payload_digest_sha256, outcome, previous_block_hash, block_hash, timestamp;`,
      [
        id,
        entry.actorType,
        entry.actorId,
        entry.action,
        entry.entityType,
        entry.entityId,
        entry.correlationId,
        entry.payloadDigestSha256,
        entry.outcome,
        previousBlockHash,
        blockHash,
        timestamp
      ]
    );

    const row = res.rows[0];
    return {
      id: row.id,
      actorType: row.actor_type as AuditActorType,
      actorId: row.actor_id,
      action: row.action,
      entityType: row.entity_type,
      entityId: row.entity_id,
      correlationId: row.correlation_id,
      payloadDigestSha256: row.payload_digest_sha256,
      outcome: row.outcome as AuditOutcome,
      previousBlockHash: row.previous_block_hash,
      blockHash: row.block_hash,
      timestamp: row.timestamp.toISOString()
    };
  }

  async list(limit = 100, client?: PoolClient): Promise<AuditEventRecord[]> {
    const exec = this.getExecutor(client);
    const res = await exec.query(
      `SELECT id, actor_type, actor_id, action, entity_type, entity_id, correlation_id,
              payload_digest_sha256, outcome, previous_block_hash, block_hash, timestamp
       FROM audit.audit_events
       ORDER BY timestamp DESC, id DESC
       LIMIT $1;`,
      [limit]
    );

    return res.rows.map((row) => ({
      id: row.id,
      actorType: row.actor_type as AuditActorType,
      actorId: row.actor_id,
      action: row.action,
      entityType: row.entity_type,
      entityId: row.entity_id,
      correlationId: row.correlation_id,
      payloadDigestSha256: row.payload_digest_sha256,
      outcome: row.outcome as AuditOutcome,
      previousBlockHash: row.previous_block_hash,
      blockHash: row.block_hash,
      timestamp: row.timestamp.toISOString()
    }));
  }

  async verifyChain(limit = 500, client?: PoolClient): Promise<{ chainValid: boolean; totalBlocks: number }> {
    const exec = this.getExecutor(client);
    const res = await exec.query(
      `SELECT id, actor_type, actor_id, action, entity_type, entity_id, correlation_id,
              payload_digest_sha256, outcome, previous_block_hash, block_hash, timestamp
       FROM audit.audit_events
       ORDER BY timestamp ASC, id ASC
       LIMIT $1;`,
      [limit]
    );

    if (res.rows.length <= 1) {
      return { chainValid: true, totalBlocks: res.rows.length };
    }

    for (let i = 1; i < res.rows.length; i++) {
      const prev = res.rows[i - 1];
      const curr = res.rows[i];

      if (curr.previous_block_hash !== prev.block_hash) {
        return { chainValid: false, totalBlocks: res.rows.length };
      }

      const recalculated = this.computeHash(
        curr.previous_block_hash,
        curr.timestamp.toISOString(),
        curr.actor_type,
        curr.actor_id,
        curr.action,
        curr.entity_type,
        curr.entity_id,
        curr.correlation_id,
        curr.payload_digest_sha256,
        curr.outcome
      );

      if (recalculated !== curr.block_hash) {
        return { chainValid: false, totalBlocks: res.rows.length };
      }
    }

    return { chainValid: true, totalBlocks: res.rows.length };
  }
}

