import * as crypto from "node:crypto";
import {
  IEvidenceStorageProvider,
  StoredEvidenceObject,
  StoreEvidenceParams,
  EvidenceIntegrityMismatchError
} from "./interface";

/**
 * Deterministic In-Memory Storage Provider for Unit & Integration Testing.
 * Calculates exact SHA-256 digests and validates integrity on storage and retrieval.
 */
export class MemoryEvidenceStorageProvider implements IEvidenceStorageProvider {
  private readonly storeMap = new Map<string, StoredEvidenceObject>();
  private available = true;

  public setAvailable(available: boolean): void {
    this.available = available;
  }

  async store(params: StoreEvidenceParams): Promise<StoredEvidenceObject> {
    const buffer = Buffer.isBuffer(params.data) ? params.data : Buffer.from(params.data, "utf-8");
    const actualDigest = crypto.createHash("sha256").update(buffer).digest("hex");

    if (params.expectedSha256 && params.expectedSha256.toLowerCase() !== actualDigest.toLowerCase()) {
      throw new EvidenceIntegrityMismatchError(
        `Evidence integrity verification failed: expected digest ${params.expectedSha256}, calculated ${actualDigest}`,
        params.expectedSha256,
        actualDigest
      );
    }

    const record: StoredEvidenceObject = {
      storageKey: params.storageKey,
      data: buffer,
      contentType: params.contentType || "application/json",
      sha256Digest: actualDigest,
      byteSize: buffer.length,
      storedAt: new Date().toISOString()
    };

    this.storeMap.set(params.storageKey, record);
    return record;
  }

  async retrieve(storageKey: string): Promise<StoredEvidenceObject | null> {
    return this.storeMap.get(storageKey) || null;
  }

  async verifyIntegrity(storageKey: string, expectedSha256: string): Promise<boolean> {
    const item = this.storeMap.get(storageKey);
    if (!item) return false;
    const actualDigest = crypto.createHash("sha256").update(item.data).digest("hex");
    return actualDigest.toLowerCase() === expectedSha256.toLowerCase();
  }

  async isAvailable(): Promise<boolean> {
    return this.available;
  }

  // Test helper to simulate corruption
  public corruptObject(storageKey: string, corruptedData: string): void {
    const item = this.storeMap.get(storageKey);
    if (item) {
      item.data = Buffer.from(corruptedData, "utf-8");
      // Keep old sha256Digest so verifyIntegrity fails!
    }
  }

  public clear(): void {
    this.storeMap.clear();
  }
}

