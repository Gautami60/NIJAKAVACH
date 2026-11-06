import { PoolClient } from "pg";
import {
  IdentifierType,
  IdentifierVerificationStatus,
  ConsentPurpose,
  ConsentStatus,
  AuthorisationStatus,
  DeletionRequestStatus,
  StatutoryBasis
} from "@nijakavach/shared-types";

export interface UserProfileRecord {
  id: string;
  accountId: string;
  fullName: string;
  locale: string;
  timezone: string;
  createdAt: string;
  updatedAt: string;
}

export interface PersonalIdentifierRecord {
  id: string;
  userProfileId: string;
  type: IdentifierType;
  encryptedValue: string;
  keyVersion: string;
  hmacFingerprint: string;
  maskedDisplay: string;
  verificationStatus: IdentifierVerificationStatus;
  verificationCode?: string;
  verifiedAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ConsentRecord {
  id: string;
  userProfileId: string;
  purposeCode: ConsentPurpose;
  statutoryBasis: StatutoryBasis;
  noticeVersion: string;
  noticeHashSha256: string;
  ipAddress: string;
  status: ConsentStatus;
  grantedAt: string;
  withdrawnAt?: string;
  withdrawalReason?: string;
}

export interface AuthorisationRecord {
  id: string;
  userProfileId: string;
  caseId: string;
  sourceId: string;
  statutoryBasis: StatutoryBasis;
  authorisationStatement: string;
  signatureProof: string;
  status: AuthorisationStatus;
  authorisedAt: string;
  revokedAt?: string;
  revocationReason?: string;
}

export interface DataDeletionRequestRecord {
  id: string;
  userProfileId: string;
  statutoryBasis: StatutoryBasis;
  status: DeletionRequestStatus;
  reason?: string;
  requestedAt: string;
  completedAt?: string;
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

export interface IUserProfileRepository {
  create(profile: Omit<UserProfileRecord, "createdAt" | "updatedAt">, client?: PoolClient): Promise<UserProfileRecord>;
  findByAccountId(accountId: string, client?: PoolClient): Promise<UserProfileRecord | null>;
  findById(id: string, client?: PoolClient): Promise<UserProfileRecord | null>;
  update(id: string, updates: Partial<Pick<UserProfileRecord, "fullName" | "locale" | "timezone">>, client?: PoolClient): Promise<UserProfileRecord>;
}

export interface IPersonalIdentifierRepository {
  create(identifier: Omit<PersonalIdentifierRecord, "createdAt" | "updatedAt">, client?: PoolClient): Promise<PersonalIdentifierRecord>;
  findByProfileId(userProfileId: string, client?: PoolClient): Promise<PersonalIdentifierRecord[]>;
  findByFingerprint(userProfileId: string, hmacFingerprint: string, client?: PoolClient): Promise<PersonalIdentifierRecord | null>;
  findById(id: string, client?: PoolClient): Promise<PersonalIdentifierRecord | null>;
  verify(id: string, verifiedAt: string, client?: PoolClient): Promise<void>;
  delete(id: string, client?: PoolClient): Promise<void>;
}

export interface IConsentRecordRepository {
  create(consent: Omit<ConsentRecord, "grantedAt">, client?: PoolClient): Promise<ConsentRecord>;
  findByProfileId(userProfileId: string, client?: PoolClient): Promise<ConsentRecord[]>;
  findActiveByPurpose(userProfileId: string, purposeCode: ConsentPurpose, client?: PoolClient): Promise<ConsentRecord | null>;
  withdraw(id: string, reason: string, withdrawnAt: string, client?: PoolClient): Promise<void>;
  withdrawByPurpose(userProfileId: string, purposeCode: ConsentPurpose, reason: string, withdrawnAt: string, client?: PoolClient): Promise<number>;
}

export interface IAuthorisationRecordRepository {
  create(record: Omit<AuthorisationRecord, "authorisedAt">, client?: PoolClient): Promise<AuthorisationRecord>;
  findByProfileId(userProfileId: string, client?: PoolClient): Promise<AuthorisationRecord[]>;
  findById(id: string, client?: PoolClient): Promise<AuthorisationRecord | null>;
  revoke(id: string, reason: string, revokedAt: string, client?: PoolClient): Promise<void>;
}

export interface IDataDeletionRequestRepository {
  create(request: Omit<DataDeletionRequestRecord, "requestedAt">, client?: PoolClient): Promise<DataDeletionRequestRecord>;
  findByProfileId(userProfileId: string, client?: PoolClient): Promise<DataDeletionRequestRecord[]>;
}

export interface IOutboxRepository {
  create(record: Omit<OutboxRecord, "createdAt">, client?: PoolClient): Promise<OutboxRecord>;
  findPending(limit?: number, client?: PoolClient): Promise<OutboxRecord[]>;
}

export interface UserRepositoryBundle {
  profiles: IUserProfileRepository;
  identifiers: IPersonalIdentifierRepository;
  consents: IConsentRecordRepository;
  authorisations: IAuthorisationRecordRepository;
  deletionRequests: IDataDeletionRequestRepository;
  outbox: IOutboxRepository;
}
