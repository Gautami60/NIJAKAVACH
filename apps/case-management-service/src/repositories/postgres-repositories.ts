import { Pool, PoolClient } from "pg";
import { ExposureLifecycleState } from "@nijakavach/shared-types";
import {
  ExposureCaseRecord,
  ExposureObservationRecord,
  EvidenceSnapshotRecord,
  CaseStatusHistoryRecord,
  CreateExposureCaseParams,
  CreateExposureObservationParams,
  CreateEvidenceSnapshotParams,
  RecordStatusHistoryParams,
  ListCasesFilter,
  IExposureCaseRepository,
  IExposureObservationRepository,
  IEvidenceSnapshotRepository,
  ICaseStatusHistoryRepository,
  CaseRepositoryBundle
} from "./interfaces";

export class PostgresExposureCaseRepository implements IExposureCaseRepository {
  constructor(private readonly client: Pool | PoolClient) {}

  async findById(id: string): Promise<ExposureCaseRecord | null> {
    const res = await this.client.query(
      `SELECT id, user_id, identifier_id, identifier_fingerprint, masked_identifier,
              source_id, source_name, source_url, state, first_discovered_at,
              last_observed_at, review_reason, reviewed_at, reviewed_by, updated_at
       FROM cases.exposure_cases
       WHERE id = $1`,
      [id]
    );
    return res.rows[0] ? this.mapRow(res.rows[0]) : null;
  }

  async findByUserAndSourceFingerprint(
    userId: string,
    sourceId: string,
    fingerprint: string
  ): Promise<ExposureCaseRecord | null> {
    const res = await this.client.query(
      `SELECT id, user_id, identifier_id, identifier_fingerprint, masked_identifier,
              source_id, source_name, source_url, state, first_discovered_at,
              last_observed_at, review_reason, reviewed_at, reviewed_by, updated_at
       FROM cases.exposure_cases
       WHERE user_id = $1 AND source_id = $2 AND identifier_fingerprint = $3`,
      [userId, sourceId, fingerprint]
    );
    return res.rows[0] ? this.mapRow(res.rows[0]) : null;
  }

  async listByUser(filter: ListCasesFilter): Promise<{ cases: ExposureCaseRecord[]; total: number }> {
    const conditions: string[] = ["user_id = $1"];
    const params: any[] = [filter.userId];
    let paramIndex = 2;

    if (filter.status) {
      conditions.push(`state = $${paramIndex}`);
      params.push(filter.status);
      paramIndex++;
    }

    const whereClause = conditions.join(" AND ");

    const countRes = await this.client.query(
      `SELECT COUNT(*)::int AS total FROM cases.exposure_cases WHERE ${whereClause}`,
      params
    );
    const total = countRes.rows[0]?.total || 0;

    const limit = filter.limit || 20;
    const offset = filter.offset || 0;

    params.push(limit, offset);
    const query = `
      SELECT id, user_id, identifier_id, identifier_fingerprint, masked_identifier,
             source_id, source_name, source_url, state, first_discovered_at,
             last_observed_at, review_reason, reviewed_at, reviewed_by, updated_at
      FROM cases.exposure_cases
      WHERE ${whereClause}
      ORDER BY last_observed_at DESC
      LIMIT $${paramIndex} OFFSET $${paramIndex + 1}
    `;

    const res = await this.client.query(query, params);
    return {
      cases: res.rows.map((r) => this.mapRow(r)),
      total
    };
  }

  async create(params: CreateExposureCaseParams): Promise<ExposureCaseRecord> {
    const res = await this.client.query(
      `INSERT INTO cases.exposure_cases (
         id, user_id, identifier_id, identifier_fingerprint, masked_identifier,
         source_id, source_name, source_url, state, first_discovered_at,
         last_observed_at, updated_at
       ) VALUES (
         COALESCE($1, gen_random_uuid()), $2, $3, $4, $5,
         $6, $7, $8, COALESCE($9, 'NEEDS_REVIEW'), COALESCE($10, NOW()),
         COALESCE($11, NOW()), NOW()
       )
       RETURNING *`,
      [
        params.id || null,
        params.userId,
        params.identifierId || null,
        params.identifierFingerprint,
        params.maskedIdentifier,
        params.sourceId,
        params.sourceName,
        params.sourceUrl,
        params.state || ExposureLifecycleState.NEEDS_REVIEW,
        params.firstDiscoveredAt || null,
        params.lastObservedAt || null
      ]
    );
    return this.mapRow(res.rows[0]);
  }

  async updateState(
    id: string,
    state: ExposureLifecycleState | string,
    reviewMeta?: { reason?: string | null; reviewedBy?: string | null; reviewedAt?: string | null }
  ): Promise<ExposureCaseRecord | null> {
    const res = await this.client.query(
      `UPDATE cases.exposure_cases
       SET state = $2,
           review_reason = COALESCE($3, review_reason),
           reviewed_by = COALESCE($4, reviewed_by),
           reviewed_at = COALESCE($5, reviewed_at),
           updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [
        id,
        state,
        reviewMeta?.reason ?? null,
        reviewMeta?.reviewedBy ?? null,
        reviewMeta?.reviewedAt ?? (reviewMeta?.reviewedBy ? new Date().toISOString() : null)
      ]
    );
    return res.rows[0] ? this.mapRow(res.rows[0]) : null;
  }

  async touchLastObserved(id: string, lastObservedAt?: string): Promise<void> {
    await this.client.query(
      `UPDATE cases.exposure_cases
       SET last_observed_at = COALESCE($2, NOW()),
           updated_at = NOW()
       WHERE id = $1`,
      [id, lastObservedAt || null]
    );
  }

  private mapRow(row: any): ExposureCaseRecord {
    return {
      id: row.id,
      userId: row.user_id,
      identifierId: row.identifier_id,
      identifierFingerprint: row.identifier_fingerprint,
      maskedIdentifier: row.masked_identifier,
      sourceId: row.source_id,
      sourceName: row.source_name,
      sourceUrl: row.source_url,
      state: row.state,
      firstDiscoveredAt: row.first_discovered_at ? new Date(row.first_discovered_at).toISOString() : "",
      lastObservedAt: row.last_observed_at ? new Date(row.last_observed_at).toISOString() : "",
      reviewReason: row.review_reason,
      reviewedAt: row.reviewed_at ? new Date(row.reviewed_at).toISOString() : null,
      reviewedBy: row.reviewed_by,
      updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : ""
    };
  }
}

export class PostgresExposureObservationRepository implements IExposureObservationRepository {
  constructor(private readonly client: Pool | PoolClient) {}

  async findById(id: string): Promise<ExposureObservationRecord | null> {
    const res = await this.client.query(
      `SELECT id, case_id, scan_id, source_check_id, source_id, observed_at,
              match_status, confidence_level, evidence_reference, evidence_digest_sha256,
              observed_url, raw_snippet, safe_metadata, correlation_id, created_at
       FROM cases.exposure_observations
       WHERE id = $1`,
      [id]
    );
    return res.rows[0] ? this.mapRow(res.rows[0]) : null;
  }

  async findBySourceCheckId(sourceCheckId: string): Promise<ExposureObservationRecord | null> {
    const res = await this.client.query(
      `SELECT id, case_id, scan_id, source_check_id, source_id, observed_at,
              match_status, confidence_level, evidence_reference, evidence_digest_sha256,
              observed_url, raw_snippet, safe_metadata, correlation_id, created_at
       FROM cases.exposure_observations
       WHERE source_check_id = $1`,
      [sourceCheckId]
    );
    return res.rows[0] ? this.mapRow(res.rows[0]) : null;
  }

  async listByCaseId(caseId: string): Promise<ExposureObservationRecord[]> {
    const res = await this.client.query(
      `SELECT id, case_id, scan_id, source_check_id, source_id, observed_at,
              match_status, confidence_level, evidence_reference, evidence_digest_sha256,
              observed_url, raw_snippet, safe_metadata, correlation_id, created_at
       FROM cases.exposure_observations
       WHERE case_id = $1
       ORDER BY observed_at DESC`,
      [caseId]
    );
    return res.rows.map((r) => this.mapRow(r));
  }

  async create(params: CreateExposureObservationParams): Promise<ExposureObservationRecord> {
    const res = await this.client.query(
      `INSERT INTO cases.exposure_observations (
         id, case_id, scan_id, source_check_id, source_id, observed_at,
         match_status, confidence_level, evidence_reference, evidence_digest_sha256,
         observed_url, raw_snippet, safe_metadata, correlation_id, created_at
       ) VALUES (
         COALESCE($1, gen_random_uuid()), $2, $3, $4, $5, COALESCE($6, NOW()),
         $7, COALESCE($8, 'EXACT'), $9, $10,
         $11, $12, COALESCE($13, '{}'::jsonb), $14, NOW()
       )
       RETURNING *`,
      [
        params.id || null,
        params.caseId,
        params.scanId,
        params.sourceCheckId,
        params.sourceId,
        params.observedAt || null,
        params.matchStatus,
        params.confidenceLevel || "EXACT",
        params.evidenceReference || null,
        params.evidenceDigestSha256 || null,
        params.observedUrl || null,
        params.rawSnippet || null,
        JSON.stringify(params.safeMetadata || {}),
        params.correlationId
      ]
    );
    return this.mapRow(res.rows[0]);
  }

  private mapRow(row: any): ExposureObservationRecord {
    return {
      id: row.id,
      caseId: row.case_id,
      scanId: row.scan_id,
      sourceCheckId: row.source_check_id,
      sourceId: row.source_id,
      observedAt: row.observed_at ? new Date(row.observed_at).toISOString() : "",
      matchStatus: row.match_status,
      confidenceLevel: row.confidence_level,
      evidenceReference: row.evidence_reference,
      evidenceDigestSha256: row.evidence_digest_sha256,
      observedUrl: row.observed_url,
      rawSnippet: row.raw_snippet,
      safeMetadata: typeof row.safe_metadata === "string" ? JSON.parse(row.safe_metadata) : row.safe_metadata || {},
      correlationId: row.correlation_id,
      createdAt: row.created_at ? new Date(row.created_at).toISOString() : ""
    };
  }
}

export class PostgresEvidenceSnapshotRepository implements IEvidenceSnapshotRepository {
  constructor(private readonly client: Pool | PoolClient) {}

  async findById(id: string): Promise<EvidenceSnapshotRecord | null> {
    const res = await this.client.query(
      `SELECT id, case_id, observation_id, s3_storage_key, content_hash_sha256,
              mime_type, byte_size, captured_at, access_classification, retention_until
       FROM cases.evidence_snapshots
       WHERE id = $1`,
      [id]
    );
    return res.rows[0] ? this.mapRow(res.rows[0]) : null;
  }

  async findByStorageKey(key: string): Promise<EvidenceSnapshotRecord | null> {
    const res = await this.client.query(
      `SELECT id, case_id, observation_id, s3_storage_key, content_hash_sha256,
              mime_type, byte_size, captured_at, access_classification, retention_until
       FROM cases.evidence_snapshots
       WHERE s3_storage_key = $1`,
      [key]
    );
    return res.rows[0] ? this.mapRow(res.rows[0]) : null;
  }

  async listByCaseId(caseId: string): Promise<EvidenceSnapshotRecord[]> {
    const res = await this.client.query(
      `SELECT id, case_id, observation_id, s3_storage_key, content_hash_sha256,
              mime_type, byte_size, captured_at, access_classification, retention_until
       FROM cases.evidence_snapshots
       WHERE case_id = $1
       ORDER BY captured_at DESC`,
      [caseId]
    );
    return res.rows.map((r) => this.mapRow(r));
  }

  async create(params: CreateEvidenceSnapshotParams): Promise<EvidenceSnapshotRecord> {
    const res = await this.client.query(
      `INSERT INTO cases.evidence_snapshots (
         id, case_id, observation_id, s3_storage_key, content_hash_sha256,
         mime_type, byte_size, captured_at, access_classification, retention_until
       ) VALUES (
         COALESCE($1, gen_random_uuid()), $2, $3, $4, $5,
         COALESCE($6, 'application/json'), $7, COALESCE($8, NOW()),
         COALESCE($9, 'CONFIDENTIAL_PII'), $10
       )
       RETURNING *`,
      [
        params.id || null,
        params.caseId,
        params.observationId || null,
        params.s3StorageKey,
        params.contentHashSha256,
        params.mimeType || "application/json",
        params.byteSize,
        params.capturedAt || null,
        params.accessClassification || "CONFIDENTIAL_PII",
        params.retentionUntil || null
      ]
    );
    return this.mapRow(res.rows[0]);
  }

  private mapRow(row: any): EvidenceSnapshotRecord {
    return {
      id: row.id,
      caseId: row.case_id,
      observationId: row.observation_id,
      s3StorageKey: row.s3_storage_key,
      contentHashSha256: row.content_hash_sha256,
      mimeType: row.mime_type,
      byteSize: row.byte_size,
      capturedAt: row.captured_at ? new Date(row.captured_at).toISOString() : "",
      accessClassification: row.access_classification,
      retentionUntil: row.retention_until ? new Date(row.retention_until).toISOString() : null
    };
  }
}

export class PostgresCaseStatusHistoryRepository implements ICaseStatusHistoryRepository {
  constructor(private readonly client: Pool | PoolClient) {}

  async listByCaseId(caseId: string): Promise<CaseStatusHistoryRecord[]> {
    const res = await this.client.query(
      `SELECT id, case_id, from_state, to_state, reason, actor_type,
              actor_id, correlation_id, transitioned_at
       FROM cases.case_status_history
       WHERE case_id = $1
       ORDER BY transitioned_at DESC`,
      [caseId]
    );
    return res.rows.map((r) => this.mapRow(r));
  }

  async record(params: RecordStatusHistoryParams): Promise<CaseStatusHistoryRecord> {
    const res = await this.client.query(
      `INSERT INTO cases.case_status_history (
         id, case_id, from_state, to_state, reason,
         actor_type, actor_id, correlation_id, transitioned_at
       ) VALUES (
         gen_random_uuid(), $1, $2, $3, $4,
         $5, $6, $7, NOW()
       )
       RETURNING *`,
      [
        params.caseId,
        params.fromState,
        params.toState,
        params.reason || null,
        params.actorType,
        params.actorId,
        params.correlationId
      ]
    );
    return this.mapRow(res.rows[0]);
  }

  private mapRow(row: any): CaseStatusHistoryRecord {
    return {
      id: row.id,
      caseId: row.case_id,
      fromState: row.from_state,
      toState: row.to_state,
      reason: row.reason,
      actorType: row.actor_type,
      actorId: row.actor_id,
      correlationId: row.correlation_id,
      transitionedAt: row.transitioned_at ? new Date(row.transitioned_at).toISOString() : ""
    };
  }
}

export function createPostgresRepositoryBundle(pool: Pool): CaseRepositoryBundle {
  const cases = new PostgresExposureCaseRepository(pool);
  const observations = new PostgresExposureObservationRepository(pool);
  const evidence = new PostgresEvidenceSnapshotRepository(pool);
  const history = new PostgresCaseStatusHistoryRepository(pool);

  return {
    cases,
    observations,
    evidence,
    history,
    async withTransaction<T>(fn: (bundle: CaseRepositoryBundle) => Promise<T>): Promise<T> {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const txBundle: CaseRepositoryBundle = {
          cases: new PostgresExposureCaseRepository(client),
          observations: new PostgresExposureObservationRepository(client),
          evidence: new PostgresEvidenceSnapshotRepository(client),
          history: new PostgresCaseStatusHistoryRepository(client)
        };
        const result = await fn(txBundle);
        await client.query("COMMIT");
        return result;
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      } finally {
        client.release();
      }
    }
  };
}

