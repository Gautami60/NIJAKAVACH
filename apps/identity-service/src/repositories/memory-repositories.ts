import { PoolClient } from "pg";
import { AccountStatus } from "@nijakavach/shared-types";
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

export class MemoryAccountRepository implements IAccountRepository {
  public accounts = new Map<string, AccountRecord>(); // key: id or email

  async create(
    account: Omit<AccountRecord, "createdAt" | "updatedAt" | "passwordHash">,
    passwordHash: string,
    _client?: PoolClient
  ): Promise<AccountRecord> {
    const now = new Date().toISOString();
    const record: AccountRecord = {
      ...account,
      passwordHash,
      createdAt: now,
      updatedAt: now
    };
    this.accounts.set(record.id, record);
    this.accounts.set(record.email.toLowerCase(), record);
    return record;
  }

  async findByEmail(email: string, _client?: PoolClient): Promise<AccountRecord | null> {
    return this.accounts.get(email.toLowerCase()) || null;
  }

  async findById(id: string, _client?: PoolClient): Promise<AccountRecord | null> {
    return this.accounts.get(id) || null;
  }

  async updateStatus(id: string, status: AccountStatus, _client?: PoolClient): Promise<void> {
    const acc = this.accounts.get(id);
    if (acc) {
      acc.status = status;
      acc.updatedAt = new Date().toISOString();
    }
  }

  async verifyEmail(id: string, verifiedAt: string, _client?: PoolClient): Promise<void> {
    const acc = this.accounts.get(id);
    if (acc) {
      acc.emailVerified = true;
      acc.emailVerifiedAt = verifiedAt;
      acc.updatedAt = verifiedAt;
    }
  }

  async updatePassword(accountId: string, passwordHash: string, _client?: PoolClient): Promise<void> {
    const acc = this.accounts.get(accountId);
    if (acc) {
      acc.passwordHash = passwordHash;
      acc.updatedAt = new Date().toISOString();
    }
  }
}

export class MemorySessionRepository implements ISessionRepository {
  public sessions = new Map<string, SessionRecord>(); // key: sessionTokenHash

  async create(session: Omit<SessionRecord, "createdAt">, _client?: PoolClient): Promise<SessionRecord> {
    const now = new Date().toISOString();
    const record: SessionRecord = {
      ...session,
      createdAt: now
    };
    this.sessions.set(session.sessionTokenHash, record);
    return record;
  }

  async findByTokenHash(tokenHash: string, _client?: PoolClient): Promise<SessionRecord | null> {
    return this.sessions.get(tokenHash) || null;
  }

  async revoke(sessionTokenHash: string, revokedAt: string, _client?: PoolClient): Promise<void> {
    const s = this.sessions.get(sessionTokenHash);
    if (s) {
      s.revokedAt = revokedAt;
    }
  }

  async revokeAllForAccount(accountId: string, revokedAt: string, _client?: PoolClient): Promise<number> {
    let count = 0;
    for (const s of this.sessions.values()) {
      if (s.accountId === accountId && !s.revokedAt) {
        s.revokedAt = revokedAt;
        count++;
      }
    }
    return count;
  }
}

export class MemoryVerificationTokenRepository implements IVerificationTokenRepository {
  public tokens = new Map<string, VerificationTokenRecord>(); // key: tokenHash

  async create(record: Omit<VerificationTokenRecord, "createdAt">, _client?: PoolClient): Promise<VerificationTokenRecord> {
    const now = new Date().toISOString();
    const item: VerificationTokenRecord = {
      ...record,
      createdAt: now
    };
    this.tokens.set(record.tokenHash, item);
    return item;
  }

  async findByTokenHash(tokenHash: string, _client?: PoolClient): Promise<VerificationTokenRecord | null> {
    return this.tokens.get(tokenHash) || null;
  }

  async consume(tokenHash: string, consumedAt: string, _client?: PoolClient): Promise<void> {
    const t = this.tokens.get(tokenHash);
    if (t) {
      t.consumedAt = consumedAt;
    }
  }
}

export class MemoryPasswordResetRepository implements IPasswordResetRepository {
  public resets = new Map<string, PasswordResetTokenRecord>(); // key: tokenHash

  async create(record: Omit<PasswordResetTokenRecord, "createdAt">, _client?: PoolClient): Promise<PasswordResetTokenRecord> {
    const now = new Date().toISOString();
    const item: PasswordResetTokenRecord = {
      ...record,
      createdAt: now
    };
    this.resets.set(record.tokenHash, item);
    return item;
  }

  async findByTokenHash(tokenHash: string, _client?: PoolClient): Promise<PasswordResetTokenRecord | null> {
    return this.resets.get(tokenHash) || null;
  }

  async consume(tokenHash: string, consumedAt: string, _client?: PoolClient): Promise<void> {
    const r = this.resets.get(tokenHash);
    if (r) {
      r.consumedAt = consumedAt;
    }
  }
}

export class MemorySecurityEventRepository implements ISecurityEventRepository {
  public events: SecurityEventRecord[] = [];

  async record(event: Omit<SecurityEventRecord, "createdAt">, _client?: PoolClient): Promise<SecurityEventRecord> {
    const now = new Date().toISOString();
    const item: SecurityEventRecord = {
      ...event,
      createdAt: now
    };
    this.events.push(item);
    return item;
  }

  async listByAccountId(accountId: string, limit = 50, _client?: PoolClient): Promise<SecurityEventRecord[]> {
    return this.events
      .filter((e) => e.accountId === accountId)
      .slice(-limit)
      .reverse();
  }
}

export class MemoryOutboxRepository implements IOutboxRepository {
  public messages: OutboxRecord[] = [];

  async create(record: Omit<OutboxRecord, "createdAt">, _client?: PoolClient): Promise<OutboxRecord> {
    const now = new Date().toISOString();
    const item: OutboxRecord = {
      ...record,
      createdAt: now
    };
    this.messages.push(item);
    return item;
  }

  async findPending(limit = 100, _client?: PoolClient): Promise<OutboxRecord[]> {
    return this.messages.filter((m) => m.status === "PENDING").slice(0, limit);
  }
}
