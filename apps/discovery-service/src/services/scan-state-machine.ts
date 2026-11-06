import { ScanStatus } from "@nijakavach/shared-types";

export class InvalidStateTransitionError extends Error {
  constructor(public from: ScanStatus, public to: ScanStatus, message?: string) {
    super(message || `Invalid scan state transition from '${from}' to '${to}'.`);
    this.name = "InvalidStateTransitionError";
  }
}

const ALLOWED_TRANSITIONS: Record<ScanStatus, ScanStatus[]> = {
  [ScanStatus.REQUESTED]: [
    ScanStatus.ELIGIBILITY_CHECK,
    ScanStatus.QUEUED,
    ScanStatus.SCHEDULED,
    ScanStatus.REJECTED,
    ScanStatus.CANCELLED
  ],
  [ScanStatus.ELIGIBILITY_CHECK]: [
    ScanStatus.QUEUED,
    ScanStatus.SCHEDULED,
    ScanStatus.REJECTED,
    ScanStatus.CANCELLED,
    ScanStatus.FAILED
  ],
  [ScanStatus.QUEUED]: [
    ScanStatus.RUNNING,
    ScanStatus.CANCELLED,
    ScanStatus.FAILED
  ],
  [ScanStatus.SCHEDULED]: [
    ScanStatus.RUNNING,
    ScanStatus.CANCELLED,
    ScanStatus.FAILED
  ],
  [ScanStatus.RUNNING]: [
    ScanStatus.COMPLETED,
    ScanStatus.PARTIALLY_COMPLETED,
    ScanStatus.FAILED,
    ScanStatus.CANCELLED
  ],
  // Terminal states (no transitions allowed)
  [ScanStatus.COMPLETED]: [],
  [ScanStatus.PARTIALLY_COMPLETED]: [],
  [ScanStatus.FAILED]: [],
  [ScanStatus.REJECTED]: [],
  [ScanStatus.CANCELLED]: []
};

export class ScanStateMachine {
  static canTransition(current: ScanStatus, next: ScanStatus): boolean {
    if (current === next) return true;
    const allowed = ALLOWED_TRANSITIONS[current] || [];
    return allowed.includes(next);
  }

  static validateTransition(current: ScanStatus, next: ScanStatus): void {
    if (!this.canTransition(current, next)) {
      throw new InvalidStateTransitionError(current, next);
    }
  }

  static isTerminal(status: ScanStatus): boolean {
    return [
      ScanStatus.COMPLETED,
      ScanStatus.PARTIALLY_COMPLETED,
      ScanStatus.FAILED,
      ScanStatus.REJECTED,
      ScanStatus.CANCELLED
    ].includes(status);
  }
}

