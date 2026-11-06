/**
 * NIJAKAVACH — Evidence Storage Provider Interface
 *
 * Defines contracts for evidence preservation, retrieval, and cryptographic integrity verification.
 * Concrete implementations:
 *  - MemoryEvidenceStorageProvider: In-memory store for deterministic unit/integration testing
 *  - S3EvidenceStorageProvider: S3/MinIO compatible object store with fail-closed production semantics
 */

export interface StoredEvidenceObject {
  storageKey: string;
  data: Buffer;
  contentType: string;
  sha256Digest: string;
  byteSize: number;
  storedAt: string;
}

export interface StoreEvidenceParams {
  storageKey: string;
  data: Buffer | string;
  contentType?: string;
  expectedSha256?: string;
}

export interface IEvidenceStorageProvider {
  /**
   * Durably stores an evidence object and calculates/verifies its SHA-256 digest.
   * If expectedSha256 is provided and does not match the actual data digest, throws IntegrityError.
   */
  store(params: StoreEvidenceParams): Promise<StoredEvidenceObject>;

  /**
   * Retrieves an evidence object by storage key.
   * Returns null if not found.
   */
  retrieve(storageKey: string): Promise<StoredEvidenceObject | null>;

  /**
   * Verifies the cryptographic integrity of a stored evidence object against an expected SHA-256 digest.
   */
  verifyIntegrity(storageKey: string, expectedSha256: string): Promise<boolean>;

  /**
   * Checks whether the underlying storage provider is operational and available.
   */
  isAvailable(): Promise<boolean>;
}

export class EvidenceIntegrityMismatchError extends Error {
  constructor(message: string, public readonly expected: string, public readonly actual: string) {
    super(message);
    this.name = "EvidenceIntegrityMismatchError";
  }
}

export class EvidenceStorageUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EvidenceStorageUnavailableError";
  }
}

