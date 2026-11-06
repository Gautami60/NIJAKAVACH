import { describe, test, before, after } from "node:test";
import * as assert from "node:assert";
import * as http from "node:http";
import { createAuditServer } from "./main";

describe("Audit Service Implementation Tests", () => {
  let server: http.Server;
  let serverPort: number;
  const internalApiKey = "test-internal-api-key-audit-999";

  const headers = {
    "Content-Type": "application/json",
    "x-internal-service-key": internalApiKey
  };

  before(async () => {
    const instance = createAuditServer({ internalApiKey });
    server = instance.server;
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => {
        serverPort = (server.address() as any).port;
        resolve();
      });
    });
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  test("1. Liveness and Readiness probes operate cleanly", async () => {
    const resHealth = await fetch(`http://127.0.0.1:${serverPort}/health`);
    assert.strictEqual(resHealth.status, 200);

    const resReady = await fetch(`http://127.0.0.1:${serverPort}/ready`, { headers });
    assert.strictEqual(resReady.status, 200);
  });

  test("2. Appending audit event preserves SHA-256 cryptographic chain", async () => {
    const res = await fetch(`http://127.0.0.1:${serverPort}/v1/audit/events`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        actorType: "USER",
        actorId: "user-123",
        action: "TEST_ACTION_EXECUTE",
        entityType: "Account",
        entityId: "acc-123",
        correlationId: "corr-audit-001"
      })
    });

    assert.strictEqual(res.status, 201);
    const body = (await res.json()) as any;
    assert.strictEqual(body.success, true);
    assert.ok(body.data.blockHash);
    assert.ok(body.data.previousBlockHash);
  });

  test("3. Audit chain verification confirms cryptographic integrity", async () => {
    const res = await fetch(`http://127.0.0.1:${serverPort}/v1/audit/verify-chain`, { headers });
    assert.strictEqual(res.status, 200);
    const body = (await res.json()) as any;
    assert.strictEqual(body.success, true);
    assert.strictEqual(body.data.chainValid, true);
    assert.ok(body.data.totalBlocks >= 2);
  });

  test("4. Missing internal service key is strictly rejected with 403 Forbidden", async () => {
    const res = await fetch(`http://127.0.0.1:${serverPort}/v1/audit/logs`);
    assert.strictEqual(res.status, 403);
  });
});
