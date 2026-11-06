import { IScanRepository, ISourceCheckRepository, IOutboxRepository } from "../repositories/interfaces";
import { ScanStatus, SourceCheckStatus } from "@nijakavach/shared-types";
import { EventTypes, createOutboxMessage } from "@nijakavach/event-contracts";
import { ScanStateMachine } from "./scan-state-machine";
import { createLogger } from "@nijakavach/logger";

const logger = createLogger("scan-reconciler");

export class ScanReconciler {
  constructor(
    private scanRepo: IScanRepository,
    private sourceCheckRepo: ISourceCheckRepository,
    private outboxRepo: IOutboxRepository
  ) {}

  /**
   * Reconciles the high-level scan state by inspecting all persisted source-check records.
   * Calculates completion, failure, cancellation, or partial completion deterministically.
   */
  async reconcile(scanId: string, correlationId = "corr-reconciler"): Promise<ScanStatus | null> {
    const scan = await this.scanRepo.findById(scanId);
    if (!scan) {
      logger.warn(`Cannot reconcile non-existent scan ${scanId}`);
      return null;
    }

    // If scan is already terminal, do not mutate
    if (ScanStateMachine.isTerminal(scan.status)) {
      return scan.status;
    }

    const checks = await this.sourceCheckRepo.findByScanId(scanId);
    if (checks.length === 0) {
      return scan.status;
    }

    // Determine completion of individual source checks
    const activeChecks = checks.filter(
      (c) => c.status === SourceCheckStatus.QUEUED || c.status === SourceCheckStatus.IN_PROGRESS
    );

    // If any source checks are still active, scan remains RUNNING
    if (activeChecks.length > 0) {
      if (scan.status === ScanStatus.QUEUED) {
        await this.scanRepo.updateStatus(scanId, ScanStatus.RUNNING, {
          startedAt: scan.startedAt || new Date().toISOString()
        });
      }
      return ScanStatus.RUNNING;
    }

    // All source checks have concluded: aggregate terminal check states
    const completedChecks = checks.filter((c) => c.status === SourceCheckStatus.COMPLETED);
    const failedChecks = checks.filter(
      (c) => c.status === SourceCheckStatus.FAILED || c.status === SourceCheckStatus.SOURCE_RESTRICTED
    );
    const unavailableChecks = checks.filter((c) => c.status === SourceCheckStatus.SOURCE_UNAVAILABLE);
    const cancelledChecks = checks.filter((c) => c.status === SourceCheckStatus.CANCELLED);

    let finalStatus: ScanStatus;
    const now = new Date().toISOString();

    if (cancelledChecks.length === checks.length) {
      // 1. All checks were cancelled
      finalStatus = ScanStatus.CANCELLED;
    } else if (completedChecks.length === checks.length) {
      // 2. All checks completed successfully
      finalStatus = ScanStatus.COMPLETED;
    } else if (failedChecks.length + unavailableChecks.length === checks.length) {
      // 3. All checks failed or unavailable
      finalStatus = ScanStatus.FAILED;
    } else if (completedChecks.length > 0) {
      // 4. Some checks succeeded while some failed / unavailable
      finalStatus = ScanStatus.PARTIALLY_COMPLETED;
    } else {
      finalStatus = ScanStatus.FAILED;
    }

    logger.info(`Reconciling scan ${scanId}: status transition ${scan.status} -> ${finalStatus}`, {
      correlationId,
      total: checks.length,
      completed: completedChecks.length,
      failed: failedChecks.length,
      unavailable: unavailableChecks.length,
      cancelled: cancelledChecks.length
    });

    if (ScanStateMachine.canTransition(scan.status, finalStatus)) {
      await this.scanRepo.updateStatus(scanId, finalStatus, {
        completedAt: now,
        completedSources: completedChecks.length
      });

      // Emit outbox completion event
      let eventType: string = EventTypes.SCAN_COMPLETED;
      if (finalStatus === ScanStatus.PARTIALLY_COMPLETED) {
        eventType = EventTypes.SCAN_COMPLETED; // standard completion envelope
      } else if (finalStatus === ScanStatus.FAILED) {
        eventType = EventTypes.SCAN_FAILED;
      } else if (finalStatus === ScanStatus.CANCELLED) {
        eventType = EventTypes.SCAN_CANCELLED;
      }

      const outboxMsg = createOutboxMessage(
        "scan",
        scanId,
        eventType,
        {
          scanId,
          userId: scan.userId,
          status: finalStatus,
          totalSources: scan.totalSources,
          completedSources: completedChecks.length,
          candidatesFound: scan.candidatesFound,
          reconciledAt: now
        },
        correlationId
      );
      await this.outboxRepo.insert(outboxMsg);
    }

    return finalStatus;
  }
}
