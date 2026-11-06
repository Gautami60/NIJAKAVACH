import { createLogger } from "@nijakavach/logger";

const logger = createLogger("circuit-breaker");

export interface CircuitBreakerOptions {
  failureThreshold?: number; // Consecutive failures before tripping
  cooldownPeriodMs?: number; // Time circuit remains open before trying half-open
}

interface SourceCircuitState {
  consecutiveFailures: number;
  lastFailureTime: number;
  state: "CLOSED" | "OPEN" | "HALF_OPEN";
}

export class CircuitBreaker {
  private sources = new Map<string, SourceCircuitState>();
  private failureThreshold: number;
  private cooldownPeriodMs: number;

  constructor(options: CircuitBreakerOptions = {}) {
    this.failureThreshold = options.failureThreshold ?? 5;
    this.cooldownPeriodMs = options.cooldownPeriodMs ?? 30000;
  }

  canExecute(sourceId: string): boolean {
    const state = this.sources.get(sourceId);
    if (!state) return true;

    if (state.state === "CLOSED") return true;

    if (state.state === "OPEN") {
      const elapsed = Date.now() - state.lastFailureTime;
      if (elapsed >= this.cooldownPeriodMs) {
        state.state = "HALF_OPEN";
        logger.info(`Circuit breaker transitioned to HALF_OPEN for source ${sourceId} after cooldown of ${elapsed}ms`);
        return true;
      }
      return false;
    }

    // HALF_OPEN allows single probe
    return true;
  }

  recordSuccess(sourceId: string): void {
    const state = this.sources.get(sourceId);
    if (state) {
      if (state.state !== "CLOSED") {
        logger.info(`Circuit breaker reset to CLOSED for source ${sourceId} on successful execution`);
      }
      state.consecutiveFailures = 0;
      state.state = "CLOSED";
    }
  }

  recordFailure(sourceId: string): void {
    let state = this.sources.get(sourceId);
    if (!state) {
      state = {
        consecutiveFailures: 0,
        lastFailureTime: Date.now(),
        state: "CLOSED"
      };
      this.sources.set(sourceId, state);
    }

    state.consecutiveFailures += 1;
    state.lastFailureTime = Date.now();

    if (state.state === "HALF_OPEN" || state.consecutiveFailures >= this.failureThreshold) {
      state.state = "OPEN";
      logger.warn(
        `Circuit breaker tripped to OPEN for source ${sourceId} (${state.consecutiveFailures} consecutive failures). Cooldown: ${this.cooldownPeriodMs}ms`
      );
    }
  }

  getState(sourceId: string): "CLOSED" | "OPEN" | "HALF_OPEN" {
    const s = this.sources.get(sourceId);
    return s ? s.state : "CLOSED";
  }

  reset(sourceId?: string): void {
    if (sourceId) {
      this.sources.delete(sourceId);
    } else {
      this.sources.clear();
    }
  }
}

