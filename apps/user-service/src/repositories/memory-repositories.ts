import { PoolClient } from "pg";
import { ConsentPurpose } from "@nijakavach/shared-types";
import {
  UserProfileRecord,
  PersonalIdentifierRecord,
  ConsentRecord,
  AuthorisationRecord,
  DataDeletionRequestRecord,
  OutboxRecord,
  IUserProfileRepository,
  IPersonalIdentifierRepository,
  IConsentRecordRepository,
  IAuthorisationRecordRepository,
  IDataDeletionRequestRepository,
  IOutboxRepository
} from "./interfaces";

export class MemoryUserProfileRepository implements IUserProfileRepository {
  public profiles = new Map<string, UserProfileRecord>(); // key: id or accountId

  async create(
    profile: Omit<UserProfileRecord, "createdAt" | "updatedAt">,
    _client?: PoolClient
  ): Promise<UserProfileRecord> {
    const now = new Date().toISOString();
    const record: UserProfileRecord = {
      ...profile,
      createdAt: now,
      updatedAt: now
    };
    this.profiles.set(record.id, record);
    this.profiles.set(record.accountId, record);
    return record;
  }

  async findByAccountId(accountId: string, _client?: PoolClient): Promise<UserProfileRecord | null> {
    return this.profiles.get(accountId) || null;
  }

  async findById(id: string, _client?: PoolClient): Promise<UserProfileRecord | null> {
    return this.profiles.get(id) || null;
  }

  async update(
    id: string,
    updates: Partial<Pick<UserProfileRecord, "fullName" | "locale" | "timezone">>,
    _client?: PoolClient
  ): Promise<UserProfileRecord> {
    const p = this.profiles.get(id);
    if (!p) throw new Error(`Profile ${id} not found`);
    if (updates.fullName !== undefined) p.fullName = updates.fullName;
    if (updates.locale !== undefined) p.locale = updates.locale;
    if (updates.timezone !== undefined) p.timezone = updates.timezone;
    p.updatedAt = new Date().toISOString();
    return p;
  }
}

export class MemoryPersonalIdentifierRepository implements IPersonalIdentifierRepository {
  public identifiers = new Map<string, PersonalIdentifierRecord>(); // key: id

  async create(
    identifier: Omit<PersonalIdentifierRecord, "createdAt" | "updatedAt">,
    _client?: PoolClient
  ): Promise<PersonalIdentifierRecord> {
    const now = new Date().toISOString();
    const record: PersonalIdentifierRecord = {
      ...identifier,
      createdAt: now,
      updatedAt: now
    };
    this.identifiers.set(record.id, record);
    return record;
  }

  async findByProfileId(userProfileId: string, _client?: PoolClient): Promise<PersonalIdentifierRecord[]> {
    return Array.from(this.identifiers.values()).filter((i) => i.userProfileId === userProfileId);
  }

  async findByFingerprint(
    userProfileId: string,
    hmacFingerprint: string,
    _client?: PoolClient
  ): Promise<PersonalIdentifierRecord | null> {
    return (
      Array.from(this.identifiers.values()).find(
        (i) => i.userProfileId === userProfileId && i.hmacFingerprint === hmacFingerprint
      ) || null
    );
  }

  async findById(id: string, _client?: PoolClient): Promise<PersonalIdentifierRecord | null> {
    return this.identifiers.get(id) || null;
  }

  async verify(id: string, verifiedAt: string, _client?: PoolClient): Promise<void> {
    const i = this.identifiers.get(id);
    if (i) {
      i.verificationStatus = "VERIFIED" as any;
      i.verifiedAt = verifiedAt;
      i.updatedAt = verifiedAt;
    }
  }

  async delete(id: string, _client?: PoolClient): Promise<void> {
    this.identifiers.delete(id);
  }
}

export class MemoryConsentRecordRepository implements IConsentRecordRepository {
  public consents = new Map<string, ConsentRecord>(); // key: id

  async create(consent: Omit<ConsentRecord, "grantedAt">, _client?: PoolClient): Promise<ConsentRecord> {
    const now = new Date().toISOString();
    const record: ConsentRecord = {
      ...consent,
      grantedAt: now
    };
    this.consents.set(record.id, record);
    return record;
  }

  async findByProfileId(userProfileId: string, _client?: PoolClient): Promise<ConsentRecord[]> {
    return Array.from(this.consents.values()).filter((c) => c.userProfileId === userProfileId);
  }

  async findActiveByPurpose(
    userProfileId: string,
    purposeCode: ConsentPurpose,
    _client?: PoolClient
  ): Promise<ConsentRecord | null> {
    return (
      Array.from(this.consents.values()).find(
        (c) => c.userProfileId === userProfileId && c.purposeCode === purposeCode && c.status === "ACTIVE"
      ) || null
    );
  }

  async withdraw(id: string, reason: string, withdrawnAt: string, _client?: PoolClient): Promise<void> {
    const c = this.consents.get(id);
    if (c) {
      c.status = "WITHDRAWN" as any;
      c.withdrawnAt = withdrawnAt;
      c.withdrawalReason = reason;
    }
  }

  async withdrawByPurpose(
    userProfileId: string,
    purposeCode: ConsentPurpose,
    reason: string,
    withdrawnAt: string,
    _client?: PoolClient
  ): Promise<number> {
    let count = 0;
    for (const c of this.consents.values()) {
      if (c.userProfileId === userProfileId && c.purposeCode === purposeCode && c.status === "ACTIVE") {
        c.status = "WITHDRAWN" as any;
        c.withdrawnAt = withdrawnAt;
        c.withdrawalReason = reason;
        count++;
      }
    }
    return count;
  }
}

export class MemoryAuthorisationRecordRepository implements IAuthorisationRecordRepository {
  public authorisations = new Map<string, AuthorisationRecord>(); // key: id

  async create(record: Omit<AuthorisationRecord, "authorisedAt">, _client?: PoolClient): Promise<AuthorisationRecord> {
    const now = new Date().toISOString();
    const item: AuthorisationRecord = {
      ...record,
      authorisedAt: now
    };
    this.authorisations.set(item.id, item);
    return item;
  }

  async findByProfileId(userProfileId: string, _client?: PoolClient): Promise<AuthorisationRecord[]> {
    return Array.from(this.authorisations.values()).filter((a) => a.userProfileId === userProfileId);
  }

  async findById(id: string, _client?: PoolClient): Promise<AuthorisationRecord | null> {
    return this.authorisations.get(id) || null;
  }

  async revoke(id: string, reason: string, revokedAt: string, _client?: PoolClient): Promise<void> {
    const a = this.authorisations.get(id);
    if (a) {
      a.status = "REVOKED" as any;
      a.revokedAt = revokedAt;
      a.revocationReason = reason;
    }
  }
}

export class MemoryDataDeletionRequestRepository implements IDataDeletionRequestRepository {
  public requests = new Map<string, DataDeletionRequestRecord>(); // key: id

  async create(
    request: Omit<DataDeletionRequestRecord, "requestedAt">,
    _client?: PoolClient
  ): Promise<DataDeletionRequestRecord> {
    const now = new Date().toISOString();
    const item: DataDeletionRequestRecord = {
      ...request,
      requestedAt: now
    };
    this.requests.set(item.id, item);
    return item;
  }

  async findByProfileId(userProfileId: string, _client?: PoolClient): Promise<DataDeletionRequestRecord[]> {
    return Array.from(this.requests.values()).filter((r) => r.userProfileId === userProfileId);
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
