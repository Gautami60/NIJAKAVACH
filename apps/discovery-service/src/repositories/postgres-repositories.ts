import { Pool, PoolClient } from "pg";
import {
  DiscoveryScanRecord,
  SourceCheckRecord,
  DiscoveryScanResultRecord,
  OutboxMessage,
  IScanRepository,
  ISourceCheckRepository,
  IScanResultRepository,
  IOutboxRepository,
  IWorkerJobExecutionRepository,
  ClaimJobResult,
  WorkerExecutionStatus,
  WorkerJobExecutionRecord,
  RepositoryBundle
} from "./interfaces";
import {
  ScanStatus,
  SourceCheckStatus,
  DiscoveryMatchStatus,
  DiscoveryConfidenceLevel,
  DiscoveryReviewStatus
} from "@nijakavach/shared-types";

function getClient(pool: Pool, client?: PoolClient): Pool | PoolClient {
  return client || pool;
}

export class PostgresScanRepository implements IScanRepository {
  constructor(private pool: Pool) {}

  async create(
    scan: Omit<DiscoveryScanRecord, "initiatedAt">,
    client?: PoolClient
  ): Promise<DiscoveryScanRecord> {
    const db = getClient(this.pool, client);
    const query = `
      INSERT INTO discovery.scans (
        id, user_id, identifier_id, identifier_type, identifier_fingerprint,
        status, total_sources, completed_sources, candidates_found,
        failure_reason, cancellation_reason, correlation_id, initiated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, NOW())
      RETURNING *;
    `;
    const res = await db.query(query, [
      scan.id,
      scan.userId,
      scan.identifierId,
      scan.identifierType,
      scan.identifierFingerprint,
      scan.status,
      scan.totalSources,
      scan.completedSources,
      scan.candidatesFound,
      scan.failureReason || null,
      scan.cancellationReason || null,
      scan.correlationId || null
    ]);
    return this.mapRow(res.rows[0]);
  }

  async findById(id: string, client?: PoolClient): Promise<DiscoveryScanRecord | null> {
    const db = getClient(this.pool, client);
    const query = "SELECT * FROM discovery.scans WHERE id = $1 LIMIT 1;";
    const res = await db.query(query, [id]);
    if (!res.rows[0]) return null;
    return this.mapRow(res.rows[0]);
  }

  async findByUserId(
    userId: string,
    options?: { limit?: number; offset?: number },
    client?: PoolClient
  ): Promise<{ scans: DiscoveryScanRecord[]; total: number }> {
    const db = getClient(this.pool, client);
    const limit = options?.limit || 20;
    const offset = options?.offset || 0;

    const countRes = await db.query(
      "SELECT COUNT(*)::int as total FROM discovery.scans WHERE user_id = $1;",
      [userId]
    );
    const total = countRes.rows[0]?.total || 0;

    const query = `
      SELECT * FROM discovery.scans 
      WHERE user_id = $1 
      ORDER BY initiated_at DESC 
      LIMIT $2 OFFSET $3;
    `;
    const res = await db.query(query, [userId, limit, offset]);
    return {
      scans: res.rows.map((r) => this.mapRow(r)),
      total
    };
  }

  async updateStatus(
    id: string,
    status: ScanStatus,
    updates?: {
      failureReason?: string | null;
      cancellationReason?: string | null;
      startedAt?: string | null;
      completedAt?: string | null;
      cancelledAt?: string | null;
      candidatesFound?: number;
      completedSources?: number;
    },
    client?: PoolClient
  ): Promise<DiscoveryScanRecord | null> {
    const db = getClient(this.pool, client);
    const current = await this.findById(id, client);
    if (!current) return null;

    const startedAt = updates?.startedAt !== undefined ? updates.startedAt : current.startedAt;
    const completedAt = updates?.completedAt !== undefined ? updates.completedAt : current.completedAt;
    const cancelledAt = updates?.cancelledAt !== undefined ? updates.cancelledAt : current.cancelledAt;
    const failureReason = updates?.failureReason !== undefined ? updates.failureReason : current.failureReason;
    const cancellationReason = updates?.cancellationReason !== undefined ? updates.cancellationReason : current.cancellationReason;
    const candidatesFound = updates?.candidatesFound !== undefined ? updates.candidatesFound : current.candidatesFound;
    const completedSources = updates?.completedSources !== undefined ? updates.completedSources : current.completedSources;

    const query = `
      UPDATE discovery.scans
      SET status = $2,
          started_at = $3,
          completed_at = $4,
          cancelled_at = $5,
          failure_reason = $6,
          cancellation_reason = $7,
          candidates_found = $8,
          completed_sources = $9
      WHERE id = $1
      RETURNING *;
    `;
    const res = await db.query(query, [
      id,
      status,
      startedAt || null,
      completedAt || null,
      cancelledAt || null,
      failureReason || null,
      cancellationReason || null,
      candidatesFound,
      completedSources
    ]);
    return res.rows[0] ? this.mapRow(res.rows[0]) : null;
  }

  private mapRow(row: any): DiscoveryScanRecord {
    return {
      id: row.id,
      userId: row.user_id,
      identifierId: row.identifier_id,
      identifierType: row.identifier_type || "PHONE_NUMBER",
      identifierFingerprint: row.identifier_fingerprint,
      status: row.status as ScanStatus,
      totalSources: Number(row.total_sources || 0),
      completedSources: Number(row.completed_sources || 0),
      candidatesFound: Number(row.candidates_found || 0),
      failureReason: row.failure_reason,
      cancellationReason: row.cancellation_reason,
      correlationId: row.correlation_id,
      initiatedAt: new Date(row.initiated_at).toISOString(),
      startedAt: row.started_at ? new Date(row.started_at).toISOString() : null,
      completedAt: row.completed_at ? new Date(row.completed_at).toISOString() : null,
      cancelledAt: row.cancelled_at ? new Date(row.cancelled_at).toISOString() : null
    };
  }
}

export class PostgresSourceCheckRepository implements ISourceCheckRepository {
  constructor(private pool: Pool) {}

  async createMany(
    checks: Omit<SourceCheckRecord, "id">[],
    client?: PoolClient
  ): Promise<SourceCheckRecord[]> {
    const db = getClient(this.pool, client);
    const created: SourceCheckRecord[] = [];

    for (const c of checks) {
      const query = `
        INSERT INTO discovery.source_checks (
          scan_id, source_id, status, attempt_count, max_retries,
          failure_reason, diagnostic_metadata, started_at, completed_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
        RETURNING *;
      `;
      const res = await db.query(query, [
        c.scanId,
        c.sourceId,
        c.status,
        c.attemptCount,
        c.maxRetries,
        c.failureReason || null,
        JSON.stringify(c.diagnosticMetadata || {}),
        c.startedAt || null,
        c.completedAt || null
      ]);
      created.push(this.mapRow(res.rows[0]));
    }
    return created;
  }

  async findById(id: string, client?: PoolClient): Promise<SourceCheckRecord | null> {
    const db = getClient(this.pool, client);
    const query = "SELECT * FROM discovery.source_checks WHERE id = $1 LIMIT 1;";
    const res = await db.query(query, [id]);
    if (!res.rows[0]) return null;
    return this.mapRow(res.rows[0]);
  }

  async findByScanId(scanId: string, client?: PoolClient): Promise<SourceCheckRecord[]> {
    const db = getClient(this.pool, client);
    const query = "SELECT * FROM discovery.source_checks WHERE scan_id = $1 ORDER BY started_at ASC NULLS LAST;";
    const res = await db.query(query, [scanId]);
    return res.rows.map((r) => this.mapRow(r));
  }

  async cancelPendingForScan(scanId: string, client?: PoolClient): Promise<number> {
    const db = getClient(this.pool, client);
    const query = `
      UPDATE discovery.source_checks
      SET status = 'CANCELLED', completed_at = NOW(), failure_reason = 'Scan cancelled by user'
      WHERE scan_id = $1 AND status IN ('QUEUED', 'IN_PROGRESS')
      RETURNING id;
    `;
    const res = await db.query(query, [scanId]);
    return res.rowCount || 0;
  }

  async updateStatus(
    id: string,
    status: SourceCheckStatus,
    updates?: {
      failureReason?: string | null;
      diagnosticMetadata?: Record<string, unknown>;
      startedAt?: string | null;
      completedAt?: string | null;
      attemptCount?: number;
    },
    client?: PoolClient
  ): Promise<SourceCheckRecord | null> {
    const db = getClient(this.pool, client);
    const currentRes = await db.query("SELECT * FROM discovery.source_checks WHERE id = $1 LIMIT 1;", [id]);
    if (!currentRes.rows[0]) return null;
    const current = this.mapRow(currentRes.rows[0]);

    const failureReason = updates?.failureReason !== undefined ? updates.failureReason : current.failureReason;
    const diagnostic = updates?.diagnosticMetadata !== undefined ? updates.diagnosticMetadata : current.diagnosticMetadata;
    const startedAt = updates?.startedAt !== undefined ? updates.startedAt : current.startedAt;
    const completedAt = updates?.completedAt !== undefined ? updates.completedAt : current.completedAt;
    const attemptCount = updates?.attemptCount !== undefined ? updates.attemptCount : current.attemptCount;

    const query = `
      UPDATE discovery.source_checks
      SET status = $2,
          failure_reason = $3,
          diagnostic_metadata = $4,
          started_at = $5,
          completed_at = $6,
          attempt_count = $7
      WHERE id = $1
      RETURNING *;
    `;
    const res = await db.query(query, [
      id,
      status,
      failureReason || null,
      JSON.stringify(diagnostic),
      startedAt || null,
      completedAt || null,
      attemptCount
    ]);
    return res.rows[0] ? this.mapRow(res.rows[0]) : null;
  }

  private mapRow(row: any): SourceCheckRecord {
    return {
      id: row.id,
      scanId: row.scan_id,
      sourceId: row.source_id,
      status: row.status as SourceCheckStatus,
      attemptCount: Number(row.attempt_count || 0),
      maxRetries: Number(row.max_retries || 3),
      failureReason: row.failure_reason,
      diagnosticMetadata: typeof row.diagnostic_metadata === "object" && row.diagnostic_metadata !== null
        ? row.diagnostic_metadata
        : {},
      startedAt: row.started_at ? new Date(row.started_at).toISOString() : null,
      completedAt: row.completed_at ? new Date(row.completed_at).toISOString() : null
    };
  }
}

export class PostgresScanResultRepository implements IScanResultRepository {
  constructor(private pool: Pool) {}

  async create(
    result: Omit<DiscoveryScanResultRecord, "id" | "capturedAt" | "firstDiscoveredAt" | "lastCheckedAt">,
    client?: PoolClient
  ): Promise<DiscoveryScanResultRecord> {
    const db = getClient(this.pool, client);
    const query = `
      INSERT INTO discovery.scan_results (
        source_check_id, scan_id, source_id, identifier_fingerprint,
        match_status, confidence_level, review_status,
        evidence_s3_key, evidence_sha256, observed_url, raw_snippet,
        captured_at, first_discovered_at, last_checked_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, NOW(), NOW(), NOW())
      RETURNING *;
    `;
    const res = await db.query(query, [
      result.sourceCheckId,
      result.scanId,
      result.sourceId,
      result.identifierFingerprint,
      result.matchStatus,
      result.confidenceLevel,
      result.reviewStatus,
      result.evidenceS3Key,
      result.evidenceSha256,
      result.observedUrl,
      result.rawSnippet || null
    ]);
    return this.mapRow(res.rows[0]);
  }

  async findByScanId(scanId: string, client?: PoolClient): Promise<DiscoveryScanResultRecord[]> {
    const db = getClient(this.pool, client);
    const query = "SELECT * FROM discovery.scan_results WHERE scan_id = $1 ORDER BY captured_at DESC;";
    const res = await db.query(query, [scanId]);
    return res.rows.map((r) => this.mapRow(r));
  }

  async findById(id: string, client?: PoolClient): Promise<DiscoveryScanResultRecord | null> {
    const db = getClient(this.pool, client);
    const query = "SELECT * FROM discovery.scan_results WHERE id = $1 LIMIT 1;";
    const res = await db.query(query, [id]);
    if (!res.rows[0]) return null;
    return this.mapRow(res.rows[0]);
  }

  async findBySourceCheckId(sourceCheckId: string, client?: PoolClient): Promise<DiscoveryScanResultRecord | null> {
    const db = getClient(this.pool, client);
    const query = "SELECT * FROM discovery.scan_results WHERE source_check_id = $1 LIMIT 1;";
    const res = await db.query(query, [sourceCheckId]);
    if (!res.rows[0]) return null;
    return this.mapRow(res.rows[0]);
  }

  async findByFingerprint(fingerprint: string, client?: PoolClient): Promise<DiscoveryScanResultRecord[]> {
    const db = getClient(this.pool, client);
    const query = "SELECT * FROM discovery.scan_results WHERE identifier_fingerprint = $1 ORDER BY captured_at DESC;";
    const res = await db.query(query, [fingerprint]);
    return res.rows.map((r) => this.mapRow(r));
  }

  async updateReviewStatus(
    id: string,
    reviewStatus: DiscoveryReviewStatus,
    client?: PoolClient
  ): Promise<DiscoveryScanResultRecord | null> {
    const db = getClient(this.pool, client);
    const query = `
      UPDATE discovery.scan_results
      SET review_status = $2, last_checked_at = NOW()
      WHERE id = $1
      RETURNING *;
    `;
    const res = await db.query(query, [id, reviewStatus]);
    return res.rows[0] ? this.mapRow(res.rows[0]) : null;
  }

  private mapRow(row: any): DiscoveryScanResultRecord {
    return {
      id: row.id,
      sourceCheckId: row.source_check_id,
      scanId: row.scan_id,
      sourceId: row.source_id,
      identifierFingerprint: row.identifier_fingerprint,
      matchStatus: row.match_status as DiscoveryMatchStatus,
      confidenceLevel: row.confidence_level as DiscoveryConfidenceLevel,
      reviewStatus: row.review_status as DiscoveryReviewStatus,
      evidenceS3Key: row.evidence_s3_key,
      evidenceSha256: row.evidence_sha256,
      observedUrl: row.observed_url,
      rawSnippet: row.raw_snippet,
      firstDiscoveredAt: new Date(row.first_discovered_at).toISOString(),
      lastCheckedAt: new Date(row.last_checked_at).toISOString(),
      capturedAt: new Date(row.captured_at).toISOString()
    };
  }
}

export class PostgresOutboxRepository implements IOutboxRepository {
  constructor(private pool: Pool) {}

  async insert(message: OutboxMessage, client?: PoolClient): Promise<void> {
    const db = getClient(this.pool, client);
    const query = `
      INSERT INTO discovery.outbox_messages (
        id, aggregate_type, aggregate_id, event_type, event_version,
        payload, metadata, status, retry_count, created_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NOW());
    `;
    await db.query(query, [
      message.id,
      message.aggregateType,
      message.aggregateId,
      message.eventType,
      message.eventVersion,
      JSON.stringify(message.payload),
      JSON.stringify(message.metadata),
      message.status,
      message.retryCount
    ]);
  }

  async fetchPending(limit = 50, client?: PoolClient): Promise<OutboxMessage[]> {
    const db = getClient(this.pool, client);
    const query = `
      SELECT * FROM discovery.outbox_messages 
      WHERE status = 'PENDING' 
      ORDER BY created_at ASC 
      LIMIT $1;
    `;
    const res = await db.query(query, [limit]);
    return res.rows.map((row) => ({
      id: row.id,
      aggregateType: row.aggregate_type,
      aggregateId: row.aggregate_id,
      eventType: row.event_type,
      eventVersion: row.event_version,
      payload: row.payload,
      metadata: row.metadata,
      status: row.status,
      retryCount: row.retry_count,
      createdAt: new Date(row.created_at).toISOString(),
      dispatchedAt: row.dispatched_at ? new Date(row.dispatched_at).toISOString() : null
    }));
  }

  async claimPending(
    limit = 50,
    leaseDurationMs = 30000,
    dispatcherId = "dispatcher-default",
    client?: PoolClient
  ): Promise<OutboxMessage[]> {
    const db = getClient(this.pool, client);
    const query = `
      WITH claimed AS (
        SELECT id
        FROM discovery.outbox_messages
        WHERE (status = 'PENDING' OR (status = 'PROCESSING' AND claim_expires_at < NOW()))
          AND retry_count < 5
        ORDER BY created_at ASC
        LIMIT $1
        FOR UPDATE SKIP LOCKED
      )
      UPDATE discovery.outbox_messages o
      SET status = 'PROCESSING',
          claimed_at = NOW(),
          claimed_by = $2,
          claim_expires_at = NOW() + ($3 || ' milliseconds')::interval
      FROM claimed
      WHERE o.id = claimed.id
      RETURNING o.*;
    `;
    const res = await db.query(query, [limit, dispatcherId, leaseDurationMs]);
    return res.rows.map((row) => ({
      id: row.id,
      aggregateType: row.aggregate_type,
      aggregateId: row.aggregate_id,
      eventType: row.event_type,
      eventVersion: row.event_version,
      payload: row.payload,
      metadata: row.metadata,
      status: row.status,
      retryCount: row.retry_count,
      claimedAt: row.claimed_at ? new Date(row.claimed_at).toISOString() : null,
      claimedBy: row.claimed_by,
      claimExpiresAt: row.claim_expires_at ? new Date(row.claim_expires_at).toISOString() : null,
      lastError: row.last_error,
      createdAt: new Date(row.created_at).toISOString(),
      dispatchedAt: row.dispatched_at ? new Date(row.dispatched_at).toISOString() : null
    }));
  }

  async markDispatched(id: string, client?: PoolClient): Promise<void> {
    const db = getClient(this.pool, client);
    await db.query(
      `UPDATE discovery.outbox_messages 
       SET status = 'DISPATCHED', 
           dispatched_at = NOW(),
           claim_expires_at = NULL 
       WHERE id = $1;`,
      [id]
    );
  }

  async markFailed(id: string, reason?: string, client?: PoolClient): Promise<void> {
    const db = getClient(this.pool, client);
    await db.query(
      `UPDATE discovery.outbox_messages 
       SET status = 'FAILED', 
           last_error = $2,
           claim_expires_at = NULL,
           metadata = metadata || $3::jsonb 
       WHERE id = $1;`,
      [id, reason || "Max dispatch retries exhausted", JSON.stringify({ failureReason: reason || "Max dispatch retries exhausted", failedAt: new Date().toISOString() })]
    );
  }

  async incrementRetry(id: string, maxRetries = 3, errorMessage?: string, client?: PoolClient): Promise<void> {
    const db = getClient(this.pool, client);
    await db.query(
      `UPDATE discovery.outbox_messages 
       SET retry_count = retry_count + 1,
           last_error = COALESCE($3, last_error),
           claim_expires_at = NULL,
           status = CASE WHEN retry_count + 1 >= $2 THEN 'FAILED' ELSE 'PENDING' END
       WHERE id = $1;`,
      [id, maxRetries, errorMessage || null]
    );
  }
}

export class PostgresWorkerJobExecutionRepository implements IWorkerJobExecutionRepository {
  constructor(private pool: Pool) {}

  async claimJob(
    params: {
      jobId: string;
      sourceCheckId: string;
      scanId: string;
      workerId: string;
      attempt: number;
      leaseDurationMs?: number;
    },
    client?: PoolClient
  ): Promise<ClaimJobResult> {
    const db = getClient(this.pool, client);
    const leaseMs = params.leaseDurationMs ?? 30000;

    const existingRes = await db.query(
      `SELECT * FROM discovery.worker_job_executions WHERE job_id = $1 FOR UPDATE;`,
      [params.jobId]
    );

    if (existingRes.rows.length > 0) {
      const row = existingRes.rows[0];
      const now = Date.now();
      const leaseExpires = row.lease_expires_at ? new Date(row.lease_expires_at).getTime() : 0;

      if (row.status === "SUCCEEDED") {
        return {
          canExecute: false,
          disposition: "ALREADY_COMPLETED",
          execution: this.mapRow(row)
        };
      }

      if (row.status === "TERMINAL_FAILURE") {
        return {
          canExecute: false,
          disposition: "TERMINAL_FAILURE",
          execution: this.mapRow(row)
        };
      }

      if (row.status === "PROCESSING" && leaseExpires > now) {
        return {
          canExecute: false,
          disposition: "LOCKED_BY_ANOTHER_WORKER",
          execution: this.mapRow(row)
        };
      }

      const updateRes = await db.query(
        `UPDATE discovery.worker_job_executions
         SET status = 'PROCESSING',
             worker_id = $2,
             attempt = $3,
             lease_expires_at = NOW() + ($4 || ' milliseconds')::interval,
             updated_at = NOW()
         WHERE job_id = $1
         RETURNING *;`,
        [params.jobId, params.workerId, params.attempt, leaseMs]
      );
      return {
        canExecute: true,
        disposition: "GRANTED",
        execution: this.mapRow(updateRes.rows[0])
      };
    }

    const insertRes = await db.query(
      `INSERT INTO discovery.worker_job_executions (
         job_id, source_check_id, scan_id, worker_id, status, attempt, lease_expires_at, created_at, updated_at
       ) VALUES ($1, $2, $3, $4, 'PROCESSING', $5, NOW() + ($6 || ' milliseconds')::interval, NOW(), NOW())
       RETURNING *;`,
      [params.jobId, params.sourceCheckId, params.scanId, params.workerId, params.attempt, leaseMs]
    );

    return {
      canExecute: true,
      disposition: "GRANTED",
      execution: this.mapRow(insertRes.rows[0])
    };
  }

  async updateDisposition(
    jobId: string,
    status: WorkerExecutionStatus,
    lastError?: string,
    client?: PoolClient
  ): Promise<WorkerJobExecutionRecord | null> {
    const db = getClient(this.pool, client);
    const res = await db.query(
      `UPDATE discovery.worker_job_executions
       SET status = $2,
           last_error = COALESCE($3, last_error),
           lease_expires_at = CASE WHEN $2 IN ('SUCCEEDED', 'TERMINAL_FAILURE') THEN NULL ELSE lease_expires_at END,
           updated_at = NOW()
       WHERE job_id = $1
       RETURNING *;`,
      [jobId, status, lastError || null]
    );
    return res.rows[0] ? this.mapRow(res.rows[0]) : null;
  }

  async findByJobId(jobId: string, client?: PoolClient): Promise<WorkerJobExecutionRecord | null> {
    const db = getClient(this.pool, client);
    const res = await db.query(`SELECT * FROM discovery.worker_job_executions WHERE job_id = $1;`, [jobId]);
    return res.rows[0] ? this.mapRow(res.rows[0]) : null;
  }

  private mapRow(row: any): WorkerJobExecutionRecord {
    return {
      id: row.id,
      jobId: row.job_id,
      sourceCheckId: row.source_check_id,
      scanId: row.scan_id,
      workerId: row.worker_id,
      status: row.status as WorkerExecutionStatus,
      attempt: row.attempt,
      leaseExpiresAt: row.lease_expires_at ? new Date(row.lease_expires_at).toISOString() : null,
      lastError: row.last_error,
      createdAt: new Date(row.created_at).toISOString(),
      updatedAt: new Date(row.updated_at).toISOString()
    };
  }
}

export function createPostgresRepositories(pool: Pool): RepositoryBundle {
  return {
    scans: new PostgresScanRepository(pool),
    sourceChecks: new PostgresSourceCheckRepository(pool),
    scanResults: new PostgresScanResultRepository(pool),
    outbox: new PostgresOutboxRepository(pool),
    workerExecutions: new PostgresWorkerJobExecutionRepository(pool)
  };
}

