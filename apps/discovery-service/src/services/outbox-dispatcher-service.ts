import * as crypto from "node:crypto";
import { IOutboxRepository, OutboxMessage } from "../repositories/interfaces";
import { EventTypes, EventEnvelope, createCloudEvent, RabbitMQClient, RabbitMQTopology, InMemoryEventBus } from "@nijakavach/event-contracts";
import { createLogger } from "@nijakavach/logger";

const logger = createLogger("outbox-dispatcher-service");

export interface OutboxDispatcherOptions {
  outboxRepo: IOutboxRepository;
  rabbitClient?: RabbitMQClient | null;
  eventBus?: InMemoryEventBus | null;
  batchSize?: number;
  pollIntervalMs?: number;
  maxRetries?: number;
  leaseDurationMs?: number;
  dispatcherId?: string;
}

export class OutboxDispatcherService {
  private outboxRepo: IOutboxRepository;
  private rabbitClient?: RabbitMQClient | null;
  private eventBus?: InMemoryEventBus | null;
  private batchSize: number;
  private pollIntervalMs: number;
  private maxRetries: number;
  private leaseDurationMs: number;
  private dispatcherId: string;
  private isRunning = false;
  private isStopping = false;
  private timer: NodeJS.Timeout | null = null;
  private isProcessing = false;
  private activeDispatchPromise: Promise<{ dispatched: number; failed: number }> | null = null;

  constructor(options: OutboxDispatcherOptions) {
    this.outboxRepo = options.outboxRepo;
    this.rabbitClient = options.rabbitClient || null;
    this.eventBus = options.eventBus || null;
    this.batchSize = options.batchSize ?? 20;
    this.pollIntervalMs = options.pollIntervalMs ?? 2000;
    this.maxRetries = options.maxRetries ?? 3;
    this.leaseDurationMs = options.leaseDurationMs ?? 30000;
    this.dispatcherId = options.dispatcherId || `dispatcher-${crypto.randomUUID()}`;
  }

  start(): void {
    if (this.isRunning) return;
    this.isRunning = true;
    this.isStopping = false;
    logger.info(`Starting Outbox Dispatcher (polling every ${this.pollIntervalMs}ms, batchSize: ${this.batchSize})`);

    const poll = async () => {
      if (!this.isRunning) return;
      try {
        await this.dispatchPendingBatch();
      } catch (err: any) {
        logger.error(`Error in outbox polling cycle: ${err.message}`);
      } finally {
        if (this.isRunning) {
          this.timer = setTimeout(poll, this.pollIntervalMs);
        }
      }
    };

    this.timer = setTimeout(poll, this.pollIntervalMs);
  }

  async stop(): Promise<void> {
    this.isRunning = false;
    this.isStopping = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.activeDispatchPromise) {
      try {
        await this.activeDispatchPromise;
      } catch {
        // Error already logged inside polling cycle
      }
    }
    logger.info("Outbox Dispatcher stopped");
  }

  async dispatchPendingBatch(): Promise<{ dispatched: number; failed: number }> {
    if (this.isProcessing) {
      return { dispatched: 0, failed: 0 };
    }

    this.isProcessing = true;
    const run = async (): Promise<{ dispatched: number; failed: number }> => {
      let dispatched = 0;
      let failed = 0;

      try {
        const messages = await this.outboxRepo.claimPending(
          this.batchSize,
          this.leaseDurationMs,
          this.dispatcherId
        );
        if (messages.length === 0) {
          return { dispatched: 0, failed: 0 };
        }

        logger.info(`Claimed ${messages.length} pending outbox messages for dispatch`);

        for (const msg of messages) {
          if (this.isStopping) {
            // Drain check: do not start new message dispatches after stop() is requested
            break;
          }
          const correlationId = (msg.metadata?.correlationId as string) || "corr-unknown";

          try {
            await this.publishMessage(msg, correlationId);
            await this.outboxRepo.markDispatched(msg.id);
            dispatched++;
            logger.info(`Successfully dispatched outbox event ${msg.eventType} [msgId: ${msg.id}]`, {
              correlationId,
              aggregateId: msg.aggregateId
            });
          } catch (err: any) {
            failed++;
            logger.error(`Failed to publish outbox event ${msg.eventType} [msgId: ${msg.id}]: ${err.message}`, {
              correlationId,
              retryCount: msg.retryCount + 1
            });
            await this.outboxRepo.incrementRetry(msg.id, this.maxRetries, err.message);
          }
        }

        return { dispatched, failed };
      } finally {
        this.isProcessing = false;
        this.activeDispatchPromise = null;
      }
    };

    const promise = run();
    this.activeDispatchPromise = promise;
    return promise;
  }

  private async publishMessage(msg: OutboxMessage, correlationId: string): Promise<void> {
    const isJob = msg.eventType === EventTypes.SOURCE_CHECK_DISPATCHED;

    // 1. If real RabbitMQ client is available and connected, publish to RabbitMQ with confirms
    if (this.rabbitClient) {
      const health = await this.rabbitClient.checkHealth();
      if (health.status === "UP") {
        if (isJob) {
          // Direct job routing
          await this.rabbitClient.publishJob(
            RabbitMQTopology.EXCHANGE_JOBS_DIRECT,
            RabbitMQTopology.ROUTING_KEY_DISCOVERY_SOURCE_CHECK,
            msg.payload,
            correlationId,
            { messageId: msg.id }
          );
        } else {
          // Topic domain event
          const envelope: EventEnvelope<any> = createCloudEvent(
            msg.eventType,
            `urn:nijakavach:discovery:${msg.aggregateType}:${msg.aggregateId}`,
            correlationId,
            msg.payload,
            msg.eventVersion
          );
          await this.rabbitClient.publishEvent(
            RabbitMQTopology.EXCHANGE_EVENTS_TOPIC,
            msg.eventType,
            envelope
          );
        }
        return;
      }
    }

    // 2. Fallback to InMemoryEventBus (used in tests or offline environments)
    if (this.eventBus) {
      if (isJob) {
        await this.eventBus.enqueueJob(
          RabbitMQTopology.QUEUE_DISCOVERY_SOURCE_CHECK,
          msg.payload,
          correlationId
        );
      }
      await this.eventBus.publish(
        msg.eventType,
        msg.payload,
        correlationId,
        `urn:nijakavach:discovery:${msg.aggregateType}:${msg.aggregateId}`
      );
      return;
    }

    throw new Error("No active message broker available (RabbitMQ offline and no InMemoryEventBus configured)");
  }
}

