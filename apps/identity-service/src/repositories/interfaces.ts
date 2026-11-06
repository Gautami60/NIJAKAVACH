import { PoolClient } from "pg";
import { UserRole, AccountStatus, SecurityEventType } from "@nijakavach/shared-types";

export interface AccountRecord {
  id: string;
  email: string;
  passwordHash: string;
  fullName: string;
  roles: UserRole[];
  status: AccountStatus;
  emailVerified: boolean;
  emailVerifiedAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface SessionRecord {
  id: string;
  accountId: string;
  sessionTokenHash: string;
  ipAddress: string;
  userAgent: string;
  expiresAt: string;
  revokedAt?: string;
  createdAt: string;
}

export interface VerificationTokenRecord {
  id: string;
  accountId: string;
  tokenHash: string;
  expiresAt: string;
  consumedAt?: string;
  createdAt: string;
}

export interface PasswordResetTokenRecord {
  id: string;
  accountId: string;
  tokenHash: string;
  expiresAt: string;
  consumedAt?: string;
  createdAt: string;
}

export interface SecurityEventRecord {
  id: string;
  accountId: string | null;
  eventType: SecurityEventType;
  ipAddress: string;
  userAgent: string;
  metadata: Record<string, unknown>;
  createdAt: string;
}

export interface OutboxRecord {
  id: string;
  aggregateType: string;
  aggregateId: string;
  eventType: string;
  eventVersion: string;
  payload: Record<string, unknown>;
  metadata: Record<string, unknown>;
  status: "PENDING" | "DISPATCHED" | "FAILED";
  retryCount: number;
  createdAt: string;
  dispatchedAt?: string;
}

export interface IAccountRepository {
  create(
    account: Omit<AccountRecord, "createdAt" | "updatedAt" | "passwordHash">,
    passwordHash: string,
    client?: PoolClient
  ): Promise<AccountRecord>;
  findByEmail(email: string, client?: PoolClient): Promise<AccountRecord | null>;
  findById(id: string, client?: PoolClient): Promise<AccountRecord | null>;
  updateStatus(id: string, status: AccountStatus, client?: PoolClient): Promise<void>;
  verifyEmail(id: string, verifiedAt: string, client?: PoolClient): Promise<void>;
  updatePassword(accountId: string, passwordHash: string, client?: PoolClient): Promise<void>;
}

export interface ISessionRepository {
  create(session: Omit<SessionRecord, "createdAt">, client?: PoolClient): Promise<SessionRecord>;
  findByTokenHash(tokenHash: string, client?: PoolClient): Promise<SessionRecord | null>;
  revoke(sessionTokenHash: string, revokedAt: string, client?: PoolClient): Promise<void>;
  revokeAllForAccount(accountId: string, revokedAt: string, client?: PoolClient): Promise<number>;
}

export interface IVerificationTokenRepository {
  create(record: Omit<VerificationTokenRecord, "createdAt">, client?: PoolClient): Promise<VerificationTokenRecord>;
  findByTokenHash(tokenHash: string, client?: PoolClient): Promise<VerificationTokenRecord | null>;
  consume(tokenHash: string, consumedAt: string, client?: PoolClient): Promise<void>;
}

export interface IPasswordResetRepository {
  create(record: Omit<PasswordResetTokenRecord, "createdAt">, client?: PoolClient): Promise<PasswordResetTokenRecord>;
  findByTokenHash(tokenHash: string, client?: PoolClient): Promise<PasswordResetTokenRecord | null>;
  consume(tokenHash: string, consumedAt: string, client?: PoolClient): Promise<void>;
}

export interface ISecurityEventRepository {
  record(event: Omit<SecurityEventRecord, "createdAt">, client?: PoolClient): Promise<SecurityEventRecord>;
  listByAccountId(accountId: string, limit?: number, client?: PoolClient): Promise<SecurityEventRecord[]>;
}

export interface IOutboxRepository {
  create(record: Omit<OutboxRecord, "createdAt">, client?: PoolClient): Promise<OutboxRecord>;
  findPending(limit?: number, client?: PoolClient): Promise<OutboxRecord[]>;
}

export interface IdentityRepositoryBundle {
  accounts: IAccountRepository;
  sessions: ISessionRepository;
  emailVerifications: IVerificationTokenRepository;
  passwordResets: IPasswordResetRepository;
  securityEvents: ISecurityEventRepository;
  outbox: IOutboxRepository;
}
