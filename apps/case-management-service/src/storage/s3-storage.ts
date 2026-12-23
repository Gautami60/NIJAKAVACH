import * as crypto from "node:crypto";
import {
  IEvidenceStorageProvider,
  StoredEvidenceObject,
  StoreEvidenceParams,
  EvidenceStorageUnavailableError,
  EvidenceIntegrityMismatchError
} from "./interface";

export interface S3StorageOptions {
  endpoint?: string;
  bucket?: string;
  region?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
  timeoutMs?: number;
}

function sha256Hex(data: Buffer | string): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return crypto.createHmac("sha256", key).update(data, "utf8").digest();
}

function getAmzDates(date = new Date()): { amzDate: string; dateStamp: string } {
  const iso = date.toISOString().replace(/[:-]|\.\d{3}/g, "");
  return {
    amzDate: iso,
    dateStamp: iso.slice(0, 8)
  };
}

function encodeS3Key(key: string): string {
  return key
    .replace(/^\/+/, "")
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

/**
 * S3/MinIO/Silo-compatible Object Storage Provider using AWS Signature Version 4.
 * Uses path-style addressing for local S3-compatible stores (Silo/MinIO) and AWS S3.
 * Fails closed if storage endpoint is unreachable or credentials are unconfigured.
 */
export class S3EvidenceStorageProvider implements IEvidenceStorageProvider {
  public readonly endpoint: string;
  public readonly bucket: string;
  public readonly region: string;
  private readonly accessKeyId: string;
  private readonly secretAccessKey: string;
  private readonly timeoutMs: number;

  constructor(options?: S3StorageOptions) {
    this.endpoint = (options?.endpoint || process.env.S3_ENDPOINT || "http://localhost:9000").replace(/\/+$/, "");
    this.bucket = options?.bucket || process.env.S3_BUCKET_EVIDENCE || "nijakavach-evidence-dev";
    this.region = options?.region || process.env.S3_REGION || "ap-south-1";
    this.accessKeyId = options?.accessKeyId || process.env.S3_ACCESS_KEY || "";
    this.secretAccessKey = options?.secretAccessKey || process.env.S3_SECRET_KEY || "";
    this.timeoutMs = options?.timeoutMs ?? 5000;
  }

  private assertCredentialsConfigured(): void {
    if (!this.accessKeyId || !this.secretAccessKey) {
      throw new EvidenceStorageUnavailableError(
        "Object storage credentials (S3_ACCESS_KEY / S3_SECRET_KEY) are not configured."
      );
    }
  }

  private buildObjectUrl(storageKey: string): { url: URL; canonicalUri: string } {
    const base = new URL(this.endpoint);
    const encodedKey = encodeS3Key(storageKey);
    const canonicalUri = `/${encodeURIComponent(this.bucket)}/${encodedKey}`;
    const url = new URL(`${base.origin}${canonicalUri}`);
    return { url, canonicalUri };
  }

  private signRequest(
    method: string,
    canonicalUri: string,
    host: string,
    payloadHash: string,
    extraHeaders: Record<string, string> = {}
  ): Record<string, string> {
    const { amzDate, dateStamp } = getAmzDates();
    const headers: Record<string, string> = {
      host,
      "x-amz-content-sha256": payloadHash,
      "x-amz-date": amzDate,
      ...extraHeaders
    };

    const sortedKeys = Object.keys(headers).map((k) => k.toLowerCase()).sort();
    const canonicalHeaders = sortedKeys.map((k) => `${k}:${(headers[k] ?? headers[Object.keys(headers).find((h) => h.toLowerCase() === k)!] ?? "").trim()}\n`).join("");
    const signedHeaders = sortedKeys.join(";");

    const canonicalRequest = [
      method.toUpperCase(),
      canonicalUri,
      "",
      canonicalHeaders,
      signedHeaders,
      payloadHash
    ].join("\n");

    const credentialScope = `${dateStamp}/${this.region}/s3/aws4_request`;
    const stringToSign = [
      "AWS4-HMAC-SHA256",
      amzDate,
      credentialScope,
      sha256Hex(canonicalRequest)
    ].join("\n");

    const kDate = hmacSha256(`AWS4${this.secretAccessKey}`, dateStamp);
    const kRegion = hmacSha256(kDate, this.region);
    const kService = hmacSha256(kRegion, "s3");
    const kSigning = hmacSha256(kService, "aws4_request");
    const signature = crypto.createHmac("sha256", kSigning).update(stringToSign, "utf8").digest("hex");

    const authHeader = `AWS4-HMAC-SHA256 Credential=${this.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

    const finalHeaders: Record<string, string> = {
      Authorization: authHeader,
      "x-amz-content-sha256": payloadHash,
      "x-amz-date": amzDate
    };
    for (const [k, v] of Object.entries(extraHeaders)) {
      finalHeaders[k] = v;
    }
    return finalHeaders;
  }

  async isAvailable(): Promise<boolean> {
    try {
      const url = new URL(this.endpoint);
      const res = await fetch(`${url.origin}/minio/health/live`, {
        method: "GET",
        signal: AbortSignal.timeout(1500)
      }).catch(() => null);

      return res !== null && res.status < 500;
    } catch {
      return false;
    }
  }

  async exists(storageKey: string): Promise<boolean> {
    this.assertCredentialsConfigured();
    const { url, canonicalUri } = this.buildObjectUrl(storageKey);
    const payloadHash = sha256Hex("");
    const headers = this.signRequest("HEAD", canonicalUri, url.host, payloadHash);

    let res: Response;
    try {
      res = await fetch(url.toString(), {
        method: "HEAD",
        headers,
        signal: AbortSignal.timeout(this.timeoutMs)
      });
    } catch (err: any) {
      throw new EvidenceStorageUnavailableError(
        `Object storage unavailable during HEAD for '${storageKey}': ${err.message || "network error"}`
      );
    }

    if (res.status === 404) return false;
    if (res.status >= 200 && res.status < 300) return true;
    throw new EvidenceStorageUnavailableError(
      `Object storage HEAD failed for '${storageKey}' with HTTP ${res.status}`
    );
  }

  async store(params: StoreEvidenceParams): Promise<StoredEvidenceObject> {
    this.assertCredentialsConfigured();

    const buffer = Buffer.isBuffer(params.data) ? params.data : Buffer.from(params.data, "utf-8");
    const digest = sha256Hex(buffer);

    if (params.expectedSha256 && params.expectedSha256.toLowerCase() !== digest.toLowerCase()) {
      throw new EvidenceIntegrityMismatchError(
        `Evidence integrity mismatch: expected ${params.expectedSha256}, calculated ${digest}`,
        params.expectedSha256,
        digest
      );
    }

    const contentType = params.contentType || "application/json";
    const { url, canonicalUri } = this.buildObjectUrl(params.storageKey);
    const headers = this.signRequest("PUT", canonicalUri, url.host, digest, {
      "content-type": contentType,
      "content-length": String(buffer.length)
    });

    let res: Response;
    try {
      res = await fetch(url.toString(), {
        method: "PUT",
        headers,
        body: new Uint8Array(buffer),
        signal: AbortSignal.timeout(this.timeoutMs)
      });
    } catch (err: any) {
      throw new EvidenceStorageUnavailableError(
        `Object storage unavailable at ${this.endpoint}: ${err.message || "network error"}`
      );
    }

    if (!res.ok) {
      throw new EvidenceStorageUnavailableError(
        `Object storage PutObject failed with HTTP ${res.status}`
      );
    }

    return {
      storageKey: params.storageKey,
      data: buffer,
      contentType,
      sha256Digest: digest,
      byteSize: buffer.length,
      storedAt: new Date().toISOString()
    };
  }

  async retrieve(storageKey: string): Promise<StoredEvidenceObject | null> {
    this.assertCredentialsConfigured();

    const { url, canonicalUri } = this.buildObjectUrl(storageKey);
    const payloadHash = sha256Hex("");
    const headers = this.signRequest("GET", canonicalUri, url.host, payloadHash);

    let res: Response;
    try {
      res = await fetch(url.toString(), {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(this.timeoutMs)
      });
    } catch (err: any) {
      throw new EvidenceStorageUnavailableError(
        `Object storage unavailable at ${this.endpoint}: ${err.message || "network error"}`
      );
    }

    if (res.status === 404) {
      return null;
    }

    if (!res.ok) {
      throw new EvidenceStorageUnavailableError(
        `Object storage GetObject failed with HTTP ${res.status}`
      );
    }

    const arrayBuf = await res.arrayBuffer();
    const buffer = Buffer.from(arrayBuf);
    const digest = sha256Hex(buffer);
    const contentType = res.headers.get("content-type") || "application/octet-stream";
    const lastModified = res.headers.get("last-modified");

    return {
      storageKey,
      data: buffer,
      contentType,
      sha256Digest: digest,
      byteSize: buffer.length,
      storedAt: lastModified ? new Date(lastModified).toISOString() : new Date().toISOString()
    };
  }

  async delete(storageKey: string): Promise<boolean> {
    this.assertCredentialsConfigured();

    const { url, canonicalUri } = this.buildObjectUrl(storageKey);
    const payloadHash = sha256Hex("");
    const headers = this.signRequest("DELETE", canonicalUri, url.host, payloadHash);

    let res: Response;
    try {
      res = await fetch(url.toString(), {
        method: "DELETE",
        headers,
        signal: AbortSignal.timeout(this.timeoutMs)
      });
    } catch (err: any) {
      throw new EvidenceStorageUnavailableError(
        `Object storage unavailable during DELETE for '${storageKey}': ${err.message || "network error"}`
      );
    }

    if (res.status === 404) return false;
    if (res.status >= 200 && res.status < 300) return true;
    throw new EvidenceStorageUnavailableError(
      `Object storage DeleteObject failed with HTTP ${res.status}`
    );
  }

  async verifyIntegrity(storageKey: string, expectedSha256: string): Promise<boolean> {
    const item = await this.retrieve(storageKey);
    if (!item) return false;
    return item.sha256Digest.toLowerCase() === expectedSha256.toLowerCase();
  }
}
