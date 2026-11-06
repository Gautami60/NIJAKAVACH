# NIJAKAVACH (निजकवच)

> **Personal Data Exposure Discovery & Removal Management Platform**  
> *Evidence-First, Source-by-Source Privacy Engineering for Indian Consumers*

---

## 1. Product Overview

**NIJAKAVACH (निजकवच)** is an enterprise privacy technology platform designed to empower Indian consumers to audit and discover where their personal information—initially mobile telephone numbers—appears across supported public directories, data brokers, and lead aggregators, and to orchestrate lawful, evidence-backed removal and opt-out workflows.

### Core Product Journey

```
[DISCOVER] ───> [REVIEW] ───> [AUTHORISE] ───> [SUBMIT] ───> [TRACK] ───> [VERIFY]
```

1. **DISCOVER**: Asynchronous worker scans query lawful, public sources within rate-limits without bypassing access controls.
2. **REVIEW**: Consumers review findings alongside immutable point-in-time cryptographic evidence (DOM snippet, SHA-256 digest, S3 storage key).
3. **AUTHORISE**: User confirms match and signs a statutory electronic authorization under **Section 12 of the DPDP Act 2023** (Right to Correction and Erasure).
4. **SUBMIT**: Lawful removal request is formatted and dispatched via supported channel (API, webform, or compliance email).
5. **TRACK**: Tracks source ticket IDs, acknowledgments, and formal rejection notices.
6. **VERIFY**: Independent scheduled rechecks verify that data has truly been expunged, alerting the user immediately if data reappears.

> **CRITICAL ARCHITECTURAL DISTINCTION**:  
> A submitted request or source acknowledgement is **never** treated as a completed removal. Removal is only established after independent verification rechecks.

---

## 2. Technology Stack

- **Monorepo Engine**: pnpm workspaces + Turborepo
- **Frontend**: Next.js 14, React 18, Tailwind CSS, TypeScript
- **Backend**: Node.js 20/24 LTS, TypeScript 5.8 (Strict mode)
- **Primary Database**: PostgreSQL 16 (Logical schema isolation & least-privilege roles)
- **Cache & Coordination**: Redis 7 (Token bucket rate limiting, session revocation, Redlock)
- **Message Broker**: RabbitMQ 3.13 (Durable work queues, Topic exchanges, Dead-letter handling)
- **Evidence Storage**: MinIO / S3-Compatible Object Storage (Server-side AES256, presigned URLs)
- **Validation**: Zod 3.24 (Compile-time and runtime validation contracts)
- **Cryptography**: AES-256-GCM envelope encryption, Keyed HMAC-SHA256 indexing, Scrypt hashing

---

## 3. High-Level Project Structure

```
NIJAKAVACH/
├── apps/
│   ├── web/                         # Next.js 14 Responsive Web Application (Port 3000)
│   ├── api-gateway/                 # Reverse Proxy, Rate Limiting, Correlation IDs (Port 4000)
│   ├── identity-service/            # Accounts, Scrypt Passwords, JWT Tokens (Port 4001)
│   ├── user-service/                # PII Encryption, HMAC Indexing, DPDP Consent (Port 4002)
│   ├── source-registry-service/     # Supported Sources Catalog & Capabilities (Port 4003)
│   ├── discovery-service/           # Scan Scheduling & RabbitMQ Job Dispatch (Port 4004)
│   ├── case-management-service/     # Exposure Cases, S3 Presigned Evidence URLs (Port 4005)
│   ├── removal-workflow-service/    # DPDP Sec 12 Statutory Notices & Submissions (Port 4006)
│   ├── verification-service/        # Independent Recheck & Relisting Surveillance (Port 4007)
│   ├── notification-service/        # Transactional Notifications & Preferences (Port 4008)
│   ├── audit-service/               # Tamper-Evident SHA-256 Hash-Chained Ledger (Port 4009)
│   └── source-workers/              # Asynchronous Worker Daemon for External Sources (Port 4010)
│
├── packages/
│   ├── shared-types/                # Domain enums (ExposureLifecycleState, StatutoryBasis)
│   ├── validation/                  # Zod validation schemas (E.164 phone, UUID, email)
│   ├── contracts/                   # REST API request/response typed contracts
│   ├── event-contracts/             # CloudEvents v1.0 envelopes, payloads & outbox contracts
│   ├── security/                    # AES-256-GCM, HMAC fingerprinting, Scrypt, JWTs
│   ├── config/                      # Fail-fast Zod environment configuration
│   ├── logger/                      # Structured JSON logger with automated PII redaction
│   ├── observability/               # Health check aggregator & correlation ID generator
│   └── test-utils/                  # Mock fixtures and assertion helpers
│
├── infrastructure/
│   ├── docker/docker-compose.yml    # Canonical infrastructure stack
│   ├── postgres/init-schemas.sql    # 9 isolated schemas & least-privilege roles
│   └── rabbitmq/definitions.json    # Durable queues, DLX exchanges, and bindings
│
├── docs/
│   └── ARCHITECTURE.md              # Consolidated Master System Architecture & ADRs
│
├── scripts/
│   ├── init-db.ts                   # Schema and role verification runner
│   └── seed-db.ts                   # Initial directory catalog seeder
│
├── .env.example
├── .gitignore
├── pnpm-workspace.yaml
├── turbo.json
├── package.json
├── tsconfig.base.json
├── README.md
└── SECURITY.md
```

---

## 4. Prerequisites

Ensure your host environment satisfies:
- **Node.js**: `v20.x` or `v24.x` LTS
- **pnpm**: `v10.x` or `v12.x` (`npm install -g pnpm`)
- **Docker Engine**: `v24.0+` with Docker Compose v2.x
- **Git**

---

## 5. Installation Instructions

```bash
# Clone the repository
git clone https://github.com/Gautami60/NIJAKAVACH.git
cd NIJAKAVACH

# Install all workspace dependencies
pnpm install
```

---

## 6. Environment Configuration

Copy the example environment file to `.env`:

```bash
cp .env.example .env
```

Key environment settings configured in `.env.example`:
- `JWT_SECRET`: Minimum 32-character secret for user session tokens.
- `AES_256_GCM_ENCRYPTION_KEY`: 64-hex-character (32-byte) key for envelope encryption at rest.
- `HMAC_PEPPER_SECRET`: High-entropy pepper for deterministic phone number indexing.
- `INTERNAL_SERVICE_API_KEY`: Inter-service service-to-service header key.
- `DATABASE_URL`: PostgreSQL connection string.
- `REDIS_URL`: Redis connection string with auth.
- `RABBITMQ_URL`: AMQP broker connection string.
- `S3_ENDPOINT`: S3 / MinIO API URL (default: `http://localhost:9000`).

---

## 7. Local Infrastructure Startup

Start the canonical Docker Compose stack (PostgreSQL 16, Redis 7, RabbitMQ 3.13, and MinIO S3):

```bash
# Launch containers in background
pnpm infra:up

# Check container health status
pnpm infra:status

# Stop containers when finished
pnpm infra:down
```

Direct Docker command:
```bash
docker compose -f infrastructure/docker/docker-compose.yml up -d
```

### Local Infrastructure Dashboard & Port Access

| Service | Host Port | Web Dashboard / Protocol | Default Credentials |
| :--- | :--- | :--- | :--- |
| **PostgreSQL 16** | `5432` | TCP (SQL) | `postgres` / `postgres_dev_password` |
| **Redis 7** | `6379` | TCP (RESP) | Auth: `redis_dev_secret` |
| **RabbitMQ 3.13** | `5672` (AMQP), `15672` (UI) | `http://localhost:15672` | `nijakavach` / `rabbit_dev_password` |
| **MinIO (S3)** | `9000` (API), `9001` (Console) | `http://localhost:9001` | `minioadmin` / `minioadmin` |

### Windows Local Setup Instructions (When Docker / PostgreSQL Offline)

If Docker Desktop or PostgreSQL is not currently installed or running on your Windows host:

#### Option 1: Install Docker Desktop on Windows (Recommended)
1. Download and install Docker Desktop for Windows from [docker.com](https://www.docker.com/products/docker-desktop/).
2. Enable WSL 2 integration during setup.
3. Start Docker Desktop and launch infrastructure:
   ```powershell
   pnpm infra:up
   pnpm db:migrate
   ```

#### Option 2: Standalone PostgreSQL 16 via Winget
1. Install PostgreSQL 16:
   ```powershell
   winget install PostgreSQL.PostgreSQL.16
   ```
2. Set default `postgres` password to `postgres_dev_password`:
   ```powershell
   psql -U postgres -c "ALTER USER postgres WITH PASSWORD 'postgres_dev_password';"
   psql -U postgres -c "CREATE DATABASE nijakavach_dev;"
   ```
3. Run global bootstrap migrations:
   ```powershell
   pnpm db:migrate
   ```

---

## 8. Database Architecture & Migrations

NIJAKAVACH partitions data into 9 isolated PostgreSQL schemas (`identity`, `user_consent`, `sources`, `discovery`, `cases`, `removals`, `verification`, `notifications`, `audit`) with non-overlapping database roles, zero cross-schema foreign keys, and dedicated transactional outbox tables:

```bash
# Verify and apply database schema initialization and DDL migrations
pnpm db:migrate

# Seed initial verified Indian directory sources into the catalog
pnpm db:seed

# Run database invariant tests (verifies zero cross-schema FKs, UUID PKs, HMAC lookups, AES encryption)
pnpm --filter @nijakavach/test-utils test
```

Migration files located in `infrastructure/postgres/migrations/`:
- `001_initial_schema_and_roles.sql`: Logical schemas and least-privilege service roles (`identity_svc_role`, `sources_svc_role`, etc.).
- `002_core_domain_tables.sql`: 34 domain tables, check constraints, indexes, and transactional outbox tables.
- `003_source_registry_capabilities.sql`: Enterprise metadata, capability verification, evidence tracking, safe integrations, and removal procedures for schema `sources`.
- `004_core_persistence_extensions.sql`: Schema extensions for identity accounts (`full_name`, `roles`), user identifiers & authorizations (`verification_code`, `status`, `revocation_reason`), and dedicated per-schema migration ledgers (`identity.schema_migrations`, `user_consent.schema_migrations`, `audit.schema_migrations`).
- `005_service_role_grants_and_invariants.sql`: Least-privilege table grants, append-only rules for `audit_svc_role`, default privileges, and central migration ledger (`public.schema_migrations`).
- `006_discovery_domain_extensions.sql`: Discovery engine domain tables (`discovery.scans`, `discovery.source_checks`, `discovery.scan_results`, `discovery.outbox_messages`, `discovery.schema_migrations`), enum checks, and least-privilege role permissions for `discovery_svc_role`.
- `007_execution_hardening_and_idempotency.sql`: Distributed execution hardening: outbox message claim tracking (`claimed_at`, `claimed_by`, `claim_expires_at`, `PROCESSING` status), durable worker job execution tracking (`discovery.worker_job_executions` with state machine `RECEIVED`, `PROCESSING`, `SUCCEEDED`, `RETRYABLE_FAILURE`, `TERMINAL_FAILURE`), lease expiration tracking, and role grants.
- `008_exposure_cases_and_observations.sql`: Exposure case management: point-in-time discovery observations (`cases.exposure_observations`), case review lifecycle states (`NEEDS_REVIEW`, `CONFIRMED`, `DISMISSED_AS_FALSE_POSITIVE`, `UNCERTAIN`), idempotent user/source/fingerprint unique constraint, evidence snapshot references, and `cases.schema_migrations`.
- `seeds/dev-seed.sql`: Catalog of verified Indian directories and compliance policies.

### Migration Ownership & Concurrency Protection Model

NIJAKAVACH strictly decouples **Global Infrastructure Migrations** from **Service-Owned Migrations**:

1. **Global Infrastructure Bootstrap (`pnpm db:migrate`)**:
   - Executed using the administrative database role (`postgres` / DBA).
   - Concurrency protected by PostgreSQL advisory lock (`SELECT pg_advisory_lock(184920412)`).
   - Tracks version history and SHA-256 content checksums in `public.schema_migrations`.
   - Provisions 9 logical schemas, least-privilege roles, foundational tables, and default privileges (`001` through `005`).
   - Restricted service runtime roles **never** execute global bootstrap DDL.

2. **Service-Owned Migrations (Runtime Service Migrators)**:
   - Each service migrator (`IdentityMigrator`, `UserConsentMigrator`, `AuditMigrator`, `SourceRegistryMigrator`, `DiscoveryMigrator`, `CaseManagementMigrator`) verifies baseline readiness.
   - Concurrency protected by dedicated per-service advisory locks:
     - Identity Service: Advisory Lock `2001001` (`identity.schema_migrations`)
     - User & Consent Service: Advisory Lock `2002002` (`user_consent.schema_migrations`)
     - Audit Service: Advisory Lock `2003003` (`audit.schema_migrations`)
     - Source Registry Service: Advisory Lock `2004004` (`sources.schema_migrations`)
     - Discovery Service: Advisory Lock `2005005` (`discovery.schema_migrations`)
     - Case Management Service: Advisory Lock `2006006` (`cases.schema_migrations`)
   - Manages and applies **only** service-specific domain migrations within its assigned schema.

### Core Services PostgreSQL Configuration & Least-Privilege Scoping

All core services feature production-grade PostgreSQL persistence with dedicated connection pools, parameterized SQL queries, explicit transaction boundaries (`withTransaction`), and independent schema-level migrators.

| Service | Schema | Restricted Role | Default Connection String | Migrator Tracker | Advisory Lock ID |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Identity Service** | `identity` | `identity_svc_role` | `postgresql://identity_svc_role:identity_dev_pwd@localhost:5432/nijakavach_dev?schema=identity` | `identity.schema_migrations` | `2001001` |
| **User & Consent Service** | `user_consent` | `user_svc_role` | `postgresql://user_svc_role:user_dev_pwd@localhost:5432/nijakavach_dev?schema=user_consent` | `user_consent.schema_migrations` | `2002002` |
| **Audit Service** | `audit` | `audit_svc_role` | `postgresql://audit_svc_role:audit_dev_pwd@localhost:5432/nijakavach_dev?schema=audit` | `audit.schema_migrations` | `2003003` |
| **Source Registry Service** | `sources` | `sources_svc_role` | `postgresql://sources_svc_role:sources_dev_pwd@localhost:5432/nijakavach_dev?schema=sources` | `sources.schema_migrations` | `2004004` |
| **Discovery Service** | `discovery` | `discovery_svc_role` | `postgresql://discovery_svc_role:discovery_dev_pwd@localhost:5432/nijakavach_dev?schema=discovery` | `discovery.schema_migrations` | `2005005` |
| **Case Management Service** | `cases` | `cases_svc_role` | `postgresql://cases_svc_role:cases_dev_pwd@localhost:5432/nijakavach_dev?schema=cases` | `cases.schema_migrations` | `2006006` |

#### Environment Variables
- `DATABASE_URL` or `<SERVICE>_DB_URL`: Dedicated connection string per service role.
- `USE_POSTGRES`: Defaults to `true` (or automatically active when database connection is established).
- `NODE_ENV`: In `production`, services **strictly reject** in-memory fallbacks and report 503 DOWN on `/ready` if PostgreSQL is unreachable.

#### Testing Persistence Across Core Services
```bash
# Run Identity Service persistence tests
pnpm --filter @nijakavach/identity-service test

# Run User & Consent Service persistence tests
pnpm --filter @nijakavach/user-service test

# Run Audit Service persistence tests
pnpm --filter @nijakavach/audit-service test

# Run Source Registry Service persistence tests
pnpm --filter @nijakavach/source-registry-service test

# Run Discovery Service foundation & persistence tests
pnpm --filter @nijakavach/discovery-service test

# Run Source Workers execution, circuit breaker & RabbitMQ tests
pnpm --filter @nijakavach/source-workers test

# Run Case Management Service domain, review pipeline & persistence tests
pnpm --filter @nijakavach/case-management-service test
```

---

## 9. Development Commands

Run all services and the Next.js web application concurrently:

```bash
# Launch the full monorepo in development mode
pnpm dev
```

Or run targeted services individually:

```bash
# Next.js Web Frontend (Port 3000)
pnpm --filter @nijakavach/web dev

# API Gateway / BFF (Port 4000)
pnpm --filter @nijakavach/api-gateway dev

# Identity Service (Port 4001)
pnpm --filter @nijakavach/identity-service dev

# User & Consent Service (Port 4002)
pnpm --filter @nijakavach/user-service dev
```

### Service Port & Health Check Matrix

Every service exposes a standardized `/health` (liveness probe) and `/ready` (dependency readiness probe) endpoint:

| Service | Port | Liveness Probe | Readiness Probe | Direct Access Policy |
| :--- | :--- | :--- | :--- | :--- |
| **Web Frontend** | `3000` | `http://localhost:3000` | N/A | Public |
| **API Gateway** | `4000` | `http://localhost:4000/health` | `http://localhost:4000/ready` | Public ingress |
| **Identity Service** | `4001` | `http://localhost:4001/health` | `http://localhost:4001/ready` | Internal key required (`X-Internal-Service-Key`) |
| **User & Consent Service** | `4002` | `http://localhost:4002/health` | `http://localhost:4002/ready` | Internal key required (`X-Internal-Service-Key`) |
| **Source Registry Service** | `4003` | `http://localhost:4003/health` | `http://localhost:4003/ready` | Internal key required (`X-Internal-Service-Key`) |
| **Discovery Service** | `4004` | `http://localhost:4004/health` | `http://localhost:4004/ready` | Internal key required (`X-Internal-Service-Key`) |
| **Case Management Service** | `4005` | `http://localhost:4005/health` | `http://localhost:4005/ready` | Internal key required (`X-Internal-Service-Key`) |
| **Removal Workflow Service**| `4006` | `http://localhost:4006/health` | `http://localhost:4006/ready` | Internal key required (`X-Internal-Service-Key`) |
| **Verification Service** | `4007` | `http://localhost:4007/health` | `http://localhost:4007/ready` | Internal key required (`X-Internal-Service-Key`) |
| **Notification Service** | `4008` | `http://localhost:4008/health` | `http://localhost:4008/ready` | Internal key required (`X-Internal-Service-Key`) |
| **Audit Service** | `4009` | `http://localhost:4009/health` | `http://localhost:4009/ready` | Internal key required (`X-Internal-Service-Key`) |
| **Source Workers Daemon** | `4010` | `http://localhost:4010/health` | `http://localhost:4010/ready` | Internal key required (`X-Internal-Service-Key`) |

### API Gateway Route Mapping & Security

All client traffic routes through the API Gateway (`http://localhost:4000`). Direct requests to internal microservices without a valid internal service key are blocked with HTTP 403 Forbidden.

| Gateway Route Prefix | Target Downstream Service | Auth Required | Rewrite Target |
| :--- | :--- | :--- | :--- |
| `/api/v1/identity` | `apps/identity-service:4001` | No (endpoints self-authenticate) | `/v1/identity` |
| `/api/v1/users` | `apps/user-service:4002` | Yes (Bearer JWT) | `/v1/users` |
| `/api/v1/consents` | `apps/user-service:4002` | Yes (Bearer JWT) | `/v1/consents` |
| `/api/v1/authorisations` | `apps/user-service:4002` | Yes (Bearer JWT) | `/v1/authorisations` |
| `/api/v1/sources` | `apps/source-registry-service:4003` | Public for `GET` (redacted catalogue); Admin Bearer JWT (`SYSTEM_ADMIN` / `COMPLIANCE_OFFICER`) for mutations | `/v1/sources` |
| `/api/v1/scans` | `apps/discovery-service:4004` | Yes (Bearer JWT) | `/v1/scans` |
| `/api/v1/cases` | `apps/case-management-service:4005` | Yes (Bearer JWT) | `/v1/cases` |
| `/api/v1/removals` | `apps/removal-workflow-service:4006` | Yes (Bearer JWT) | `/v1/removals` |
| `/api/v1/verification` | `apps/verification-service:4007` | Yes (Bearer JWT) | `/v1/verifications` |

**Security Controls Enforced by Gateway**:
- **Sliding-Window Rate Limiter**: 100 requests / minute per IP (returns `429 Too Many Requests` with `Retry-After`).
- **Max Body Size Limit**: 1MB maximum payload (returns `413 Payload Too Large`).
- **Request Timeouts**: 10s request timeout guard (returns `504 Gateway Timeout`).
- **Header Sanitization**: Gateway unconditionally strips client-injected `X-User-Id`, `X-User-Roles`, and `X-Internal-Service-Key` headers before proxying, injecting authenticated user claims from the verified JWT.
- **Security Headers**: Standard injection of `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Content-Security-Policy: default-src 'none'`, and `X-Correlation-Id`.

---

## 10. Testing Commands

Run automated tests across backend foundation modules:

```bash
# Run Discovery Engine Foundation tests (lifecycle, consent gates, evidence digests, synthetic adapter, outbox)
pnpm --filter @nijakavach/discovery-service test

# Run Source Workers tests (job consumer, circuit breaker, idempotency tracker, retry backoff, AMQP)
pnpm --filter @nijakavach/source-workers test

# Run Source Registry Service tests (catalogue, capabilities, evidence verification, procedures)
pnpm --filter @nijakavach/source-registry-service test

# Run Audit Service tests (SHA-256 hash chaining, immutable append-only ledger, tamper detection)
pnpm --filter @nijakavach/audit-service test

# Run Identity Service tests (registration, Scrypt, email verification, login, refresh rotation, password reset)
pnpm --filter @nijakavach/identity-service test

# Run User & Consent Service tests (profiles, phone normalization, AES-256-GCM, HMAC, DPDP consent, authorisations, erasure)
pnpm --filter @nijakavach/user-service test

# Run API Gateway foundation tests (routing, auth guard, rate limiter, header sanitization)
pnpm --filter @nijakavach/api-gateway test

# Run Security Package tests (AES-256-GCM, HMAC-SHA256, Scrypt, JWT, E.164 normalization)
pnpm --filter @nijakavach/security test

# Run Database and Service Communication invariants (CloudEvents, Outbox, Backoff, Timing-safe keys)
pnpm --filter @nijakavach/test-utils test

# Run strict TypeScript type checks across all backend targets
pnpm --filter "!@nijakavach/web" typecheck
```

---

## 11. Build Commands

Compile all shared packages, service entrypoints, and the Next.js production bundle:

```bash
# Build all packages with Turborepo caching
pnpm build
```

---

## 12. Troubleshooting

### Port Conflicts
- If a port like `4000` or `5432` is already occupied, stop the existing local processes or modify the port variable in `.env`.

### Docker Compose Healthcheck Timing
- If PostgreSQL or MinIO takes longer to initialize on slower machines, wait 15 seconds after `pnpm infra:up` before running `pnpm db:migrate`.

### Turborepo Cache Reset
- If you encounter cached artifact discrepancies during development, run:
  ```bash
  npx turbo clean
  ```

---

## 13. Security and Architecture Reference

For complete architectural specifications, C4 diagrams, STRIDE threat models, and architectural decisions, refer to:
- **[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)**: Consolidated System Architecture, Microservices, Security, and ADRs.
- **[SECURITY.md](SECURITY.md)**: Vulnerability Disclosure Policy & Cryptographic Tenets.