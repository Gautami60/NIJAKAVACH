import * as crypto from "node:crypto";
import {
  DiscoveryMatchStatus,
  DiscoveryConfidenceLevel
} from "@nijakavach/shared-types";
import { DiscoveryJob } from "@nijakavach/contracts";
import { createLogger } from "@nijakavach/logger";

const logger = createLogger("discovery-worker-contract");

export { DiscoveryJob };


export interface DiscoveryJobExecutionResult {
  sourceCheckId: string;
  scanId: string;
  sourceId: string;
  identifierFingerprint: string;
  matchStatus: DiscoveryMatchStatus;
  confidenceLevel: DiscoveryConfidenceLevel;
  evidenceDigestSha256: string;
  evidenceS3Key: string;
  observedUrl: string;
  rawSnippet?: string;
  diagnosticMetadata: Record<string, unknown>;
  isSynthetic?: boolean;
}

/**
 * Synthetic Test Adapter strictly for local offline integration testing.
 * Strictly isolated: outputs are explicitly tagged as synthetic test findings.
 */
export class SyntheticTestDiscoveryAdapter {
  static async execute(job: DiscoveryJob): Promise<DiscoveryJobExecutionResult> {
    logger.info("Executing synthetic test adapter (test environment only)", {
      jobId: job.jobId,
      scanId: job.scanId,
      sourceId: job.sourceId
    });

    const evidenceDigest = crypto
      .createHash("sha256")
      .update(`SYNTHETIC:${job.scanId}:${job.sourceId}:${job.identifierFingerprint}`)
      .digest("hex");

    return {
      sourceCheckId: job.sourceCheckId,
      scanId: job.scanId,
      sourceId: job.sourceId,
      identifierFingerprint: job.identifierFingerprint,
      matchStatus: DiscoveryMatchStatus.MATCH_CANDIDATE,
      confidenceLevel: DiscoveryConfidenceLevel.MEDIUM,
      evidenceDigestSha256: evidenceDigest,
      evidenceS3Key: `evidence/synthetic/${job.scanId}/${job.sourceId}.json`,
      observedUrl: `https://example-test-source.local/records/${job.identifierFingerprint.slice(0, 16)}`,
      rawSnippet: "SYNTHETIC TEST EVIDENCE - NOT REAL EXPOSURE",
      diagnosticMetadata: {
        adapter: "SyntheticTestDiscoveryAdapter",
        executionMode: "OFFLINE_TEST",
        latencyMs: 12
      },
      isSynthetic: true
    };
  }
}
