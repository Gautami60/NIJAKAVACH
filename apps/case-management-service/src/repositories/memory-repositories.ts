import * as crypto from "node:crypto";
import { ExposureLifecycleState, DiscoveryConfidenceLevel } from "@nijakavach/shared-types";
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
import { normalizeCaseState } from "../services/case-state-machine";

export class MemoryExposureCaseRepository implements IExposureCaseRepository {
  private readonly store = new Map<string, ExposureCaseRecord>();

  async findById(id: string): Promise<ExposureCaseRecord | null> {
    return this.store.get(id) || null;
  }

  async findByUserAndSourceFingerprint(
    userId: string,
    sourceId: string,
    fingerprint: string
  ): Promise<ExposureCaseRecord | null> {
    for (const item of this.store.values()) {
      if (
        item.userId === userId &&
        item.sourceId === sourceId &&
        item.identifierFingerprint === fingerprint
      ) {
        return item;
      }
    }
    return null;
  }

  async listByUser(filter: ListCasesFilter): Promise<{ cases: ExposureCaseRecord[]; total: number }> {
    let items = Array.from(this.store.values()).filter((c) => c.userId === filter.userId);

    if (filter.status) {
      const normFilter = normalizeCaseState(filter.status);
      items = items.filter((c) => normalizeCaseState(c.state) === normFilter);
    }

    // Sort by lastObservedAt DESC
    items.sort((a, b) => new Date(b.lastObservedAt).getTime() - new Date(a.lastObservedAt).getTime());

    const total = items.length;
    const offset = filter.offset || 0;
    const limit = filter.limit || 20;
    const paginated = items.slice(offset, offset + limit);

    return { cases: paginated, total };
  }

  async create(params: CreateExposureCaseParams): Promise<ExposureCaseRecord> {
    const id = params.id || crypto.randomUUID();
    const now = new Date().toISOString();
    const record: ExposureCaseRecord = {
      id,
      userId: params.userId,
      identifierId: params.identifierId || null,
      identifierFingerprint: params.identifierFingerprint,
      maskedIdentifier: params.maskedIdentifier,
      sourceId: params.sourceId,
      sourceName: params.sourceName,
      sourceUrl: params.sourceUrl,
      state: params.state || ExposureLifecycleState.NEEDS_REVIEW,
      firstDiscoveredAt: params.firstDiscoveredAt || now,
      lastObservedAt: params.lastObservedAt || now,
      reviewReason: null,
      reviewedAt: null,
      reviewedBy: null,
      updatedAt: now
    };

    this.store.set(id, record);
    return record;
  }

  async updateState(
    id: string,
    state: ExposureLifecycleState | string,
    reviewMeta?: { reason?: string | null; reviewedBy?: string | null; reviewedAt?: string | null }
  ): Promise<ExposureCaseRecord | null> {
    const record = this.store.get(id);
    if (!record) return null;

    record.state = state;
    record.updatedAt = new Date().toISOString();
    if (reviewMeta) {
      if (reviewMeta.reason !== undefined) record.reviewReason = reviewMeta.reason;
      if (reviewMeta.reviewedBy !== undefined) record.reviewedBy = reviewMeta.reviewedBy;
      if (reviewMeta.reviewedAt !== undefined) record.reviewedAt = reviewMeta.reviewedAt;
    }

    this.store.set(id, record);
    return record;
  }

  async touchLastObserved(id: string, lastObservedAt?: string): Promise<void> {
    const record = this.store.get(id);
    if (record) {
      record.lastObservedAt = lastObservedAt || new Date().toISOString();
      record.updatedAt = new Date().toISOString();
      this.store.set(id, record);
    }
  }

  public clear(): void {
    this.store.clear();
  }
}

export class MemoryExposureObservationRepository implements IExposureObservationRepository {
  private readonly store = new Map<string, ExposureObservationRecord>();

  async findById(id: string): Promise<ExposureObservationRecord | null> {
    return this.store.get(id) || null;
  }

  async findBySourceCheckId(sourceCheckId: string): Promise<ExposureObservationRecord | null> {
    for (const obs of this.store.values()) {
      if (obs.sourceCheckId === sourceCheckId) {
        return obs;
      }
    }
    return null;
  }

  async listByCaseId(caseId: string): Promise<ExposureObservationRecord[]> {
    const items = Array.from(this.store.values()).filter((o) => o.caseId === caseId);
    items.sort((a, b) => new Date(b.observedAt).getTime() - new Date(a.observedAt).getTime());
    return items;
  }

  async create(params: CreateExposureObservationParams): Promise<ExposureObservationRecord> {
    const id = params.id || crypto.randomUUID();
    const now = new Date().toISOString();
    const record: ExposureObservationRecord = {
      id,
      caseId: params.caseId,
      scanId: params.scanId,
      sourceCheckId: params.sourceCheckId,
      sourceId: params.sourceId,
      observedAt: params.observedAt || now,
      matchStatus: params.matchStatus,
      confidenceLevel: params.confidenceLevel || DiscoveryConfidenceLevel.EXACT,
      evidenceReference: params.evidenceReference || null,
      evidenceDigestSha256: params.evidenceDigestSha256 || null,
      observedUrl: params.observedUrl || null,
      rawSnippet: params.rawSnippet || null,
      safeMetadata: params.safeMetadata || {},
      correlationId: params.correlationId,
      createdAt: now
    };

    this.store.set(id, record);
    return record;
  }

  public clear(): void {
    this.store.clear();
  }
}

export class MemoryEvidenceSnapshotRepository implements IEvidenceSnapshotRepository {
  private readonly store = new Map<string, EvidenceSnapshotRecord>();

  async findById(id: string): Promise<EvidenceSnapshotRecord | null> {
    return this.store.get(id) || null;
  }

  async findByStorageKey(key: string): Promise<EvidenceSnapshotRecord | null> {
    for (const snap of this.store.values()) {
      if (snap.s3StorageKey === key) {
        return snap;
      }
    }
    return null;
  }

  async listByCaseId(caseId: string): Promise<EvidenceSnapshotRecord[]> {
    return Array.from(this.store.values()).filter((s) => s.caseId === caseId);
  }

  async create(params: CreateEvidenceSnapshotParams): Promise<EvidenceSnapshotRecord> {
    const id = params.id || crypto.randomUUID();
    const now = new Date().toISOString();
    const record: EvidenceSnapshotRecord = {
      id,
      caseId: params.caseId,
      observationId: params.observationId || null,
      s3StorageKey: params.s3StorageKey,
      contentHashSha256: params.contentHashSha256,
      mimeType: params.mimeType || "application/json",
      byteSize: params.byteSize,
      capturedAt: params.capturedAt || now,
      accessClassification: params.accessClassification || "CONFIDENTIAL_PII",
      retentionUntil: params.retentionUntil || null
    };

    this.store.set(id, record);
    return record;
  }

  public clear(): void {
    this.store.clear();
  }
}

export class MemoryCaseStatusHistoryRepository implements ICaseStatusHistoryRepository {
  private readonly store: CaseStatusHistoryRecord[] = [];

  async listByCaseId(caseId: string): Promise<CaseStatusHistoryRecord[]> {
    return this.store
      .filter((h) => h.caseId === caseId)
      .sort((a, b) => new Date(b.transitionedAt).getTime() - new Date(a.transitionedAt).getTime());
  }

  async record(params: RecordStatusHistoryParams): Promise<CaseStatusHistoryRecord> {
    const record: CaseStatusHistoryRecord = {
      id: crypto.randomUUID(),
      caseId: params.caseId,
      fromState: params.fromState,
      toState: params.toState,
      reason: params.reason || null,
      actorType: params.actorType,
      actorId: params.actorId,
      correlationId: params.correlationId,
      transitionedAt: new Date().toISOString()
    };

    this.store.push(record);
    return record;
  }

  public clear(): void {
    this.store.length = 0;
  }
}

export function createMemoryRepositoryBundle(): CaseRepositoryBundle {
  const cases = new MemoryExposureCaseRepository();
  const observations = new MemoryExposureObservationRepository();
  const evidence = new MemoryEvidenceSnapshotRepository();
  const history = new MemoryCaseStatusHistoryRepository();

  return {
    cases,
    observations,
    evidence,
    history,
    async withTransaction<T>(fn: (bundle: CaseRepositoryBundle) => Promise<T>): Promise<T> {
      return fn({ cases, observations, evidence, history });
    }
  };
}

