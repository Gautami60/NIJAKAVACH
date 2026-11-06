import { ExposureLifecycleState, DiscoveryMatchStatus, DiscoveryConfidenceLevel } from "@nijakavach/shared-types";

export interface ExposureCaseRecord {
  id: string;
  userId: string;
  identifierId: string | null;
  identifierFingerprint: string;
  maskedIdentifier: string;
  sourceId: string;
  sourceName: string;
  sourceUrl: string;
  state: ExposureLifecycleState | string;
  firstDiscoveredAt: string;
  lastObservedAt: string;
  reviewReason: string | null;
  reviewedAt: string | null;
  reviewedBy: string | null;
  updatedAt: string;
}

export interface ExposureObservationRecord {
  id: string;
  caseId: string;
  scanId: string;
  sourceCheckId: string;
  sourceId: string;
  observedAt: string;
  matchStatus: DiscoveryMatchStatus | string;
  confidenceLevel: DiscoveryConfidenceLevel | string;
  evidenceReference: string | null;
  evidenceDigestSha256: string | null;
  observedUrl: string | null;
  rawSnippet: string | null;
  safeMetadata: Record<string, unknown>;
  correlationId: string;
  createdAt: string;
}

export interface EvidenceSnapshotRecord {
  id: string;
  caseId: string;
  observationId: string | null;
  s3StorageKey: string;
  contentHashSha256: string;
  mimeType: string;
  byteSize: number;
  capturedAt: string;
  accessClassification: string;
  retentionUntil: string | null;
}

export interface CaseStatusHistoryRecord {
  id: string;
  caseId: string;
  fromState: string;
  toState: string;
  reason: string | null;
  actorType: "USER" | "SYSTEM_WORKER" | "COMPLIANCE_OPERATOR";
  actorId: string;
  correlationId: string;
  transitionedAt: string;
}

export interface CreateExposureCaseParams {
  id?: string;
  userId: string;
  identifierId?: string | null;
  identifierFingerprint: string;
  maskedIdentifier: string;
  sourceId: string;
  sourceName: string;
  sourceUrl: string;
  state?: ExposureLifecycleState | string;
  firstDiscoveredAt?: string;
  lastObservedAt?: string;
}

export interface CreateExposureObservationParams {
  id?: string;
  caseId: string;
  scanId: string;
  sourceCheckId: string;
  sourceId: string;
  observedAt?: string;
  matchStatus: DiscoveryMatchStatus | string;
  confidenceLevel?: DiscoveryConfidenceLevel | string;
  evidenceReference?: string | null;
  evidenceDigestSha256?: string | null;
  observedUrl?: string | null;
  rawSnippet?: string | null;
  safeMetadata?: Record<string, unknown>;
  correlationId: string;
}

export interface CreateEvidenceSnapshotParams {
  id?: string;
  caseId: string;
  observationId?: string | null;
  s3StorageKey: string;
  contentHashSha256: string;
  mimeType?: string;
  byteSize: number;
  capturedAt?: string;
  accessClassification?: string;
  retentionUntil?: string | null;
}

export interface RecordStatusHistoryParams {
  caseId: string;
  fromState: string;
  toState: string;
  reason?: string | null;
  actorType: "USER" | "SYSTEM_WORKER" | "COMPLIANCE_OPERATOR";
  actorId: string;
  correlationId: string;
}

export interface ListCasesFilter {
  userId: string;
  status?: string;
  limit?: number;
  offset?: number;
}

export interface IExposureCaseRepository {
  findById(id: string): Promise<ExposureCaseRecord | null>;
  findByUserAndSourceFingerprint(userId: string, sourceId: string, fingerprint: string): Promise<ExposureCaseRecord | null>;
  listByUser(filter: ListCasesFilter): Promise<{ cases: ExposureCaseRecord[]; total: number }>;
  create(params: CreateExposureCaseParams): Promise<ExposureCaseRecord>;
  updateState(
    id: string,
    state: ExposureLifecycleState | string,
    reviewMeta?: { reason?: string | null; reviewedBy?: string | null; reviewedAt?: string | null }
  ): Promise<ExposureCaseRecord | null>;
  touchLastObserved(id: string, lastObservedAt?: string): Promise<void>;
}

export interface IExposureObservationRepository {
  findById(id: string): Promise<ExposureObservationRecord | null>;
  findBySourceCheckId(sourceCheckId: string): Promise<ExposureObservationRecord | null>;
  listByCaseId(caseId: string): Promise<ExposureObservationRecord[]>;
  create(params: CreateExposureObservationParams): Promise<ExposureObservationRecord>;
}

export interface IEvidenceSnapshotRepository {
  findById(id: string): Promise<EvidenceSnapshotRecord | null>;
  findByStorageKey(key: string): Promise<EvidenceSnapshotRecord | null>;
  listByCaseId(caseId: string): Promise<EvidenceSnapshotRecord[]>;
  create(params: CreateEvidenceSnapshotParams): Promise<EvidenceSnapshotRecord>;
}

export interface ICaseStatusHistoryRepository {
  listByCaseId(caseId: string): Promise<CaseStatusHistoryRecord[]>;
  record(params: RecordStatusHistoryParams): Promise<CaseStatusHistoryRecord>;
}

export interface CaseRepositoryBundle {
  cases: IExposureCaseRepository;
  observations: IExposureObservationRepository;
  evidence: IEvidenceSnapshotRepository;
  history: ICaseStatusHistoryRepository;
  withTransaction?<T>(fn: (bundle: CaseRepositoryBundle) => Promise<T>): Promise<T>;
}

