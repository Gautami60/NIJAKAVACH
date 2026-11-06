import * as http from "node:http";
import * as crypto from "node:crypto";
import { Pool } from "pg";
import { validateEnv, BaseEnvSchema } from "@nijakavach/config";
import { createLogger } from "@nijakavach/logger";
import { HealthChecker, generateCorrelationId } from "@nijakavach/observability";
import {
  RegisterRequestSchema,
  LoginRequestSchema,
  VerifyEmailRequestSchema,
  ForgotPasswordRequestSchema,
  ResetPasswordRequestSchema,
  ChangePasswordRequestSchema,
  RefreshTokenRequestSchema,
  LogoutRequestSchema,
  createSuccessResponse,
  createErrorResponse
} from "@nijakavach/contracts";
import {
  hashPassword,
  verifyPassword,
  generateJwt,
  validateInternalServiceKey,
  generateSecureToken,
  hashToken
} from "@nijakavach/security";
import {
  UserRole,
  AccountStatus,
  SecurityEventType
} from "@nijakavach/shared-types";
import { InMemoryEventBus, EventTypes } from "@nijakavach/event-contracts";

import {
  AccountRecord,
  SessionRecord,
  VerificationTokenRecord,
  PasswordResetTokenRecord,
  SecurityEventRecord,
  OutboxRecord,
  IdentityRepositoryBundle
} from "./repositories/interfaces";
import {
  PostgresAccountRepository,
  PostgresSessionRepository,
  PostgresVerificationTokenRepository,
  PostgresPasswordResetRepository,
  PostgresSecurityEventRepository,
  PostgresOutboxRepository
} from "./repositories/postgres-repositories";
import {
  MemoryAccountRepository,
  MemorySessionRepository,
  MemoryVerificationTokenRepository,
  MemoryPasswordResetRepository,
  MemorySecurityEventRepository,
  MemoryOutboxRepository
} from "./repositories/memory-repositories";
import {
  createDatabasePool,
  checkDatabaseHealth,
  withTransaction,
  closeDatabasePool
} from "./db/pool";
import { IdentityMigrator } from "./db/migrator";

export {
  AccountRecord,
  SessionRecord,
  VerificationTokenRecord,
  PasswordResetTokenRecord,
  SecurityEventRecord,
  OutboxRecord,
  IdentityRepositoryBundle
};

/**
 * Development-Only Email Delivery Adapter.
 * Does not implement fake delivery providers; stores outbound messages in-memory for testing
 * and inspection without ever leaking tokens to production log streams.
 */
export class DevEmailDeliveryAdapter {
  public outboundMessages: Array<{
    type: "EMAIL_VERIFICATION" | "PASSWORD_RESET";
    recipientEmail: string;
    token: string;
    timestamp: string;
  }> = [];

  sendEmailVerification(recipientEmail: string, token: string): void {
    this.outboundMessages.push({
      type: "EMAIL_VERIFICATION",
      recipientEmail,
      token,
      timestamp: new Date().toISOString()
    });
  }

  sendPasswordReset(recipientEmail: string, token: string): void {
    this.outboundMessages.push({
      type: "PASSWORD_RESET",
      recipientEmail,
      token,
      timestamp: new Date().toISOString()
    });
  }

  getLatestTokenFor(email: string, type: "EMAIL_VERIFICATION" | "PASSWORD_RESET"): string | undefined {
    const matching = this.outboundMessages.filter(
      m => m.recipientEmail.toLowerCase() === email.toLowerCase() && m.type === type
    );
    return matching[matching.length - 1]?.token;
  }

  clear(): void {
    this.outboundMessages = [];
  }
}

export interface IdentityServerOptions {
  port?: number;
  jwtSecret?: string;
  internalApiKey?: string;
  eventBus?: InMemoryEventBus;
  dbPool?: Pool;
  usePostgres?: boolean;
  repositories?: IdentityRepositoryBundle;
}

export function createIdentityServer(options?: IdentityServerOptions): {
  server: http.Server;
  healthChecker: HealthChecker;
  dbPool?: Pool;
  repos: IdentityRepositoryBundle;
  migrator?: IdentityMigrator;
  accounts: Map<string, AccountRecord>;
  sessions: Map<string, SessionRecord>;
  emailVerifications: Map<string, VerificationTokenRecord>;
  passwordResets: Map<string, PasswordResetTokenRecord>;
  securityEvents: SecurityEventRecord[];
  devEmailAdapter: DevEmailDeliveryAdapter;
  eventBus: InMemoryEventBus;
  close: () => Promise<void>;
} {
  const env = validateEnv(BaseEnvSchema);
  const jwtSecret = options?.jwtSecret || env.JWT_SECRET;
  const internalApiKey = options?.internalApiKey || env.INTERNAL_SERVICE_API_KEY;
  const logger = createLogger("identity-service", env.LOG_LEVEL);
  const healthChecker = new HealthChecker("identity-service");
  const eventBus = options?.eventBus || new InMemoryEventBus();
  const devEmailAdapter = new DevEmailDeliveryAdapter();

  let dbPool: Pool | undefined = options?.dbPool;
  let migrator: IdentityMigrator | undefined;
  let repos: IdentityRepositoryBundle;

  const memoryAccountRepo = new MemoryAccountRepository();
  const memorySessionRepo = new MemorySessionRepository();
  const memoryVerificationRepo = new MemoryVerificationTokenRepository();
  const memoryResetRepo = new MemoryPasswordResetRepository();
  const memorySecurityRepo = new MemorySecurityEventRepository();
  const memoryOutboxRepo = new MemoryOutboxRepository();

  const isProduction = process.env.NODE_ENV === "production";
  const shouldTryPostgres = options?.usePostgres ?? (process.env.USE_POSTGRES === "true" || isProduction);

  if (options?.repositories) {
    repos = options.repositories;
  } else if (shouldTryPostgres) {
    try {
      if (!dbPool) {
        dbPool = createDatabasePool();
      }
      migrator = new IdentityMigrator(dbPool);
      repos = {
        accounts: new PostgresAccountRepository(dbPool),
        sessions: new PostgresSessionRepository(dbPool),
        emailVerifications: new PostgresVerificationTokenRepository(dbPool),
        passwordResets: new PostgresPasswordResetRepository(dbPool),
        securityEvents: new PostgresSecurityEventRepository(dbPool),
        outbox: new PostgresOutboxRepository(dbPool)
      };
    } catch (err: any) {
      if (isProduction) {
        logger.error("FATAL: Failed to initialize PostgreSQL pool in production", { error: err.message });
        throw err;
      }
      logger.warn("PostgreSQL unavailable; falling back to in-memory repositories in non-production", { error: err.message });
      repos = {
        accounts: memoryAccountRepo,
        sessions: memorySessionRepo,
        emailVerifications: memoryVerificationRepo,
        passwordResets: memoryResetRepo,
        securityEvents: memorySecurityRepo,
        outbox: memoryOutboxRepo
      };
    }
  } else {
    repos = {
      accounts: memoryAccountRepo,
      sessions: memorySessionRepo,
      emailVerifications: memoryVerificationRepo,
      passwordResets: memoryResetRepo,
      securityEvents: memorySecurityRepo,
      outbox: memoryOutboxRepo
    };
  }

  // Register Health Component Checks
  if (dbPool) {
    healthChecker.registerComponentCheck("identity_database_pool", async () => {
      const health = await checkDatabaseHealth(dbPool!);
      return {
        status: health.isHealthy ? "UP" : "DOWN",
        message: health.isHealthy
          ? `PostgreSQL identity pool connected (${health.latencyMs}ms)`
          : `PostgreSQL connection error: ${health.error}`
      };
    });
  } else {
    healthChecker.registerComponentCheck("identity_db_schema", async () => ({
      status: isProduction ? "DOWN" : "UP",
      message: isProduction
        ? "Production database unconfigured"
        : "Schema 'identity' active in memory (development mode)"
    }));
  }

  const server = http.createServer(async (req, res) => {
    const correlationId = (req.headers["x-correlation-id"] as string) || generateCorrelationId();
    res.setHeader("Content-Type", "application/json");
    res.setHeader("X-Correlation-Id", correlationId);

    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    const clientIp = (req.headers["x-forwarded-for"] as string) || req.socket.remoteAddress || "127.0.0.1";
    const userAgent = req.headers["user-agent"] || "unknown";

    const sendJson = (statusCode: number, payload: unknown) => {
      res.writeHead(statusCode);
      res.end(JSON.stringify(payload));
    };

    const sendError = (statusCode: number, code: string, message: string, details?: unknown) => {
      sendJson(statusCode, createErrorResponse(code, message, correlationId, details));
    };

    // Public Probes
    if (url.pathname === "/health") {
      sendJson(200, healthChecker.executeLiveness());
      return;
    }

    if (url.pathname === "/ready") {
      const ready = await healthChecker.executeReadiness();
      sendJson(ready.status === "DOWN" ? 503 : 200, ready);
      return;
    }

    // Direct Access Prevention: Verify Internal Service Key
    const providedKey = req.headers["x-internal-service-key"] as string | undefined;
    if (!validateInternalServiceKey(providedKey, internalApiKey)) {
      sendError(403, "FORBIDDEN", "Direct service access prohibited; requests must route through API Gateway.");
      return;
    }

    // Helper: Parse JSON Body
    const parseBody = async (): Promise<unknown> => {
      return new Promise((resolve, reject) => {
        let body = "";
        req.on("data", chunk => {
          body += chunk;
        });
        req.on("end", () => {
          try {
            resolve(body ? JSON.parse(body) : {});
          } catch (err) {
            reject(err);
          }
        });
      });
    };

    // =========================================================================
    // A. REGISTRATION: POST /v1/identity/register
    // =========================================================================
    if (req.method === "POST" && url.pathname === "/v1/identity/register") {
      try {
        const raw = await parseBody();
        const body = RegisterRequestSchema.parse(raw);
        const normalizedEmail = body.email.toLowerCase().trim();

        const existing = await repos.accounts.findByEmail(normalizedEmail);
        if (existing) {
          sendError(409, "EMAIL_EXISTS", "An account with this email address already exists.");
          return;
        }

        const passwordHash = await hashPassword(body.password);
        const id = crypto.randomUUID();
        const now = new Date().toISOString();

        const accountToCreate = {
          id,
          email: normalizedEmail,
          fullName: body.fullName.trim(),
          roles: [UserRole.USER],
          status: AccountStatus.PENDING_VERIFICATION,
          emailVerified: false
        };

        const rawToken = generateSecureToken(32);
        const tokenHash = hashToken(rawToken);
        const verificationRecord = {
          id: crypto.randomUUID(),
          accountId: id,
          tokenHash,
          expiresAt: new Date(Date.now() + 24 * 3600 * 1000).toISOString()
        };

        const rawRefreshToken = `rf_${generateSecureToken(32)}`;
        const sessionTokenHash = hashToken(rawRefreshToken);
        const sessionToCreate = {
          id: crypto.randomUUID(),
          accountId: id,
          sessionTokenHash,
          ipAddress: clientIp,
          userAgent,
          expiresAt: new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString()
        };

        const securityEventToCreate = {
          id: crypto.randomUUID(),
          accountId: id,
          eventType: SecurityEventType.LOGIN_SUCCESS,
          ipAddress: clientIp,
          userAgent,
          metadata: { action: "ACCOUNT_REGISTERED", email: normalizedEmail }
        };

        const outboxRecord = {
          id: crypto.randomUUID(),
          aggregateType: "Account",
          aggregateId: id,
          eventType: EventTypes.USER_REGISTERED,
          eventVersion: "1.0.0",
          payload: { userId: id, email: normalizedEmail, registeredAt: now },
          metadata: { correlationId, timestamp: now },
          status: "PENDING" as const,
          retryCount: 0
        };

        let createdAccount: AccountRecord;
        if (dbPool) {
          createdAccount = await withTransaction(dbPool, async (client) => {
            const acc = await repos.accounts.create(accountToCreate, passwordHash, client);
            await repos.emailVerifications.create(verificationRecord, client);
            await repos.sessions.create(sessionToCreate, client);
            await repos.securityEvents.record(securityEventToCreate, client);
            await repos.outbox.create(outboxRecord, client);
            return acc;
          });
        } else {
          createdAccount = await repos.accounts.create(accountToCreate, passwordHash);
          await repos.emailVerifications.create(verificationRecord);
          await repos.sessions.create(sessionToCreate);
          await repos.securityEvents.record(securityEventToCreate);
          await repos.outbox.create(outboxRecord);
        }

        // Deliver via development delivery adapter
        devEmailAdapter.sendEmailVerification(normalizedEmail, rawToken);

        // Publish event to event bus
        await eventBus.publish(
          EventTypes.USER_REGISTERED,
          { userId: id, email: normalizedEmail, registeredAt: now },
          correlationId,
          "urn:nijakavach:service:identity"
        );

        // Issue access token
        const accessToken = generateJwt(
          { sub: id, email: normalizedEmail, roles: createdAccount.roles },
          jwtSecret,
          900
        );

        logger.info("New account registered successfully", { correlationId, userId: id });

        sendJson(201, createSuccessResponse({
          accessToken,
          refreshToken: rawRefreshToken,
          expiresIn: 900,
          user: {
            id: createdAccount.id,
            email: createdAccount.email,
            fullName: createdAccount.fullName,
            roles: createdAccount.roles,
            emailVerified: createdAccount.emailVerified
          }
        }, correlationId));
        return;
      } catch (err: any) {
        sendError(400, "VALIDATION_ERROR", err.message || "Invalid registration payload");
        return;
      }
    }

    // =========================================================================
    // B. EMAIL VERIFICATION: POST /v1/identity/verify-email
    // =========================================================================
    if (req.method === "POST" && url.pathname === "/v1/identity/verify-email") {
      try {
        const raw = await parseBody();
        const body = VerifyEmailRequestSchema.parse(raw);
        const tokenHash = hashToken(body.token);

        const verification = await repos.emailVerifications.findByTokenHash(tokenHash);
        if (!verification) {
          sendError(400, "INVALID_TOKEN", "Verification token is invalid or has expired.");
          return;
        }

        if (verification.consumedAt) {
          sendError(400, "TOKEN_ALREADY_USED", "Verification token has already been consumed.");
          return;
        }

        if (new Date(verification.expiresAt).getTime() < Date.now()) {
          sendError(400, "TOKEN_EXPIRED", "Verification token has expired. Please request a new verification email.");
          return;
        }

        const now = new Date().toISOString();
        const securityEventToCreate = {
          id: crypto.randomUUID(),
          accountId: verification.accountId,
          eventType: SecurityEventType.EMAIL_VERIFIED,
          ipAddress: clientIp,
          userAgent,
          metadata: { tokenHash }
        };

        if (dbPool) {
          await withTransaction(dbPool, async (client) => {
            await repos.emailVerifications.consume(tokenHash, now, client);
            await repos.accounts.verifyEmail(verification.accountId, now, client);
            await repos.accounts.updateStatus(verification.accountId, AccountStatus.ACTIVE, client);
            await repos.securityEvents.record(securityEventToCreate, client);
          });
        } else {
          await repos.emailVerifications.consume(tokenHash, now);
          await repos.accounts.verifyEmail(verification.accountId, now);
          await repos.accounts.updateStatus(verification.accountId, AccountStatus.ACTIVE);
          await repos.securityEvents.record(securityEventToCreate);
        }

        const account = await repos.accounts.findById(verification.accountId);
        if (account) {
          await eventBus.publish(
            EventTypes.EMAIL_VERIFIED,
            { userId: account.id, email: account.email, verifiedAt: now },
            correlationId,
            "urn:nijakavach:service:identity"
          );
        }

        logger.info("Email verified successfully", { correlationId, accountId: verification.accountId });

        sendJson(200, createSuccessResponse({
          message: "Email address verified successfully.",
          verifiedAt: now
        }, correlationId));
        return;
      } catch (err: any) {
        sendError(400, "VALIDATION_ERROR", err.message || "Invalid verification request");
        return;
      }
    }

    // =========================================================================
    // C. LOGIN: POST /v1/identity/login
    // =========================================================================
    if (req.method === "POST" && url.pathname === "/v1/identity/login") {
      try {
        const raw = await parseBody();
        const body = LoginRequestSchema.parse(raw);
        const normalizedEmail = body.email.toLowerCase().trim();

        const account = await repos.accounts.findByEmail(normalizedEmail);
        const isValidPassword = account ? await verifyPassword(body.password, account.passwordHash) : false;

        if (!account || !isValidPassword) {
          await repos.securityEvents.record({
            id: crypto.randomUUID(),
            accountId: account ? account.id : null,
            eventType: SecurityEventType.LOGIN_FAILED,
            ipAddress: clientIp,
            userAgent,
            metadata: { attemptedEmail: normalizedEmail }
          });
          sendError(401, "INVALID_CREDENTIALS", "Invalid email or password.");
          return;
        }

        if (account.status === AccountStatus.SUSPENDED) {
          sendError(403, "ACCOUNT_SUSPENDED", "This account has been suspended. Please contact support.");
          return;
        }

        if (account.status === AccountStatus.DELETED) {
          sendError(403, "ACCOUNT_DELETED", "This account has been closed.");
          return;
        }

        const accessToken = generateJwt(
          { sub: account.id, email: account.email, roles: account.roles },
          jwtSecret,
          900
        );

        const rawRefreshToken = `rf_${generateSecureToken(32)}`;
        const sessionTokenHash = hashToken(rawRefreshToken);
        const sessionToCreate = {
          id: crypto.randomUUID(),
          accountId: account.id,
          sessionTokenHash,
          ipAddress: clientIp,
          userAgent,
          expiresAt: new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString()
        };

        const secEvent = {
          id: crypto.randomUUID(),
          accountId: account.id,
          eventType: SecurityEventType.LOGIN_SUCCESS,
          ipAddress: clientIp,
          userAgent,
          metadata: { sessionId: sessionToCreate.id }
        };

        if (dbPool) {
          await withTransaction(dbPool, async (client) => {
            await repos.sessions.create(sessionToCreate, client);
            await repos.securityEvents.record(secEvent, client);
          });
        } else {
          await repos.sessions.create(sessionToCreate);
          await repos.securityEvents.record(secEvent);
        }

        logger.info("User authenticated successfully", { correlationId, userId: account.id });

        sendJson(200, createSuccessResponse({
          accessToken,
          refreshToken: rawRefreshToken,
          expiresIn: 900,
          user: {
            id: account.id,
            email: account.email,
            fullName: account.fullName,
            roles: account.roles,
            emailVerified: account.emailVerified
          }
        }, correlationId));
        return;
      } catch (err: any) {
        sendError(400, "VALIDATION_ERROR", err.message || "Invalid login payload");
        return;
      }
    }

    // =========================================================================
    // D. REFRESH TOKEN ROTATION: POST /v1/identity/refresh-token
    // =========================================================================
    if (req.method === "POST" && url.pathname === "/v1/identity/refresh-token") {
      try {
        const raw = await parseBody();
        const body = RefreshTokenRequestSchema.parse(raw);
        const tokenHash = hashToken(body.refreshToken);

        const session = await repos.sessions.findByTokenHash(tokenHash);
        if (!session) {
          sendError(401, "INVALID_SESSION", "Invalid or revoked refresh token.");
          return;
        }

        const now = new Date().toISOString();

        if (session.revokedAt) {
          // Token reuse detected! Revoke all sessions for this account as security defense
          await repos.sessions.revokeAllForAccount(session.accountId, now);
          await repos.securityEvents.record({
            id: crypto.randomUUID(),
            accountId: session.accountId,
            eventType: SecurityEventType.SESSION_REVOKED,
            ipAddress: clientIp,
            userAgent,
            metadata: { reason: "REFRESH_TOKEN_REUSE_DETECTED" }
          });
          sendError(401, "TOKEN_REUSE_DETECTED", "Refresh token reuse detected. All active sessions have been invalidated.");
          return;
        }

        if (new Date(session.expiresAt).getTime() < Date.now()) {
          await repos.sessions.revoke(tokenHash, now);
          sendError(401, "SESSION_EXPIRED", "Session expired. Please log in again.");
          return;
        }

        const account = await repos.accounts.findById(session.accountId);
        if (!account || account.status === AccountStatus.SUSPENDED || account.status === AccountStatus.DELETED) {
          await repos.sessions.revoke(tokenHash, now);
          sendError(403, "ACCOUNT_INACTIVE", "Account is not active.");
          return;
        }

        // Issue new token pair
        const newAccessToken = generateJwt(
          { sub: account.id, email: account.email, roles: account.roles },
          jwtSecret,
          900
        );

        const newRawRefreshToken = `rf_${generateSecureToken(32)}`;
        const newSessionTokenHash = hashToken(newRawRefreshToken);
        const newSession = {
          id: crypto.randomUUID(),
          accountId: account.id,
          sessionTokenHash: newSessionTokenHash,
          ipAddress: clientIp,
          userAgent,
          expiresAt: new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString()
        };

        if (dbPool) {
          await withTransaction(dbPool, async (client) => {
            await repos.sessions.revoke(tokenHash, now, client);
            await repos.sessions.create(newSession, client);
          });
        } else {
          await repos.sessions.revoke(tokenHash, now);
          await repos.sessions.create(newSession);
        }

        sendJson(200, createSuccessResponse({
          accessToken: newAccessToken,
          refreshToken: newRawRefreshToken,
          expiresIn: 900
        }, correlationId));
        return;
      } catch (err: any) {
        sendError(400, "VALIDATION_ERROR", err.message || "Invalid refresh token request");
        return;
      }
    }

    // =========================================================================
    // E. LOGOUT: POST /v1/identity/logout
    // =========================================================================
    if (req.method === "POST" && url.pathname === "/v1/identity/logout") {
      try {
        const raw = await parseBody();
        const body = LogoutRequestSchema.parse(raw);

        if (body.refreshToken) {
          const tokenHash = hashToken(body.refreshToken);
          const session = await repos.sessions.findByTokenHash(tokenHash);
          if (session && !session.revokedAt) {
            const now = new Date().toISOString();
            await repos.sessions.revoke(tokenHash, now);
            await repos.securityEvents.record({
              id: crypto.randomUUID(),
              accountId: session.accountId,
              eventType: SecurityEventType.SESSION_REVOKED,
              ipAddress: clientIp,
              userAgent,
              metadata: { reason: "USER_LOGOUT" }
            });
          }
        }

        sendJson(200, createSuccessResponse({
          message: "Logged out successfully."
        }, correlationId));
        return;
      } catch (err: any) {
        sendError(400, "VALIDATION_ERROR", err.message || "Invalid logout request");
        return;
      }
    }

    // =========================================================================
    // F. FORGOT PASSWORD: POST /v1/identity/forgot-password
    // =========================================================================
    if (req.method === "POST" && url.pathname === "/v1/identity/forgot-password") {
      try {
        const raw = await parseBody();
        const body = ForgotPasswordRequestSchema.parse(raw);
        const normalizedEmail = body.email.toLowerCase().trim();

        const account = await repos.accounts.findByEmail(normalizedEmail);
        if (account && account.status !== AccountStatus.DELETED) {
          const rawResetToken = generateSecureToken(32);
          const tokenHash = hashToken(rawResetToken);
          const resetRecord = {
            id: crypto.randomUUID(),
            accountId: account.id,
            tokenHash,
            expiresAt: new Date(Date.now() + 3600 * 1000).toISOString()
          };

          const secEvent = {
            id: crypto.randomUUID(),
            accountId: account.id,
            eventType: SecurityEventType.PASSWORD_RESET_REQUESTED,
            ipAddress: clientIp,
            userAgent,
            metadata: {}
          };

          if (dbPool) {
            await withTransaction(dbPool, async (client) => {
              await repos.passwordResets.create(resetRecord, client);
              await repos.securityEvents.record(secEvent, client);
            });
          } else {
            await repos.passwordResets.create(resetRecord);
            await repos.securityEvents.record(secEvent);
          }

          devEmailAdapter.sendPasswordReset(account.email, rawResetToken);
        }

        // Generic response to prevent user enumeration
        sendJson(200, createSuccessResponse({
          message: "If an account exists with this email address, password reset instructions have been sent."
        }, correlationId));
        return;
      } catch (err: any) {
        sendError(400, "VALIDATION_ERROR", err.message || "Invalid forgot password request");
        return;
      }
    }

    // =========================================================================
    // G. RESET PASSWORD: POST /v1/identity/reset-password
    // =========================================================================
    if (req.method === "POST" && url.pathname === "/v1/identity/reset-password") {
      try {
        const raw = await parseBody();
        const body = ResetPasswordRequestSchema.parse(raw);
        const tokenHash = hashToken(body.token);

        const resetRecord = await repos.passwordResets.findByTokenHash(tokenHash);
        if (!resetRecord) {
          sendError(400, "INVALID_TOKEN", "Password reset token is invalid or has expired.");
          return;
        }

        if (resetRecord.consumedAt) {
          sendError(400, "TOKEN_ALREADY_USED", "Password reset token has already been consumed.");
          return;
        }

        if (new Date(resetRecord.expiresAt).getTime() < Date.now()) {
          sendError(400, "TOKEN_EXPIRED", "Password reset token has expired.");
          return;
        }

        const account = await repos.accounts.findById(resetRecord.accountId);
        if (!account) {
          sendError(400, "ACCOUNT_NOT_FOUND", "Account no longer exists.");
          return;
        }

        const now = new Date().toISOString();
        const newPasswordHash = await hashPassword(body.newPassword);

        const secEvent = {
          id: crypto.randomUUID(),
          accountId: account.id,
          eventType: SecurityEventType.PASSWORD_RESET_COMPLETED,
          ipAddress: clientIp,
          userAgent,
          metadata: {}
        };

        if (dbPool) {
          await withTransaction(dbPool, async (client) => {
            await repos.passwordResets.consume(tokenHash, now, client);
            await repos.accounts.updatePassword(account.id, newPasswordHash, client);
            await repos.sessions.revokeAllForAccount(account.id, now, client);
            await repos.securityEvents.record(secEvent, client);
          });
        } else {
          await repos.passwordResets.consume(tokenHash, now);
          await repos.accounts.updatePassword(account.id, newPasswordHash);
          await repos.sessions.revokeAllForAccount(account.id, now);
          await repos.securityEvents.record(secEvent);
        }

        logger.info("Password reset completed successfully", { correlationId, accountId: account.id });

        sendJson(200, createSuccessResponse({
          message: "Password has been successfully updated. All active sessions have been invalidated."
        }, correlationId));
        return;
      } catch (err: any) {
        sendError(400, "VALIDATION_ERROR", err.message || "Invalid reset password request");
        return;
      }
    }

    // =========================================================================
    // H. CHANGE PASSWORD: POST /v1/identity/change-password
    // =========================================================================
    if (req.method === "POST" && url.pathname === "/v1/identity/change-password") {
      try {
        const userId = req.headers["x-user-id"] as string | undefined;
        if (!userId) {
          sendError(401, "UNAUTHORIZED", "Missing authenticated user context.");
          return;
        }

        const account = await repos.accounts.findById(userId);
        if (!account) {
          sendError(404, "ACCOUNT_NOT_FOUND", "Account not found.");
          return;
        }

        const raw = await parseBody();
        const body = ChangePasswordRequestSchema.parse(raw);

        const isCurrentValid = await verifyPassword(body.currentPassword, account.passwordHash);
        if (!isCurrentValid) {
          sendError(400, "INCORRECT_PASSWORD", "Current password does not match.");
          return;
        }

        const now = new Date().toISOString();
        const newPasswordHash = await hashPassword(body.newPassword);

        const secEvent = {
          id: crypto.randomUUID(),
          accountId: account.id,
          eventType: SecurityEventType.PASSWORD_CHANGED,
          ipAddress: clientIp,
          userAgent,
          metadata: {}
        };

        if (dbPool) {
          await withTransaction(dbPool, async (client) => {
            await repos.accounts.updatePassword(account.id, newPasswordHash, client);
            await repos.sessions.revokeAllForAccount(account.id, now, client);
            await repos.securityEvents.record(secEvent, client);
          });
        } else {
          await repos.accounts.updatePassword(account.id, newPasswordHash);
          await repos.sessions.revokeAllForAccount(account.id, now);
          await repos.securityEvents.record(secEvent);
        }

        logger.info("User changed password", { correlationId, userId: account.id });

        sendJson(200, createSuccessResponse({
          message: "Password changed successfully. Active sessions have been revoked."
        }, correlationId));
        return;
      } catch (err: any) {
        sendError(400, "VALIDATION_ERROR", err.message || "Invalid change password request");
        return;
      }
    }

    // =========================================================================
    // I. SECURITY AUDIT LOGS: GET /v1/identity/security-events
    // =========================================================================
    if (req.method === "GET" && url.pathname === "/v1/identity/security-events") {
      const userId = req.headers["x-user-id"] as string | undefined;
      let events: SecurityEventRecord[];
      if (userId) {
        events = await repos.securityEvents.listByAccountId(userId);
      } else {
        events = await repos.securityEvents.listByAccountId("", 100);
      }

      sendJson(200, createSuccessResponse(events, correlationId));
      return;
    }

    sendError(404, "NOT_FOUND", "Endpoint not found");
  });

  const close = async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (dbPool) {
      await closeDatabasePool(dbPool);
    }
  };

  return {
    server,
    healthChecker,
    dbPool,
    repos,
    migrator,
    accounts: (repos.accounts as any).accounts || new Map(),
    sessions: (repos.sessions as any).sessions || new Map(),
    emailVerifications: (repos.emailVerifications as any).tokens || new Map(),
    passwordResets: (repos.passwordResets as any).resets || new Map(),
    securityEvents: (repos.securityEvents as any).events || [],
    devEmailAdapter,
    eventBus,
    close
  };
}

if (require.main === module) {
  const env = validateEnv(BaseEnvSchema);
  const logger = createLogger("identity-service", env.LOG_LEVEL);
  const { server } = createIdentityServer({
    usePostgres: process.env.USE_POSTGRES === "true"
  });
  const PORT = 4001;

  server.listen(PORT, () => {
    logger.info(`NIJAKAVACH Identity Service listening on port ${PORT}`);
  });

  process.on("SIGTERM", () => server.close(() => process.exit(0)));
  process.on("SIGINT", () => server.close(() => process.exit(0)));
}
