import { Pool, PoolClient } from "pg";
import { UserRole, AccountStatus, SecurityEventType } from "@nijakavach/shared-types";
import {
  AccountRecord,
  SessionRecord,
  VerificationTokenRecord,
  PasswordResetTokenRecord,
  SecurityEventRecord,
  OutboxRecord,
  IAccountRepository,
  ISessionRepository,
  IVerificationTokenRepository,
  IPasswordResetRepository,
  ISecurityEventRepository,
  IOutboxRepository
} from "./interfaces";

export class PostgresAccountRepository implements IAccountRepository {
  constructor(private pool: Pool) {}

  private getExecutor(client?: PoolClient) {
    return client || this.pool;
  }

  async create(
    account: Omit<AccountRecord, "createdAt" | "updatedAt" | "passwordHash">,
    passwordHash: string,
    client?: PoolClient
  ): Promise<AccountRecord> {
    const exec = this.getExecutor(client);
    const now = new Date().toISOString();

    const accountRes = await exec.query(
      `INSERT INTO identity.accounts (id, email, email_verified, status, full_name, roles, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING id, email, email_verified, status, full_name, roles, created_at, updated_at;`,
      [
        account.id,
        account.email.toLowerCase(),
        account.emailVerified,
        account.status,
        account.fullName,
        account.roles,
        now,
        now
      ]
    );

    await exec.query(
      `INSERT INTO identity.credentials (account_id, password_hash, password_version, created_at, updated_at)
       VALUES ($1, $2, 1, $3, $4);`,
      [account.id, passwordHash, now, now]
    );

    const row = accountRes.rows[0];
    return {
      id: row.id,
      email: row.email,
      passwordHash,
      fullName: row.full_name || account.fullName,
      roles: (row.roles as UserRole[]) || account.roles,
      status: row.status as AccountStatus,
      emailVerified: row.email_verified,
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString()
    };
  }

  async findByEmail(email: string, client?: PoolClient): Promise<AccountRecord | null> {
    const exec = this.getExecutor(client);
    const res = await exec.query(
      `SELECT a.id, a.email, a.email_verified, a.status, a.full_name, a.roles, a.created_at, a.updated_at,
              c.password_hash
       FROM identity.accounts a
       LEFT JOIN identity.credentials c ON a.id = c.account_id
       WHERE LOWER(a.email) = LOWER($1)
       LIMIT 1;`,
      [email]
    );

    if (res.rows.length === 0) return null;
    const row = res.rows[0];
    return {
      id: row.id,
      email: row.email,
      passwordHash: row.password_hash || "",
      fullName: row.full_name || "",
      roles: (row.roles as UserRole[]) || [UserRole.USER],
      status: row.status as AccountStatus,
      emailVerified: row.email_verified,
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString()
    };
  }

  async findById(id: string, client?: PoolClient): Promise<AccountRecord | null> {
    const exec = this.getExecutor(client);
    const res = await exec.query(
      `SELECT a.id, a.email, a.email_verified, a.status, a.full_name, a.roles, a.created_at, a.updated_at,
              c.password_hash
       FROM identity.accounts a
       LEFT JOIN identity.credentials c ON a.id = c.account_id
       WHERE a.id = $1
       LIMIT 1;`,
      [id]
    );

    if (res.rows.length === 0) return null;
    const row = res.rows[0];
    return {
      id: row.id,
      email: row.email,
      passwordHash: row.password_hash || "",
      fullName: row.full_name || "",
      roles: (row.roles as UserRole[]) || [UserRole.USER],
      status: row.status as AccountStatus,
      emailVerified: row.email_verified,
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString()
    };
  }

  async updateStatus(id: string, status: AccountStatus, client?: PoolClient): Promise<void> {
    const exec = this.getExecutor(client);
    await exec.query(
      `UPDATE identity.accounts
       SET status = $2, updated_at = NOW()
       WHERE id = $1;`,
      [id, status]
    );
  }

  async verifyEmail(id: string, verifiedAt: string, client?: PoolClient): Promise<void> {
    const exec = this.getExecutor(client);
    await exec.query(
      `UPDATE identity.accounts
       SET email_verified = TRUE, updated_at = $2
       WHERE id = $1;`,
      [id, verifiedAt]
    );
  }

  async updatePassword(accountId: string, passwordHash: string, client?: PoolClient): Promise<void> {
    const exec = this.getExecutor(client);
    await exec.query(
      `UPDATE identity.credentials
       SET password_hash = $2, password_version = password_version + 1, updated_at = NOW()
       WHERE account_id = $1;`,
      [accountId, passwordHash]
    );
  }
}

export class PostgresSessionRepository implements ISessionRepository {
  constructor(private pool: Pool) {}

  private getExecutor(client?: PoolClient) {
    return client || this.pool;
  }

  async create(session: Omit<SessionRecord, "createdAt">, client?: PoolClient): Promise<SessionRecord> {
    const exec = this.getExecutor(client);
    const now = new Date().toISOString();
    const res = await exec.query(
      `INSERT INTO identity.sessions (id, account_id, session_token_hash, ip_address, user_agent, expires_at, revoked_at, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING id, account_id, session_token_hash, ip_address, user_agent, expires_at, revoked_at, created_at;`,
      [
        session.id,
        session.accountId,
        session.sessionTokenHash,
        session.ipAddress,
        session.userAgent,
        session.expiresAt,
        session.revokedAt || null,
        now
      ]
    );

    const row = res.rows[0];
    return {
      id: row.id,
      accountId: row.account_id,
      sessionTokenHash: row.session_token_hash,
      ipAddress: row.ip_address,
      userAgent: row.user_agent,
      expiresAt: row.expires_at.toISOString(),
      revokedAt: row.revoked_at ? row.revoked_at.toISOString() : undefined,
      createdAt: row.created_at.toISOString()
    };
  }

  async findByTokenHash(tokenHash: string, client?: PoolClient): Promise<SessionRecord | null> {
    const exec = this.getExecutor(client);
    const res = await exec.query(
      `SELECT id, account_id, session_token_hash, ip_address, user_agent, expires_at, revoked_at, created_at
       FROM identity.sessions
       WHERE session_token_hash = $1
       LIMIT 1;`,
      [tokenHash]
    );

    if (res.rows.length === 0) return null;
    const row = res.rows[0];
    return {
      id: row.id,
      accountId: row.account_id,
      sessionTokenHash: row.session_token_hash,
      ipAddress: row.ip_address,
      userAgent: row.user_agent,
      expiresAt: row.expires_at.toISOString(),
      revokedAt: row.revoked_at ? row.revoked_at.toISOString() : undefined,
      createdAt: row.created_at.toISOString()
    };
  }

  async revoke(sessionTokenHash: string, revokedAt: string, client?: PoolClient): Promise<void> {
    const exec = this.getExecutor(client);
    await exec.query(
      `UPDATE identity.sessions
       SET revoked_at = $2
       WHERE session_token_hash = $1;`,
      [sessionTokenHash, revokedAt]
    );
  }

  async revokeAllForAccount(accountId: string, revokedAt: string, client?: PoolClient): Promise<number> {
    const exec = this.getExecutor(client);
    const res = await exec.query(
      `UPDATE identity.sessions
       SET revoked_at = $2
       WHERE account_id = $1 AND revoked_at IS NULL;`,
      [accountId, revokedAt]
    );
    return res.rowCount || 0;
  }
}

export class PostgresVerificationTokenRepository implements IVerificationTokenRepository {
  constructor(private pool: Pool) {}

  private getExecutor(client?: PoolClient) {
    return client || this.pool;
  }

  async create(record: Omit<VerificationTokenRecord, "createdAt">, client?: PoolClient): Promise<VerificationTokenRecord> {
    const exec = this.getExecutor(client);
    const now = new Date().toISOString();
    const res = await exec.query(
      `INSERT INTO identity.email_verifications (id, account_id, token_hash, expires_at, consumed_at, created_at)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id, account_id, token_hash, expires_at, consumed_at, created_at;`,
      [record.id, record.accountId, record.tokenHash, record.expiresAt, record.consumedAt || null, now]
    );

    const row = res.rows[0];
    return {
      id: row.id,
      accountId: row.account_id,
      tokenHash: row.token_hash,
      expiresAt: row.expires_at.toISOString(),
      consumedAt: row.consumed_at ? row.consumed_at.toISOString() : undefined,
      createdAt: row.created_at.toISOString()
    };
  }

  async findByTokenHash(tokenHash: string, client?: PoolClient): Promise<VerificationTokenRecord | null> {
    const exec = this.getExecutor(client);
    const res = await exec.query(
      `SELECT id, account_id, token_hash, expires_at, consumed_at, created_at
       FROM identity.email_verifications
       WHERE token_hash = $1
       LIMIT 1;`,
      [tokenHash]
    );

    if (res.rows.length === 0) return null;
    const row = res.rows[0];
    return {
      id: row.id,
      accountId: row.account_id,
      tokenHash: row.token_hash,
      expiresAt: row.expires_at.toISOString(),
      consumedAt: row.consumed_at ? row.consumed_at.toISOString() : undefined,
      createdAt: row.created_at.toISOString()
    };
  }

  async consume(tokenHash: string, consumedAt: string, client?: PoolClient): Promise<void> {
    const exec = this.getExecutor(client);
    await exec.query(
      `UPDATE identity.email_verifications
       SET consumed_at = $2
       WHERE token_hash = $1;`,
      [tokenHash, consumedAt]
    );
  }
}

export class PostgresPasswordResetRepository implements IPasswordResetRepository {
  constructor(private pool: Pool) {}

  private getExecutor(client?: PoolClient) {
    return client || this.pool;
  }

  async create(record: Omit<PasswordResetTokenRecord, "createdAt">, client?: PoolClient): Promise<PasswordResetTokenRecord> {
    const exec = this.getExecutor(client);
    const now = new Date().toISOString();
    const res = await exec.query(
      `INSERT INTO identity.password_resets (id, account_id, token_hash, expires_at, consumed_at, created_at)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id, account_id, token_hash, expires_at, consumed_at, created_at;`,
      [record.id, record.accountId, record.tokenHash, record.expiresAt, record.consumedAt || null, now]
    );

    const row = res.rows[0];
    return {
      id: row.id,
      accountId: row.account_id,
      tokenHash: row.token_hash,
      expiresAt: row.expires_at.toISOString(),
      consumedAt: row.consumed_at ? row.consumed_at.toISOString() : undefined,
      createdAt: row.created_at.toISOString()
    };
  }

  async findByTokenHash(tokenHash: string, client?: PoolClient): Promise<PasswordResetTokenRecord | null> {
    const exec = this.getExecutor(client);
    const res = await exec.query(
      `SELECT id, account_id, token_hash, expires_at, consumed_at, created_at
       FROM identity.password_resets
       WHERE token_hash = $1
       LIMIT 1;`,
      [tokenHash]
    );

    if (res.rows.length === 0) return null;
    const row = res.rows[0];
    return {
      id: row.id,
      accountId: row.account_id,
      tokenHash: row.token_hash,
      expiresAt: row.expires_at.toISOString(),
      consumedAt: row.consumed_at ? row.consumed_at.toISOString() : undefined,
      createdAt: row.created_at.toISOString()
    };
  }

  async consume(tokenHash: string, consumedAt: string, client?: PoolClient): Promise<void> {
    const exec = this.getExecutor(client);
    await exec.query(
      `UPDATE identity.password_resets
       SET consumed_at = $2
       WHERE token_hash = $1;`,
      [tokenHash, consumedAt]
    );
  }
}

export class PostgresSecurityEventRepository implements ISecurityEventRepository {
  constructor(private pool: Pool) {}

  private getExecutor(client?: PoolClient) {
    return client || this.pool;
  }

  async record(event: Omit<SecurityEventRecord, "createdAt">, client?: PoolClient): Promise<SecurityEventRecord> {
    const exec = this.getExecutor(client);
    const now = new Date().toISOString();
    const res = await exec.query(
      `INSERT INTO identity.security_events (id, account_id, event_type, ip_address, user_agent, metadata, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING id, account_id, event_type, ip_address, user_agent, metadata, created_at;`,
      [
        event.id,
        event.accountId || null,
        event.eventType,
        event.ipAddress,
        event.userAgent,
        JSON.stringify(event.metadata || {}),
        now
      ]
    );

    const row = res.rows[0];
    return {
      id: row.id,
      accountId: row.account_id,
      eventType: row.event_type as SecurityEventType,
      ipAddress: row.ip_address,
      userAgent: row.user_agent,
      metadata: typeof row.metadata === "string" ? JSON.parse(row.metadata) : row.metadata,
      createdAt: row.created_at.toISOString()
    };
  }

  async listByAccountId(accountId: string, limit = 50, client?: PoolClient): Promise<SecurityEventRecord[]> {
    const exec = this.getExecutor(client);
    const res = await exec.query(
      `SELECT id, account_id, event_type, ip_address, user_agent, metadata, created_at
       FROM identity.security_events
       WHERE account_id = $1
       ORDER BY created_at DESC
       LIMIT $2;`,
      [accountId, limit]
    );

    return res.rows.map((row) => ({
      id: row.id,
      accountId: row.account_id,
      eventType: row.event_type as SecurityEventType,
      ipAddress: row.ip_address,
      userAgent: row.user_agent,
      metadata: typeof row.metadata === "string" ? JSON.parse(row.metadata) : row.metadata,
      createdAt: row.created_at.toISOString()
    }));
  }
}

export class PostgresOutboxRepository implements IOutboxRepository {
  constructor(private pool: Pool) {}

  private getExecutor(client?: PoolClient) {
    return client || this.pool;
  }

  async create(record: Omit<OutboxRecord, "createdAt">, client?: PoolClient): Promise<OutboxRecord> {
    const exec = this.getExecutor(client);
    const now = new Date().toISOString();
    const res = await exec.query(
      `INSERT INTO identity.outbox_messages (id, aggregate_type, aggregate_id, event_type, event_version, payload, metadata, status, retry_count, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       RETURNING id, aggregate_type, aggregate_id, event_type, event_version, payload, metadata, status, retry_count, created_at, dispatched_at;`,
      [
        record.id,
        record.aggregateType,
        record.aggregateId,
        record.eventType,
        record.eventVersion,
        JSON.stringify(record.payload),
        JSON.stringify(record.metadata),
        record.status,
        record.retryCount,
        now
      ]
    );

    const row = res.rows[0];
    return {
      id: row.id,
      aggregateType: row.aggregate_type,
      aggregateId: row.aggregate_id,
      eventType: row.event_type,
      eventVersion: row.event_version,
      payload: typeof row.payload === "string" ? JSON.parse(row.payload) : row.payload,
      metadata: typeof row.metadata === "string" ? JSON.parse(row.metadata) : row.metadata,
      status: row.status,
      retryCount: row.retry_count,
      createdAt: row.created_at.toISOString(),
      dispatchedAt: row.dispatched_at ? row.dispatched_at.toISOString() : undefined
    };
  }

  async findPending(limit = 100, client?: PoolClient): Promise<OutboxRecord[]> {
    const exec = this.getExecutor(client);
    const res = await exec.query(
      `SELECT id, aggregate_type, aggregate_id, event_type, event_version, payload, metadata, status, retry_count, created_at, dispatched_at
       FROM identity.outbox_messages
       WHERE status = 'PENDING'
       ORDER BY created_at ASC
       LIMIT $1;`,
      [limit]
    );

    return res.rows.map((row) => ({
      id: row.id,
      aggregateType: row.aggregate_type,
      aggregateId: row.aggregate_id,
      eventType: row.event_type,
      eventVersion: row.event_version,
      payload: typeof row.payload === "string" ? JSON.parse(row.payload) : row.payload,
      metadata: typeof row.metadata === "string" ? JSON.parse(row.metadata) : row.metadata,
      status: row.status,
      retryCount: row.retry_count,
      createdAt: row.created_at.toISOString(),
      dispatchedAt: row.dispatched_at ? row.dispatched_at.toISOString() : undefined
    }));
  }
}
