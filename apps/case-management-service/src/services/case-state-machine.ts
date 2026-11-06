import { ExposureLifecycleState, CaseReviewOutcome } from "@nijakavach/shared-types";

export class InvalidCaseStateTransitionError extends Error {
  constructor(public readonly fromState: string, public readonly toState: string, reason?: string) {
    super(
      `Invalid case lifecycle transition from '${fromState}' to '${toState}'.${reason ? ` Reason: ${reason}` : ""}`
    );
    this.name = "InvalidCaseStateTransitionError";
  }
}

/**
 * Normalizes state codes so that legacy/canonical names and milestone review names
 * map to coherent state representations.
 */
export function normalizeCaseState(state: string): string {
  if (state === "POTENTIAL_EXPOSURE_DISCOVERED" || state === "NEEDS_REVIEW") {
    return ExposureLifecycleState.NEEDS_REVIEW;
  }
  if (state === "MATCH_CONFIRMED" || state === "CONFIRMED") {
    return ExposureLifecycleState.CONFIRMED;
  }
  return state;
}

export class CaseStateMachine {
  /**
   * Allowed state transitions map
   */
  private static readonly ALLOWED_TRANSITIONS: Record<string, string[]> = {
    // Initial received finding awaiting consumer review
    [ExposureLifecycleState.NEEDS_REVIEW]: [
      ExposureLifecycleState.CONFIRMED,
      ExposureLifecycleState.MATCH_CONFIRMED,
      ExposureLifecycleState.DISMISSED_AS_FALSE_POSITIVE,
      ExposureLifecycleState.UNCERTAIN
    ],
    [ExposureLifecycleState.POTENTIAL_EXPOSURE_DISCOVERED]: [
      ExposureLifecycleState.CONFIRMED,
      ExposureLifecycleState.MATCH_CONFIRMED,
      ExposureLifecycleState.DISMISSED_AS_FALSE_POSITIVE,
      ExposureLifecycleState.UNCERTAIN
    ],
    // Consumer was uncertain; can later re-evaluate or receive updated evidence
    [ExposureLifecycleState.UNCERTAIN]: [
      ExposureLifecycleState.CONFIRMED,
      ExposureLifecycleState.MATCH_CONFIRMED,
      ExposureLifecycleState.DISMISSED_AS_FALSE_POSITIVE,
      ExposureLifecycleState.NEEDS_REVIEW
    ],
    // Consumer confirmed match; can proceed to statutory removal authorisation or close
    [ExposureLifecycleState.CONFIRMED]: [
      ExposureLifecycleState.AWAITING_USER_AUTHORISATION,
      ExposureLifecycleState.REQUEST_PREPARED,
      ExposureLifecycleState.CLOSED_NO_ACTION
    ],
    [ExposureLifecycleState.MATCH_CONFIRMED]: [
      ExposureLifecycleState.AWAITING_USER_AUTHORISATION,
      ExposureLifecycleState.REQUEST_PREPARED,
      ExposureLifecycleState.CLOSED_NO_ACTION
    ],
    // Consumer dismissed finding as false positive; terminal review state
    [ExposureLifecycleState.DISMISSED_AS_FALSE_POSITIVE]: [
      ExposureLifecycleState.CLOSED_NO_ACTION
    ]
  };

  /**
   * Checks whether a transition between two states is permitted.
   * Re-transitioning to the equivalent same state is idempotent and returns true.
   */
  public static canTransition(from: string, to: string): boolean {
    const normFrom = normalizeCaseState(from);
    const normTo = normalizeCaseState(to);

    // Idempotent re-submission of current state
    if (normFrom === normTo) {
      return true;
    }

    const allowed = this.ALLOWED_TRANSITIONS[normFrom] || this.ALLOWED_TRANSITIONS[from];
    if (!allowed) {
      return false;
    }

    return allowed.includes(to) || allowed.includes(normTo);
  }

  /**
   * Validates and executes state transition check.
   * Throws InvalidCaseStateTransitionError if illegal.
   */
  public static validateTransition(from: string, to: string): void {
    if (!this.canTransition(from, to)) {
      throw new InvalidCaseStateTransitionError(from, to);
    }
  }

  /**
   * Maps a user review outcome (from API request) to formal ExposureLifecycleState.
   */
  public static mapReviewOutcomeToState(outcome: CaseReviewOutcome | string): ExposureLifecycleState {
    switch (outcome) {
      case CaseReviewOutcome.CONFIRMED:
      case "CONFIRMED":
      case "MATCH_CONFIRMED":
        return ExposureLifecycleState.CONFIRMED;

      case CaseReviewOutcome.DISMISSED_AS_FALSE_POSITIVE:
      case "DISMISSED_AS_FALSE_POSITIVE":
      case "DISMISSED":
        return ExposureLifecycleState.DISMISSED_AS_FALSE_POSITIVE;

      case CaseReviewOutcome.UNCERTAIN:
      case "UNCERTAIN":
        return ExposureLifecycleState.UNCERTAIN;

      case CaseReviewOutcome.NEEDS_REVIEW:
      case "NEEDS_REVIEW":
      case "POTENTIAL_EXPOSURE_DISCOVERED":
        return ExposureLifecycleState.NEEDS_REVIEW;

      default:
        throw new Error(`Unsupported case review outcome '${outcome}'`);
    }
  }
}

