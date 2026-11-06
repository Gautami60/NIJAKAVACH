import * as crypto from "node:crypto";
import { PoolClient } from "pg";
import { AuditEventRecord, IAuditEventRepository } from "./interfaces";

const GENESIS_HASH = "0000000000000000000000000000000000000000000000000000000000000000";

export class MemoryAuditEventRepository implements IAuditEventRepository {
  public ledger: AuditEventRecord[] = [];

  constructor() {
    // Add Genesis block
    const now = new Date().toISOString();
    const genesisHash = crypto
      .createHash("sha256")
      .update(`${GENESIS_HASH}:${now}:SYSTEM_DAEMON:system:NIJAKAVACH_AUDIT_LEDGER_INITIALIZED:system:genesis:genesis:genesis:SUCCESS`)
      .digest("hex");

    this.ledger.push({
      id: crypto.randomUUID(),
      actorType: "SYSTEM_DAEMON",
      actorId: "system",
      action: "NIJAKAVACH_AUDIT_LEDGER_INITIALIZED",
      entityType: "system",
      entityId: "genesis",
      correlationId: "genesis",
      payloadDigestSha256: "genesis",
      outcome: "SUCCESS",
      previousBlockHash: GENESIS_HASH,
      blockHash: genesisHash,
      timestamp: now
    });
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

  async getLatest(_client?: PoolClient): Promise<AuditEventRecord | null> {
    if (this.ledger.length === 0) return null;
    return this.ledger[this.ledger.length - 1] || null;
  }

  async append(
    entry: Omit<AuditEventRecord, "id" | "timestamp" | "blockHash" | "previousBlockHash">,
    _client?: PoolClient
  ): Promise<AuditEventRecord> {
    const latest = await this.getLatest();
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

    const record: AuditEventRecord = {
      id,
      ...entry,
      previousBlockHash,
      blockHash,
      timestamp
    };

    this.ledger.push(record);
    return record;
  }

  async list(limit = 100, _client?: PoolClient): Promise<AuditEventRecord[]> {
    return this.ledger.slice(-limit).reverse();
  }

  async verifyChain(_limit = 500, _client?: PoolClient): Promise<{ chainValid: boolean; totalBlocks: number }> {
    if (this.ledger.length <= 1) {
      return { chainValid: true, totalBlocks: this.ledger.length };
    }

    for (let i = 1; i < this.ledger.length; i++) {
      const prev = this.ledger[i - 1];
      const curr = this.ledger[i];

      if (!prev || !curr || curr.previousBlockHash !== prev.blockHash) {
        return { chainValid: false, totalBlocks: this.ledger.length };
      }

      const recalculated = this.computeHash(
        curr.previousBlockHash,
        curr.timestamp,
        curr.actorType,
        curr.actorId,
        curr.action,
        curr.entityType,
        curr.entityId,
        curr.correlationId,
        curr.payloadDigestSha256,
        curr.outcome
      );

      if (recalculated !== curr.blockHash) {
        return { chainValid: false, totalBlocks: this.ledger.length };
      }
    }

    return { chainValid: true, totalBlocks: this.ledger.length };
  }
}

