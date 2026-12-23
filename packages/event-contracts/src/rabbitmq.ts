import * as amqp from "amqplib";
import { EventEnvelope } from "./index";

export const RabbitMQTopology = {
  EXCHANGE_JOBS_DIRECT: "nijakavach.jobs.direct",
  EXCHANGE_EVENTS_TOPIC: "nijakavach.events.topic",
  EXCHANGE_DISCOVERY_DLX: "jobs.discovery.dlx",
  EXCHANGE_DISCOVERY_RETRY: "jobs.discovery.retry",
  EXCHANGE_REMOVAL_DLX: "jobs.removal.dlx",

  QUEUE_DISCOVERY_SOURCE_CHECK: "jobs.discovery.source-check",
  QUEUE_DISCOVERY_RETRY: "jobs.discovery.retry",
  QUEUE_DISCOVERY_RETRY_1S: "jobs.discovery.retry.1s",
  QUEUE_DISCOVERY_RETRY_5S: "jobs.discovery.retry.5s",
  QUEUE_DISCOVERY_RETRY_30S: "jobs.discovery.retry.30s",
  QUEUE_DISCOVERY_FAILED: "jobs.discovery.failed",
  QUEUE_REMOVAL_SUBMIT: "jobs.removal.submit",
  QUEUE_REMOVAL_FAILED: "jobs.removal.failed",
  QUEUE_AUDIT_LEDGER: "events.audit.ledger",
  QUEUE_NOTIFICATIONS_DISPATCH: "events.notifications.dispatch",

  ROUTING_KEY_DISCOVERY_SOURCE_CHECK: "discovery.source-check",
  ROUTING_KEY_DISCOVERY_RETRY: "discovery.retry",
  ROUTING_KEY_DISCOVERY_RETRY_1S: "discovery.retry.1s",
  ROUTING_KEY_DISCOVERY_RETRY_5S: "discovery.retry.5s",
  ROUTING_KEY_DISCOVERY_RETRY_30S: "discovery.retry.30s",
  ROUTING_KEY_DISCOVERY_FAILED: "discovery.failed",
  ROUTING_KEY_REMOVAL_SUBMIT: "removal.submit",
  ROUTING_KEY_REMOVAL_FAILED: "removal.failed"
} as const;

export interface RabbitMQClientOptions {
  url: string;
  reconnectIntervalMs?: number;
  maxReconnectAttempts?: number;
  logger?: {
    info: (msg: string, ...args: any[]) => void;
    warn: (msg: string, ...args: any[]) => void;
    error: (msg: string, ...args: any[]) => void;
  };
}

export class RabbitMQClient {
  private url: string;
  private connection: any = null;
  private channel: any = null;
  private isConnecting = false;
  private isClosing = false;
  private reconnectIntervalMs: number;
  private maxReconnectAttempts: number;
  private reconnectAttempts = 0;
  private log: {
    info: (msg: string, ...args: any[]) => void;
    warn: (msg: string, ...args: any[]) => void;
    error: (msg: string, ...args: any[]) => void;
  };

  constructor(options: RabbitMQClientOptions) {
    this.url = options.url;
    this.reconnectIntervalMs = options.reconnectIntervalMs ?? 3000;
    this.maxReconnectAttempts = options.maxReconnectAttempts ?? 5;
    this.log = options.logger ?? {
      info: (msg: string) => console.log(`[rabbitmq-client] ${msg}`),
      warn: (msg: string) => console.warn(`[rabbitmq-client] ${msg}`),
      error: (msg: string) => console.error(`[rabbitmq-client] ${msg}`)
    };
  }

  async connect(): Promise<boolean> {
    if (this.connection && this.channel) {
      return true;
    }
    if (this.isConnecting) {
      return false;
    }

    this.isConnecting = true;
    try {
      this.connection = await amqp.connect(this.url);
      this.channel = await this.connection.createConfirmChannel();

      this.connection.on("error", (err: any) => {
        this.log.error(`RabbitMQ connection error: ${err.message}`);
        this.handleDisconnect();
      });

      this.connection.on("close", () => {
        if (!this.isClosing) {
          this.log.warn("RabbitMQ connection closed unexpectedly. Initiating reconnect...");
          this.handleDisconnect();
        }
      });

      // Assert basic durable topology
      await this.setupTopology();

      this.reconnectAttempts = 0;
      this.isConnecting = false;
      this.log.info("Successfully connected to RabbitMQ and established confirm channel");
      return true;
    } catch (err: any) {
      this.isConnecting = false;
      this.connection = null;
      this.channel = null;
      this.log.warn(`RabbitMQ connection attempt failed: ${err.message}`);
      return false;
    }
  }

  private handleDisconnect() {
    this.connection = null;
    this.channel = null;
    if (this.isClosing || this.reconnectAttempts >= this.maxReconnectAttempts) {
      return;
    }

    this.reconnectAttempts++;
    setTimeout(() => {
      this.log.info(`Attempting RabbitMQ reconnection (${this.reconnectAttempts}/${this.maxReconnectAttempts})...`);
      this.connect().catch((e) => this.log.warn(`Reconnection failed: ${e.message}`));
    }, this.reconnectIntervalMs);
  }

  private async setupTopology(): Promise<void> {
    if (!this.channel) return;

    // 1. Direct exchange for job routing
    await this.channel.assertExchange(RabbitMQTopology.EXCHANGE_JOBS_DIRECT, "direct", { durable: true });

    // 2. Dead-letter exchange for discovery jobs
    await this.channel.assertExchange(RabbitMQTopology.EXCHANGE_DISCOVERY_DLX, "direct", { durable: true });

    // 3. Discovery failed queue
    await this.channel.assertQueue(RabbitMQTopology.QUEUE_DISCOVERY_FAILED, { durable: true });
    await this.channel.bindQueue(
      RabbitMQTopology.QUEUE_DISCOVERY_FAILED,
      RabbitMQTopology.EXCHANGE_DISCOVERY_DLX,
      RabbitMQTopology.ROUTING_KEY_DISCOVERY_FAILED
    );

    // 4. Discovery work queue with DLX
    await this.channel.assertQueue(RabbitMQTopology.QUEUE_DISCOVERY_SOURCE_CHECK, {
      durable: true,
      arguments: {
        "x-dead-letter-exchange": RabbitMQTopology.EXCHANGE_DISCOVERY_DLX,
        "x-dead-letter-routing-key": RabbitMQTopology.ROUTING_KEY_DISCOVERY_FAILED
      }
    });
    await this.channel.bindQueue(
      RabbitMQTopology.QUEUE_DISCOVERY_SOURCE_CHECK,
      RabbitMQTopology.EXCHANGE_JOBS_DIRECT,
      RabbitMQTopology.ROUTING_KEY_DISCOVERY_SOURCE_CHECK
    );

    // 5. Discovery retry topology: fixed-TTL bucket queues prevent head-of-line blocking
    // while retaining queue-level durability and dead-letter routing back to the work queue.
    await this.channel.assertExchange(RabbitMQTopology.EXCHANGE_DISCOVERY_RETRY, "direct", { durable: true });

    const retryBuckets = [
      { queue: RabbitMQTopology.QUEUE_DISCOVERY_RETRY_1S, routingKey: RabbitMQTopology.ROUTING_KEY_DISCOVERY_RETRY_1S, ttlMs: 1000 },
      { queue: RabbitMQTopology.QUEUE_DISCOVERY_RETRY_5S, routingKey: RabbitMQTopology.ROUTING_KEY_DISCOVERY_RETRY_5S, ttlMs: 5000 },
      { queue: RabbitMQTopology.QUEUE_DISCOVERY_RETRY_30S, routingKey: RabbitMQTopology.ROUTING_KEY_DISCOVERY_RETRY_30S, ttlMs: 30000 }
    ];

    for (const bucket of retryBuckets) {
      await this.channel.assertQueue(bucket.queue, {
        durable: true,
        arguments: {
          "x-message-ttl": bucket.ttlMs,
          "x-dead-letter-exchange": RabbitMQTopology.EXCHANGE_JOBS_DIRECT,
          "x-dead-letter-routing-key": RabbitMQTopology.ROUTING_KEY_DISCOVERY_SOURCE_CHECK
        }
      });
      await this.channel.bindQueue(bucket.queue, RabbitMQTopology.EXCHANGE_DISCOVERY_RETRY, bucket.routingKey);
    }

    // Legacy single retry queue kept declared for backward compatibility
    await this.channel.assertQueue(RabbitMQTopology.QUEUE_DISCOVERY_RETRY, {
      durable: true,
      arguments: {
        "x-dead-letter-exchange": RabbitMQTopology.EXCHANGE_JOBS_DIRECT,
        "x-dead-letter-routing-key": RabbitMQTopology.ROUTING_KEY_DISCOVERY_SOURCE_CHECK
      }
    });
    await this.channel.bindQueue(
      RabbitMQTopology.QUEUE_DISCOVERY_RETRY,
      RabbitMQTopology.EXCHANGE_DISCOVERY_RETRY,
      RabbitMQTopology.ROUTING_KEY_DISCOVERY_RETRY
    );

    // 6. Topic exchange for domain events
    await this.channel.assertExchange(RabbitMQTopology.EXCHANGE_EVENTS_TOPIC, "topic", { durable: true });
  }

  async publishRetryJob<T>(
    payload: T,
    delayMs: number,
    correlationId: string,
    options?: { messageId?: string }
  ): Promise<boolean> {
    if (!this.channel) {
      throw new Error("RabbitMQ channel is not open. Ensure connect() was called.");
    }

    const content = Buffer.from(JSON.stringify(payload));
    const messageId = options?.messageId || crypto.randomUUID();
    // Route into fixed-TTL bucket queues to eliminate head-of-line blocking
    const routingKey =
      delayMs <= 2000
        ? RabbitMQTopology.ROUTING_KEY_DISCOVERY_RETRY_1S
        : delayMs <= 10000
          ? RabbitMQTopology.ROUTING_KEY_DISCOVERY_RETRY_5S
          : RabbitMQTopology.ROUTING_KEY_DISCOVERY_RETRY_30S;

    return new Promise<boolean>((resolve, reject) => {
      this.channel.publish(
        RabbitMQTopology.EXCHANGE_DISCOVERY_RETRY,
        routingKey,
        content,
        {
          persistent: true,
          contentType: "application/json",
          contentEncoding: "utf-8",
          correlationId,
          messageId,
          timestamp: Date.now()
        },
        (err: any) => {
          if (err) {
            this.log.error(`Failed to publish retry job ${messageId}: ${err.message}`);
            return reject(err);
          }
          resolve(true);
        }
      );
    });
  }

  async publishJob<T>(
    exchange: string,
    routingKey: string,
    payload: T,
    correlationId: string,
    options?: { messageId?: string; priority?: number }
  ): Promise<boolean> {
    if (!this.channel) {
      throw new Error("RabbitMQ channel is not open. Ensure connect() was called.");
    }

    const content = Buffer.from(JSON.stringify(payload));
    const messageId = options?.messageId || crypto.randomUUID();

    return new Promise<boolean>((resolve, reject) => {
      this.channel.publish(
        exchange,
        routingKey,
        content,
        {
          persistent: true,
          contentType: "application/json",
          contentEncoding: "utf-8",
          correlationId,
          messageId,
          timestamp: Date.now()
        },
        (err: any) => {
          if (err) {
            this.log.error(`Publisher confirmation failed for message ${messageId}: ${err.message}`);
            return reject(err);
          }
          resolve(true);
        }
      );
    });
  }

  async publishEvent<T>(
    exchange: string,
    routingKey: string,
    envelope: EventEnvelope<T>
  ): Promise<boolean> {
    if (!this.channel) {
      throw new Error("RabbitMQ channel is not open. Ensure connect() was called.");
    }

    const content = Buffer.from(JSON.stringify(envelope));

    return new Promise<boolean>((resolve, reject) => {
      this.channel.publish(
        exchange,
        routingKey,
        content,
        {
          persistent: true,
          contentType: "application/json",
          contentEncoding: "utf-8",
          correlationId: envelope.correlationid,
          messageId: envelope.id,
          type: envelope.type,
          timestamp: new Date(envelope.time).getTime()
        },
        (err: any) => {
          if (err) {
            this.log.error(`Publisher confirmation failed for event ${envelope.id}: ${err.message}`);
            return reject(err);
          }
          resolve(true);
        }
      );
    });
  }

  async consumeJobs<T>(
    queueName: string,
    handler: (job: {
      payload: T;
      correlationId: string;
      messageId: string;
      ack: () => void;
      nack: (requeue?: boolean) => void;
    }) => Promise<void>,
    options?: { prefetch?: number }
  ): Promise<{ consumerTag: string }> {
    if (!this.channel) {
      throw new Error("RabbitMQ channel is not open.");
    }

    const prefetch = options?.prefetch ?? 5;
    await this.channel.prefetch(prefetch);

    const { consumerTag } = await this.channel.consume(
      queueName,
      async (msg: any) => {
        if (!msg) return;

        let payload: T;
        try {
          payload = JSON.parse(msg.content.toString("utf-8"));
        } catch (err: any) {
          this.log.error(`Failed to parse job message JSON. Rejecting to DLQ: ${err.message}`);
          this.channel?.nack(msg, false, false);
          return;
        }

        const correlationId = msg.properties.correlationId || "";
        const messageId = msg.properties.messageId || "";

        let resolved = false;
        const ack = () => {
          if (!resolved) {
            resolved = true;
            this.channel?.ack(msg);
          }
        };

        const nack = (requeue = false) => {
          if (!resolved) {
            resolved = true;
            this.channel?.nack(msg, false, requeue);
          }
        };

        try {
          await handler({ payload, correlationId, messageId, ack, nack });
        } catch (err: any) {
          this.log.error(`Unhandled error in job consumer: ${err.message}`);
          nack(false);
        }
      },
      { noAck: false }
    );

    return { consumerTag };
  }

  async checkHealth(): Promise<{ status: "UP" | "DOWN"; message?: string }> {
    if (this.connection && this.channel) {
      return { status: "UP", message: "Connected to RabbitMQ broker" };
    }
    return { status: "DOWN", message: "RabbitMQ broker connection offline" };
  }

  async close(): Promise<void> {
    this.isClosing = true;
    try {
      if (this.channel) {
        await this.channel.close();
      }
      if (this.connection) {
        await this.connection.close();
      }
    } catch (_) {}
    this.channel = null;
    this.connection = null;
    this.isClosing = false;
  }
}
