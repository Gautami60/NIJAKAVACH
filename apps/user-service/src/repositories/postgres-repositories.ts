import { Pool, PoolClient } from "pg";
import {
  IdentifierType,
  IdentifierVerificationStatus,
  ConsentPurpose,
  ConsentStatus,
  AuthorisationStatus,
  DeletionRequestStatus,
  StatutoryBasis
} from "@nijakavach/shared-types";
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

export class PostgresUserProfileRepository implements IUserProfileRepository {
  constructor(private pool: Pool) {}

  private getExecutor(client?: PoolClient) {
    return client || this.pool;
  }

  async create(
    profile: Omit<UserProfileRecord, "createdAt" | "updatedAt">,
    client?: PoolClient
  ): Promise<UserProfileRecord> {
    const exec = this.getExecutor(client);
    const now = new Date().toISOString();
    const res = await exec.query(
      `INSERT INTO user_consent.user_profiles (id, account_id, full_name, locale, timezone, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING id, account_id, full_name, locale, timezone, created_at, updated_at;`,
      [profile.id, profile.accountId, profile.fullName, profile.locale, profile.timezone, now, now]
    );

    const row = res.rows[0];
    return {
      id: row.id,
      accountId: row.account_id,
      fullName: row.full_name,
      locale: row.locale,
      timezone: row.timezone,
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString()
    };
  }

  async findByAccountId(accountId: string, client?: PoolClient): Promise<UserProfileRecord | null> {
    const exec = this.getExecutor(client);
    const res = await exec.query(
      `SELECT id, account_id, full_name, locale, timezone, created_at, updated_at
       FROM user_consent.user_profiles
       WHERE account_id = $1
       LIMIT 1;`,
      [accountId]
    );

    if (res.rows.length === 0) return null;
    const row = res.rows[0];
    return {
      id: row.id,
      accountId: row.account_id,
      fullName: row.full_name,
      locale: row.locale,
      timezone: row.timezone,
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString()
    };
  }

  async findById(id: string, client?: PoolClient): Promise<UserProfileRecord | null> {
    const exec = this.getExecutor(client);
    const res = await exec.query(
      `SELECT id, account_id, full_name, locale, timezone, created_at, updated_at
       FROM user_consent.user_profiles
       WHERE id = $1
       LIMIT 1;`,
      [id]
    );

    if (res.rows.length === 0) return null;
    const row = res.rows[0];
    return {
      id: row.id,
      accountId: row.account_id,
      fullName: row.full_name,
      locale: row.locale,
      timezone: row.timezone,
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString()
    };
  }

  async update(
    id: string,
    updates: Partial<Pick<UserProfileRecord, "fullName" | "locale" | "timezone">>,
    client?: PoolClient
  ): Promise<UserProfileRecord> {
    const exec = this.getExecutor(client);
    const existing = await this.findById(id, client);
    if (!existing) {
      throw new Error(`User profile with id ${id} not found`);
    }

    const fullName = updates.fullName ?? existing.fullName;
    const locale = updates.locale ?? existing.locale;
    const timezone = updates.timezone ?? existing.timezone;
    const now = new Date().toISOString();

    const res = await exec.query(
      `UPDATE user_consent.user_profiles
       SET full_name = $2, locale = $3, timezone = $4, updated_at = $5
       WHERE id = $1
       RETURNING id, account_id, full_name, locale, timezone, created_at, updated_at;`,
      [id, fullName, locale, timezone, now]
    );

    const row = res.rows[0];
    return {
      id: row.id,
      accountId: row.account_id,
      fullName: row.full_name,
      locale: row.locale,
      timezone: row.timezone,
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString()
    };
  }
}

export class PostgresPersonalIdentifierRepository implements IPersonalIdentifierRepository {
  constructor(private pool: Pool) {}

  private getExecutor(client?: PoolClient) {
    return client || this.pool;
  }

  async create(
    identifier: Omit<PersonalIdentifierRecord, "createdAt" | "updatedAt">,
    client?: PoolClient
  ): Promise<PersonalIdentifierRecord> {
    const exec = this.getExecutor(client);
    const now = new Date().toISOString();
    const res = await exec.query(
      `INSERT INTO user_consent.personal_identifiers (
         id, user_profile_id, identifier_type, encrypted_value, key_version,
         hmac_fingerprint, masked_display, verification_status, verification_code,
         verified_at, created_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
       RETURNING id, user_profile_id, identifier_type, encrypted_value, key_version,
                 hmac_fingerprint, masked_display, verification_status, verification_code,
                 verified_at, created_at, updated_at;`,
      [
        identifier.id,
        identifier.userProfileId,
        identifier.type,
        identifier.encryptedValue,
        identifier.keyVersion,
        identifier.hmacFingerprint,
        identifier.maskedDisplay,
        identifier.verificationStatus,
        identifier.verificationCode || null,
        identifier.verifiedAt || null,
        now,
        now
      ]
    );

    const row = res.rows[0];
    return {
      id: row.id,
      userProfileId: row.user_profile_id,
      type: row.identifier_type as IdentifierType,
      encryptedValue: row.encrypted_value,
      keyVersion: row.key_version,
      hmacFingerprint: row.hmac_fingerprint,
      maskedDisplay: row.masked_display,
      verificationStatus: row.verification_status as IdentifierVerificationStatus,
      verificationCode: row.verification_code || undefined,
      verifiedAt: row.verified_at ? row.verified_at.toISOString() : undefined,
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString()
    };
  }

  async findByProfileId(userProfileId: string, client?: PoolClient): Promise<PersonalIdentifierRecord[]> {
    const exec = this.getExecutor(client);
    const res = await exec.query(
      `SELECT id, user_profile_id, identifier_type, encrypted_value, key_version,
              hmac_fingerprint, masked_display, verification_status, verification_code,
              verified_at, created_at, updated_at
       FROM user_consent.personal_identifiers
       WHERE user_profile_id = $1
       ORDER BY created_at DESC;`,
      [userProfileId]
    );

    return res.rows.map((row) => ({
      id: row.id,
      userProfileId: row.user_profile_id,
      type: row.identifier_type as IdentifierType,
      encryptedValue: row.encrypted_value,
      keyVersion: row.key_version,
      hmacFingerprint: row.hmac_fingerprint,
      maskedDisplay: row.masked_display,
      verificationStatus: row.verification_status as IdentifierVerificationStatus,
      verificationCode: row.verification_code || undefined,
      verifiedAt: row.verified_at ? row.verified_at.toISOString() : undefined,
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString()
    }));
  }

  async findByFingerprint(
    userProfileId: string,
    hmacFingerprint: string,
    client?: PoolClient
  ): Promise<PersonalIdentifierRecord | null> {
    const exec = this.getExecutor(client);
    const res = await exec.query(
      `SELECT id, user_profile_id, identifier_type, encrypted_value, key_version,
              hmac_fingerprint, masked_display, verification_status, verification_code,
              verified_at, created_at, updated_at
       FROM user_consent.personal_identifiers
       WHERE user_profile_id = $1 AND hmac_fingerprint = $2
       LIMIT 1;`,
      [userProfileId, hmacFingerprint]
    );

    if (res.rows.length === 0) return null;
    const row = res.rows[0];
    return {
      id: row.id,
      userProfileId: row.user_profile_id,
      type: row.identifier_type as IdentifierType,
      encryptedValue: row.encrypted_value,
      keyVersion: row.key_version,
      hmacFingerprint: row.hmac_fingerprint,
      maskedDisplay: row.masked_display,
      verificationStatus: row.verification_status as IdentifierVerificationStatus,
      verificationCode: row.verification_code || undefined,
      verifiedAt: row.verified_at ? row.verified_at.toISOString() : undefined,
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString()
    };
  }

  async findById(id: string, client?: PoolClient): Promise<PersonalIdentifierRecord | null> {
    const exec = this.getExecutor(client);
    const res = await exec.query(
      `SELECT id, user_profile_id, identifier_type, encrypted_value, key_version,
              hmac_fingerprint, masked_display, verification_status, verification_code,
              verified_at, created_at, updated_at
       FROM user_consent.personal_identifiers
       WHERE id = $1
       LIMIT 1;`,
      [id]
    );

    if (res.rows.length === 0) return null;
    const row = res.rows[0];
    return {
      id: row.id,
      userProfileId: row.user_profile_id,
      type: row.identifier_type as IdentifierType,
      encryptedValue: row.encrypted_value,
      keyVersion: row.key_version,
      hmacFingerprint: row.hmac_fingerprint,
      maskedDisplay: row.masked_display,
      verificationStatus: row.verification_status as IdentifierVerificationStatus,
      verificationCode: row.verification_code || undefined,
      verifiedAt: row.verified_at ? row.verified_at.toISOString() : undefined,
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString()
    };
  }

  async verify(id: string, verifiedAt: string, client?: PoolClient): Promise<void> {
    const exec = this.getExecutor(client);
    await exec.query(
      `UPDATE user_consent.personal_identifiers
       SET verification_status = 'VERIFIED', verified_at = $2, updated_at = $2
       WHERE id = $1;`,
      [id, verifiedAt]
    );
  }

  async delete(id: string, client?: PoolClient): Promise<void> {
    const exec = this.getExecutor(client);
    await exec.query(`DELETE FROM user_consent.personal_identifiers WHERE id = $1;`, [id]);
  }
}

export class PostgresConsentRecordRepository implements IConsentRecordRepository {
  constructor(private pool: Pool) {}

  private getExecutor(client?: PoolClient) {
    return client || this.pool;
  }

  async create(consent: Omit<ConsentRecord, "grantedAt">, client?: PoolClient): Promise<ConsentRecord> {
    const exec = this.getExecutor(client);
    const now = new Date().toISOString();
    const res = await exec.query(
      `INSERT INTO user_consent.consent_records (
         id, user_profile_id, purpose_code, statutory_basis, notice_version,
         notice_hash_sha256, ip_address, status, granted_at, withdrawn_at, withdrawal_reason
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       RETURNING id, user_profile_id, purpose_code, statutory_basis, notice_version,
                 notice_hash_sha256, ip_address, status, granted_at, withdrawn_at, withdrawal_reason;`,
      [
        consent.id,
        consent.userProfileId,
        consent.purposeCode,
        consent.statutoryBasis,
        consent.noticeVersion,
        consent.noticeHashSha256,
        consent.ipAddress,
        consent.status,
        now,
        consent.withdrawnAt || null,
        consent.withdrawalReason || null
      ]
    );

    const row = res.rows[0];
    return {
      id: row.id,
      userProfileId: row.user_profile_id,
      purposeCode: row.purpose_code as ConsentPurpose,
      statutoryBasis: row.statutory_basis as StatutoryBasis,
      noticeVersion: row.notice_version,
      noticeHashSha256: row.notice_hash_sha256,
      ipAddress: row.ip_address,
      status: row.status as ConsentStatus,
      grantedAt: row.granted_at.toISOString(),
      withdrawnAt: row.withdrawn_at ? row.withdrawn_at.toISOString() : undefined,
      withdrawalReason: row.withdrawal_reason || undefined
    };
  }

  async findByProfileId(userProfileId: string, client?: PoolClient): Promise<ConsentRecord[]> {
    const exec = this.getExecutor(client);
    const res = await exec.query(
      `SELECT id, user_profile_id, purpose_code, statutory_basis, notice_version,
              notice_hash_sha256, ip_address, status, granted_at, withdrawn_at, withdrawal_reason
       FROM user_consent.consent_records
       WHERE user_profile_id = $1
       ORDER BY granted_at DESC;`,
      [userProfileId]
    );

    return res.rows.map((row) => ({
      id: row.id,
      userProfileId: row.user_profile_id,
      purposeCode: row.purpose_code as ConsentPurpose,
      statutoryBasis: row.statutory_basis as StatutoryBasis,
      noticeVersion: row.notice_version,
      noticeHashSha256: row.notice_hash_sha256,
      ipAddress: row.ip_address,
      status: row.status as ConsentStatus,
      grantedAt: row.granted_at.toISOString(),
      withdrawnAt: row.withdrawn_at ? row.withdrawn_at.toISOString() : undefined,
      withdrawalReason: row.withdrawal_reason || undefined
    }));
  }

  async findActiveByPurpose(
    userProfileId: string,
    purposeCode: ConsentPurpose,
    client?: PoolClient
  ): Promise<ConsentRecord | null> {
    const exec = this.getExecutor(client);
    const res = await exec.query(
      `SELECT id, user_profile_id, purpose_code, statutory_basis, notice_version,
              notice_hash_sha256, ip_address, status, granted_at, withdrawn_at, withdrawal_reason
       FROM user_consent.consent_records
       WHERE user_profile_id = $1 AND purpose_code = $2 AND status = 'ACTIVE'
       ORDER BY granted_at DESC
       LIMIT 1;`,
      [userProfileId, purposeCode]
    );

    if (res.rows.length === 0) return null;
    const row = res.rows[0];
    return {
      id: row.id,
      userProfileId: row.user_profile_id,
      purposeCode: row.purpose_code as ConsentPurpose,
      statutoryBasis: row.statutory_basis as StatutoryBasis,
      noticeVersion: row.notice_version,
      noticeHashSha256: row.notice_hash_sha256,
      ipAddress: row.ip_address,
      status: row.status as ConsentStatus,
      grantedAt: row.granted_at.toISOString(),
      withdrawnAt: row.withdrawn_at ? row.withdrawn_at.toISOString() : undefined,
      withdrawalReason: row.withdrawal_reason || undefined
    };
  }

  async withdraw(id: string, reason: string, withdrawnAt: string, client?: PoolClient): Promise<void> {
    const exec = this.getExecutor(client);
    await exec.query(
      `UPDATE user_consent.consent_records
       SET status = 'WITHDRAWN', withdrawn_at = $2, withdrawal_reason = $3
       WHERE id = $1;`,
      [id, withdrawnAt, reason]
    );
  }

  async withdrawByPurpose(
    userProfileId: string,
    purposeCode: ConsentPurpose,
    reason: string,
    withdrawnAt: string,
    client?: PoolClient
  ): Promise<number> {
    const exec = this.getExecutor(client);
    const res = await exec.query(
      `UPDATE user_consent.consent_records
       SET status = 'WITHDRAWN', withdrawn_at = $3, withdrawal_reason = $4
       WHERE user_profile_id = $1 AND purpose_code = $2 AND status = 'ACTIVE';`,
      [userProfileId, purposeCode, withdrawnAt, reason]
    );
    return res.rowCount || 0;
  }
}

export class PostgresAuthorisationRecordRepository implements IAuthorisationRecordRepository {
  constructor(private pool: Pool) {}

  private getExecutor(client?: PoolClient) {
    return client || this.pool;
  }

  async create(record: Omit<AuthorisationRecord, "authorisedAt">, client?: PoolClient): Promise<AuthorisationRecord> {
    const exec = this.getExecutor(client);
    const now = new Date().toISOString();
    const res = await exec.query(
      `INSERT INTO user_consent.authorisation_records (
         id, user_profile_id, case_id, source_id, statutory_basis,
         authorisation_statement, signature_proof, status, authorised_at, revoked_at, revocation_reason
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       RETURNING id, user_profile_id, case_id, source_id, statutory_basis,
                 authorisation_statement, signature_proof, status, authorised_at, revoked_at, revocation_reason;`,
      [
        record.id,
        record.userProfileId,
        record.caseId,
        record.sourceId,
        record.statutoryBasis,
        record.authorisationStatement,
        record.signatureProof,
        record.status,
        now,
        record.revokedAt || null,
        record.revocationReason || null
      ]
    );

    const row = res.rows[0];
    return {
      id: row.id,
      userProfileId: row.user_profile_id,
      caseId: row.case_id,
      sourceId: row.source_id,
      statutoryBasis: row.statutory_basis as StatutoryBasis,
      authorisationStatement: row.authorisation_statement,
      signatureProof: row.signature_proof,
      status: row.status as AuthorisationStatus,
      authorisedAt: row.authorised_at.toISOString(),
      revokedAt: row.revoked_at ? row.revoked_at.toISOString() : undefined,
      revocationReason: row.revocation_reason || undefined
    };
  }

  async findByProfileId(userProfileId: string, client?: PoolClient): Promise<AuthorisationRecord[]> {
    const exec = this.getExecutor(client);
    const res = await exec.query(
      `SELECT id, user_profile_id, case_id, source_id, statutory_basis,
              authorisation_statement, signature_proof, status, authorised_at, revoked_at, revocation_reason
       FROM user_consent.authorisation_records
       WHERE user_profile_id = $1
       ORDER BY authorised_at DESC;`,
      [userProfileId]
    );

    return res.rows.map((row) => ({
      id: row.id,
      userProfileId: row.user_profile_id,
      caseId: row.case_id,
      sourceId: row.source_id,
      statutoryBasis: row.statutory_basis as StatutoryBasis,
      authorisationStatement: row.authorisation_statement,
      signatureProof: row.signature_proof,
      status: row.status as AuthorisationStatus,
      authorisedAt: row.authorised_at.toISOString(),
      revokedAt: row.revoked_at ? row.revoked_at.toISOString() : undefined,
      revocationReason: row.revocation_reason || undefined
    }));
  }

  async findById(id: string, client?: PoolClient): Promise<AuthorisationRecord | null> {
    const exec = this.getExecutor(client);
    const res = await exec.query(
      `SELECT id, user_profile_id, case_id, source_id, statutory_basis,
              authorisation_statement, signature_proof, status, authorised_at, revoked_at, revocation_reason
       FROM user_consent.authorisation_records
       WHERE id = $1
       LIMIT 1;`,
      [id]
    );

    if (res.rows.length === 0) return null;
    const row = res.rows[0];
    return {
      id: row.id,
      userProfileId: row.user_profile_id,
      caseId: row.case_id,
      sourceId: row.source_id,
      statutoryBasis: row.statutory_basis as StatutoryBasis,
      authorisationStatement: row.authorisation_statement,
      signatureProof: row.signature_proof,
      status: row.status as AuthorisationStatus,
      authorisedAt: row.authorised_at.toISOString(),
      revokedAt: row.revoked_at ? row.revoked_at.toISOString() : undefined,
      revocationReason: row.revocation_reason || undefined
    };
  }

  async revoke(id: string, reason: string, revokedAt: string, client?: PoolClient): Promise<void> {
    const exec = this.getExecutor(client);
    await exec.query(
      `UPDATE user_consent.authorisation_records
       SET status = 'REVOKED', revoked_at = $2, revocation_reason = $3
       WHERE id = $1;`,
      [id, revokedAt, reason]
    );
  }
}

export class PostgresDataDeletionRequestRepository implements IDataDeletionRequestRepository {
  constructor(private pool: Pool) {}

  private getExecutor(client?: PoolClient) {
    return client || this.pool;
  }

  async create(
    request: Omit<DataDeletionRequestRecord, "requestedAt">,
    client?: PoolClient
  ): Promise<DataDeletionRequestRecord> {
    const exec = this.getExecutor(client);
    const now = new Date().toISOString();
    const res = await exec.query(
      `INSERT INTO user_consent.data_deletion_requests (
         id, user_profile_id, statutory_basis, status, reason, requested_at, completed_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING id, user_profile_id, statutory_basis, status, reason, requested_at, completed_at;`,
      [
        request.id,
        request.userProfileId,
        request.statutoryBasis,
        request.status,
        request.reason || null,
        now,
        request.completedAt || null
      ]
    );

    const row = res.rows[0];
    return {
      id: row.id,
      userProfileId: row.user_profile_id,
      statutoryBasis: row.statutory_basis as StatutoryBasis,
      status: row.status as DeletionRequestStatus,
      reason: row.reason || undefined,
      requestedAt: row.requested_at.toISOString(),
      completedAt: row.completed_at ? row.completed_at.toISOString() : undefined
    };
  }

  async findByProfileId(userProfileId: string, client?: PoolClient): Promise<DataDeletionRequestRecord[]> {
    const exec = this.getExecutor(client);
    const res = await exec.query(
      `SELECT id, user_profile_id, statutory_basis, status, reason, requested_at, completed_at
       FROM user_consent.data_deletion_requests
       WHERE user_profile_id = $1
       ORDER BY requested_at DESC;`,
      [userProfileId]
    );

    return res.rows.map((row) => ({
      id: row.id,
      userProfileId: row.user_profile_id,
      statutoryBasis: row.statutory_basis as StatutoryBasis,
      status: row.status as DeletionRequestStatus,
      reason: row.reason || undefined,
      requestedAt: row.requested_at.toISOString(),
      completedAt: row.completed_at ? row.completed_at.toISOString() : undefined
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
      `INSERT INTO user_consent.outbox_messages (
         id, aggregate_type, aggregate_id, event_type, event_version, payload, metadata, status, retry_count, created_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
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
       FROM user_consent.outbox_messages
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
