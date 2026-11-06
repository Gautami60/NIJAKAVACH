import {
  ConsentPurpose,
  SourceCapabilityType
} from "@nijakavach/shared-types";
import { createLogger } from "@nijakavach/logger";

const logger = createLogger("discovery-eligibility");

export interface EligibilityResult {
  eligible: boolean;
  reason?: string;
  identifierFingerprint?: string;
  identifierType?: string;
  maskedValue?: string;
}

export interface EligibleSource {
  id: string;
  name: string;
  slug: string;
  accessMethod: string;
}

export interface UserServiceClient {
  verifyEligibility(params: {
    userId: string;
    identifierId: string;
    requiredPurpose: ConsentPurpose;
    correlationId: string;
  }): Promise<EligibilityResult>;
}

export interface SourceRegistryClient {
  getEligibleSources(params: {
    requiredCapability: SourceCapabilityType;
    requestedSourceIds?: string[];
    correlationId: string;
  }): Promise<EligibleSource[]>;
}

export class DiscoveryEligibilityService {
  constructor(
    private userClient: UserServiceClient,
    private sourceClient: SourceRegistryClient
  ) {}

  async evaluateScanEligibility(params: {
    userId: string;
    identifierId: string;
    requestedSourceIds?: string[];
    correlationId: string;
  }): Promise<{
    eligible: boolean;
    reason?: string;
    identifierFingerprint?: string;
    identifierType?: string;
    eligibleSources: EligibleSource[];
  }> {
    // 1. Consent and Identifier Verification Gate (Fail-Closed)
    logger.info("Evaluating user identifier and statutory consent eligibility", {
      correlationId: params.correlationId,
      userId: params.userId,
      identifierId: params.identifierId
    });

    const userConsentCheck = await this.userClient.verifyEligibility({
      userId: params.userId,
      identifierId: params.identifierId,
      requiredPurpose: ConsentPurpose.DISCOVERY_SCAN,
      correlationId: params.correlationId
    });

    if (!userConsentCheck.eligible) {
      logger.warn("Discovery scan eligibility gate rejected request", {
        correlationId: params.correlationId,
        userId: params.userId,
        reason: userConsentCheck.reason
      });
      return {
        eligible: false,
        reason: userConsentCheck.reason || "Eligibility check failed.",
        eligibleSources: []
      };
    }

    // 2. Source Capability & Operational Gate (Fail-Closed)
    logger.info("Resolving operational and verified discovery sources", {
      correlationId: params.correlationId,
      requestedCount: params.requestedSourceIds?.length || "ALL"
    });

    const eligibleSources = await this.sourceClient.getEligibleSources({
      requiredCapability: SourceCapabilityType.DISCOVERY,
      requestedSourceIds: params.requestedSourceIds,
      correlationId: params.correlationId
    });

    if (eligibleSources.length === 0) {
      const reason =
        params.requestedSourceIds && params.requestedSourceIds.length > 0
          ? "None of the requested sources are currently operational or verified for discovery scans."
          : "No external sources currently meet the verified operational discovery criteria.";

      logger.warn("Zero eligible discovery sources found", {
        correlationId: params.correlationId,
        reason
      });

      return {
        eligible: false,
        reason,
        identifierFingerprint: userConsentCheck.identifierFingerprint,
        identifierType: userConsentCheck.identifierType || "PHONE_NUMBER",
        eligibleSources: []
      };
    }

    return {
      eligible: true,
      identifierFingerprint: userConsentCheck.identifierFingerprint,
      identifierType: userConsentCheck.identifierType || "PHONE_NUMBER",
      eligibleSources
    };
  }
}
