import { PoolClient } from "pg";
import {
  ScanStatus,
  SourceCheckStatus,
  DiscoveryMatchStatus,
  DiscoveryConfidenceLevel,
  DiscoveryReviewStatus
} from "@nijakavach/shared-types";

export interface DiscoveryScanRecord {
  id: string;
  userId: string;
  identifierId: string;
  identifierType: string;
  identifierFingerprint: string;
  status: ScanStatus;
  totalSources: number;
  completedSources: number;
  candidatesFound: number;
  failureReason?: string | null;
  cancellationReason?: string | null;
  correlationId?: string | null;
  initiatedAt: string;
  startedAt?: string | null;
  completedAt?: string | null;
  cancelledAt?: string | null;
}

export interface SourceCheckRecord {
  id: string;
  scanId: string;
  sourceId: string;
  status: SourceCheckStatus;
  attemptCount: number;
  maxRetries: number;
  failureReason?: string | null;
  diagnosticMetadata: Record<string, unknown>;
  startedAt?: string | null;
  completedAt?: string | null;
}

export interface DiscoveryScanResultRecord {
  id: string;
  sourceCheckId: string;
  scanId: string;
  sourceId: string;
  identifierFingerprint: string;
  matchStatus: DiscoveryMatchStatus;
  confidenceLevel: DiscoveryConfidenceLevel;
  reviewStatus: DiscoveryReviewStatus;
  evidenceS3Key: string;
  evidenceSha256: string;
  observedUrl: string;
  rawSnippet?: string | null;
  firstDiscoveredAt: string;
  lastCheckedAt: string;
  capturedAt: string;
}

export interface OutboxMessage {
  id: string;
  aggregateType: string;
  aggregateId: string;
  eventType: string;
  eventVersion: string;
  payload: Record<string, unknown>;
  metadata: Record<string, unknown>;
  status: "PENDING" | "PROCESSING" | "DISPATCHED" | "FAILED";
  retryCount: number;
  claimedAt?: string | null;
  claimedBy?: string | null;
  claimExpiresAt?: string | null;
  lastError?: string | null;
  createdAt: string;
  dispatchedAt?: string | null;
}

export interface IScanRepository {
  create(
    scan: Omit<DiscoveryScanRecord, "initiatedAt">,
    client?: PoolClient
  ): Promise<DiscoveryScanRecord>;
  findById(id: string, client?: PoolClient): Promise<DiscoveryScanRecord | null>;
  findByUserId(
    userId: string,
    options?: { limit?: number; offset?: number },
    client?: PoolClient
  ): Promise<{ scans: DiscoveryScanRecord[]; total: number }>;
  updateStatus(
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
  ): Promise<DiscoveryScanRecord | null>;
}

export interface ISourceCheckRepository {
  createMany(
    checks: Omit<SourceCheckRecord, "id">[],
    client?: PoolClient
  ): Promise<SourceCheckRecord[]>;
  findById(id: string, client?: PoolClient): Promise<SourceCheckRecord | null>;
  findByScanId(scanId: string, client?: PoolClient): Promise<SourceCheckRecord[]>;
  cancelPendingForScan(scanId: string, client?: PoolClient): Promise<number>;
  updateStatus(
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
  ): Promise<SourceCheckRecord | null>;
}

export interface IScanResultRepository {
  create(
    result: Omit<DiscoveryScanResultRecord, "id" | "capturedAt" | "firstDiscoveredAt" | "lastCheckedAt">,
    client?: PoolClient
  ): Promise<DiscoveryScanResultRecord>;
  findByScanId(scanId: string, client?: PoolClient): Promise<DiscoveryScanResultRecord[]>;
  findById(id: string, client?: PoolClient): Promise<DiscoveryScanResultRecord | null>;
  findBySourceCheckId(sourceCheckId: string, client?: PoolClient): Promise<DiscoveryScanResultRecord | null>;
  findByFingerprint(fingerprint: string, client?: PoolClient): Promise<DiscoveryScanResultRecord[]>;
  updateReviewStatus(
    id: string,
    reviewStatus: DiscoveryReviewStatus,
    client?: PoolClient
  ): Promise<DiscoveryScanResultRecord | null>;
}

export interface IOutboxRepository {
  insert(message: OutboxMessage, client?: PoolClient): Promise<void>;
  fetchPending(limit?: number, client?: PoolClient): Promise<OutboxMessage[]>;
  claimPending(
    limit?: number,
    leaseDurationMs?: number,
    dispatcherId?: string,
    client?: PoolClient
  ): Promise<OutboxMessage[]>;
  markDispatched(id: string, client?: PoolClient): Promise<void>;
  markFailed(id: string, reason?: string, client?: PoolClient): Promise<void>;
  incrementRetry(id: string, maxRetries: number, errorMessage?: string, client?: PoolClient): Promise<void>;
}

export type WorkerExecutionStatus =
  | "RECEIVED"
  | "PROCESSING"
  | "SUCCEEDED"
  | "RETRYABLE_FAILURE"
  | "TERMINAL_FAILURE";

export interface WorkerJobExecutionRecord {
  id: string;
  jobId: string;
  sourceCheckId: string;
  scanId: string;
  workerId: string;
  status: WorkerExecutionStatus;
  attempt: number;
  leaseExpiresAt?: string | null;
  lastError?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ClaimJobResult {
  canExecute: boolean;
  disposition: "GRANTED" | "ALREADY_COMPLETED" | "LOCKED_BY_ANOTHER_WORKER" | "TERMINAL_FAILURE";
  execution?: WorkerJobExecutionRecord;
}

export interface IWorkerJobExecutionRepository {
  claimJob(
    params: {
      jobId: string;
      sourceCheckId: string;
      scanId: string;
      workerId: string;
      attempt: number;
      leaseDurationMs?: number;
    },
    client?: PoolClient
  ): Promise<ClaimJobResult>;
  updateDisposition(
    jobId: string,
    status: WorkerExecutionStatus,
    lastError?: string,
    client?: PoolClient
  ): Promise<WorkerJobExecutionRecord | null>;
  findByJobId(jobId: string, client?: PoolClient): Promise<WorkerJobExecutionRecord | null>;
}

export interface RepositoryBundle {
  scans: IScanRepository;
  sourceChecks: ISourceCheckRepository;
  scanResults: IScanResultRepository;
  outbox: IOutboxRepository;
  workerExecutions: IWorkerJobExecutionRepository;
}

