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
  WorkerJobExecutionRecord,
  ClaimJobResult,
  WorkerExecutionStatus,
  RepositoryBundle
} from "./interfaces";
import * as crypto from "node:crypto";
import {
  ScanStatus,
  SourceCheckStatus,
  DiscoveryReviewStatus
} from "@nijakavach/shared-types";

export class MemoryScanRepository implements IScanRepository {
  public scans = new Map<string, DiscoveryScanRecord>();

  async create(scan: Omit<DiscoveryScanRecord, "initiatedAt">): Promise<DiscoveryScanRecord> {
    const record: DiscoveryScanRecord = {
      ...scan,
      initiatedAt: new Date().toISOString()
    };
    this.scans.set(record.id, record);
    return record;
  }

  async findById(id: string): Promise<DiscoveryScanRecord | null> {
    return this.scans.get(id) || null;
  }

  async findByUserId(
    userId: string,
    options?: { limit?: number; offset?: number }
  ): Promise<{ scans: DiscoveryScanRecord[]; total: number }> {
    const limit = options?.limit || 20;
    const offset = options?.offset || 0;
    const userScans = Array.from(this.scans.values())
      .filter((s) => s.userId === userId)
      .sort((a, b) => new Date(b.initiatedAt).getTime() - new Date(a.initiatedAt).getTime());

    return {
      scans: userScans.slice(offset, offset + limit),
      total: userScans.length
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
    }
  ): Promise<DiscoveryScanRecord | null> {
    const scan = this.scans.get(id);
    if (!scan) return null;

    const updated: DiscoveryScanRecord = {
      ...scan,
      status,
      startedAt: updates?.startedAt !== undefined ? updates.startedAt : scan.startedAt,
      completedAt: updates?.completedAt !== undefined ? updates.completedAt : scan.completedAt,
      cancelledAt: updates?.cancelledAt !== undefined ? updates.cancelledAt : scan.cancelledAt,
      failureReason: updates?.failureReason !== undefined ? updates.failureReason : scan.failureReason,
      cancellationReason: updates?.cancellationReason !== undefined ? updates.cancellationReason : scan.cancellationReason,
      candidatesFound: updates?.candidatesFound !== undefined ? updates.candidatesFound : scan.candidatesFound,
      completedSources: updates?.completedSources !== undefined ? updates.completedSources : scan.completedSources
    };
    this.scans.set(id, updated);
    return updated;
  }
}

export class MemorySourceCheckRepository implements ISourceCheckRepository {
  public checks = new Map<string, SourceCheckRecord>();

  async createMany(checks: Omit<SourceCheckRecord, "id">[]): Promise<SourceCheckRecord[]> {
    const created: SourceCheckRecord[] = [];
    for (const c of checks) {
      const id = crypto.randomUUID();
      const record: SourceCheckRecord = {
        ...c,
        id,
        attemptCount: c.attemptCount || 0,
        maxRetries: c.maxRetries || 3,
        diagnosticMetadata: c.diagnosticMetadata || {},
        startedAt: c.startedAt || null,
        completedAt: c.completedAt || null
      };
      this.checks.set(id, record);
      created.push(record);
    }
    return created;
  }

  async findById(id: string): Promise<SourceCheckRecord | null> {
    return this.checks.get(id) || null;
  }

  async findByScanId(scanId: string): Promise<SourceCheckRecord[]> {
    return Array.from(this.checks.values()).filter((c) => c.scanId === scanId);
  }

  async cancelPendingForScan(scanId: string): Promise<number> {
    let count = 0;
    const now = new Date().toISOString();
    for (const check of this.checks.values()) {
      if (check.scanId === scanId && (check.status === SourceCheckStatus.QUEUED || check.status === SourceCheckStatus.IN_PROGRESS)) {
        check.status = SourceCheckStatus.CANCELLED;
        check.completedAt = now;
        check.failureReason = "Scan cancelled by user";
        count++;
      }
    }
    return count;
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
    }
  ): Promise<SourceCheckRecord | null> {
    const current = this.checks.get(id);
    if (!current) return null;

    const updated: SourceCheckRecord = {
      ...current,
      status,
      failureReason: updates?.failureReason !== undefined ? updates.failureReason : current.failureReason,
      diagnosticMetadata: updates?.diagnosticMetadata !== undefined ? updates.diagnosticMetadata : current.diagnosticMetadata,
      startedAt: updates?.startedAt !== undefined ? updates.startedAt : current.startedAt,
      completedAt: updates?.completedAt !== undefined ? updates.completedAt : current.completedAt,
      attemptCount: updates?.attemptCount !== undefined ? updates.attemptCount : current.attemptCount
    };
    this.checks.set(id, updated);
    return updated;
  }
}

export class MemoryScanResultRepository implements IScanResultRepository {
  public results = new Map<string, DiscoveryScanResultRecord>();

  async create(
    result: Omit<DiscoveryScanResultRecord, "id" | "capturedAt" | "firstDiscoveredAt" | "lastCheckedAt">
  ): Promise<DiscoveryScanResultRecord> {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const record: DiscoveryScanResultRecord = {
      ...result,
      id,
      capturedAt: now,
      firstDiscoveredAt: now,
      lastCheckedAt: now
    };
    this.results.set(id, record);
    return record;
  }

  async findByScanId(scanId: string): Promise<DiscoveryScanResultRecord[]> {
    return Array.from(this.results.values()).filter((r) => r.scanId === scanId);
  }

  async findById(id: string): Promise<DiscoveryScanResultRecord | null> {
    return this.results.get(id) || null;
  }

  async findBySourceCheckId(sourceCheckId: string): Promise<DiscoveryScanResultRecord | null> {
    return Array.from(this.results.values()).find((r) => r.sourceCheckId === sourceCheckId) || null;
  }

  async findByFingerprint(fingerprint: string): Promise<DiscoveryScanResultRecord[]> {
    return Array.from(this.results.values()).filter((r) => r.identifierFingerprint === fingerprint);
  }

  async updateReviewStatus(
    id: string,
    reviewStatus: DiscoveryReviewStatus
  ): Promise<DiscoveryScanResultRecord | null> {
    const current = this.results.get(id);
    if (!current) return null;

    const updated: DiscoveryScanResultRecord = {
      ...current,
      reviewStatus,
      lastCheckedAt: new Date().toISOString()
    };
    this.results.set(id, updated);
    return updated;
  }
}

export class MemoryOutboxRepository implements IOutboxRepository {
  public messages = new Map<string, OutboxMessage>();

  async insert(message: OutboxMessage): Promise<void> {
    this.messages.set(message.id, message);
  }

  async fetchPending(limit = 50): Promise<OutboxMessage[]> {
    return Array.from(this.messages.values())
      .filter((m) => m.status === "PENDING")
      .slice(0, limit);
  }

  async claimPending(
    limit = 50,
    leaseDurationMs = 30000,
    dispatcherId = "dispatcher-default"
  ): Promise<OutboxMessage[]> {
    const now = Date.now();
    const claimed: OutboxMessage[] = [];
    for (const m of this.messages.values()) {
      const isExpired = m.status === "PROCESSING" && m.claimExpiresAt && new Date(m.claimExpiresAt).getTime() < now;
      if ((m.status === "PENDING" || isExpired) && m.retryCount < 5) {
        m.status = "PROCESSING";
        m.claimedAt = new Date().toISOString();
        m.claimedBy = dispatcherId;
        m.claimExpiresAt = new Date(now + leaseDurationMs).toISOString();
        claimed.push({ ...m });
        if (claimed.length >= limit) break;
      }
    }
    return claimed;
  }

  async markDispatched(id: string): Promise<void> {
    const m = this.messages.get(id);
    if (m) {
      m.status = "DISPATCHED";
      m.dispatchedAt = new Date().toISOString();
      m.claimExpiresAt = null;
    }
  }

  async markFailed(id: string, reason?: string): Promise<void> {
    const m = this.messages.get(id);
    if (m) {
      m.status = "FAILED";
      m.lastError = reason || "Max dispatch retries exhausted";
      m.claimExpiresAt = null;
      m.metadata = {
        ...m.metadata,
        failureReason: reason || "Max dispatch retries exhausted",
        failedAt: new Date().toISOString()
      };
    }
  }

  async incrementRetry(id: string, maxRetries = 3, errorMessage?: string): Promise<void> {
    const m = this.messages.get(id);
    if (m) {
      m.retryCount += 1;
      m.lastError = errorMessage || m.lastError;
      m.claimExpiresAt = null;
      if (m.retryCount >= maxRetries) {
        m.status = "FAILED";
      } else {
        m.status = "PENDING";
      }
    }
  }
}

export class MemoryWorkerJobExecutionRepository implements IWorkerJobExecutionRepository {
  public executions = new Map<string, WorkerJobExecutionRecord>();

  async claimJob(params: {
    jobId: string;
    sourceCheckId: string;
    scanId: string;
    workerId: string;
    attempt: number;
    leaseDurationMs?: number;
  }): Promise<ClaimJobResult> {
    const now = Date.now();
    const leaseMs = params.leaseDurationMs ?? 30000;
    const existing = this.executions.get(params.jobId);

    if (existing) {
      if (existing.status === "SUCCEEDED") {
        return { canExecute: false, disposition: "ALREADY_COMPLETED", execution: existing };
      }
      if (existing.status === "TERMINAL_FAILURE") {
        return { canExecute: false, disposition: "TERMINAL_FAILURE", execution: existing };
      }
      const leaseExpires = existing.leaseExpiresAt ? new Date(existing.leaseExpiresAt).getTime() : 0;
      if (existing.status === "PROCESSING" && leaseExpires > now) {
        return { canExecute: false, disposition: "LOCKED_BY_ANOTHER_WORKER", execution: existing };
      }
      existing.status = "PROCESSING";
      existing.workerId = params.workerId;
      existing.attempt = params.attempt;
      existing.leaseExpiresAt = new Date(now + leaseMs).toISOString();
      existing.updatedAt = new Date().toISOString();
      return { canExecute: true, disposition: "GRANTED", execution: existing };
    }

    const record: WorkerJobExecutionRecord = {
      id: crypto.randomUUID(),
      jobId: params.jobId,
      sourceCheckId: params.sourceCheckId,
      scanId: params.scanId,
      workerId: params.workerId,
      status: "PROCESSING",
      attempt: params.attempt,
      leaseExpiresAt: new Date(now + leaseMs).toISOString(),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    this.executions.set(params.jobId, record);
    return { canExecute: true, disposition: "GRANTED", execution: record };
  }

  async updateDisposition(
    jobId: string,
    status: WorkerExecutionStatus,
    lastError?: string
  ): Promise<WorkerJobExecutionRecord | null> {
    const existing = this.executions.get(jobId);
    if (!existing) return null;
    existing.status = status;
    if (lastError) existing.lastError = lastError;
    if (status === "SUCCEEDED" || status === "TERMINAL_FAILURE") {
      existing.leaseExpiresAt = null;
    }
    existing.updatedAt = new Date().toISOString();
    return existing;
  }

  async findByJobId(jobId: string): Promise<WorkerJobExecutionRecord | null> {
    return this.executions.get(jobId) || null;
  }
}

export function createMemoryRepositories(): RepositoryBundle {
  return {
    scans: new MemoryScanRepository(),
    sourceChecks: new MemorySourceCheckRepository(),
    scanResults: new MemoryScanResultRepository(),
    outbox: new MemoryOutboxRepository(),
    workerExecutions: new MemoryWorkerJobExecutionRepository()
  };
}

