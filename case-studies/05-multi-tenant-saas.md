# Case Study 5: Multi-tenant SaaS

[Back to the README](../README.md) · Previous case study: [Flash Sale](04-flash-sale.md)

Design a multi-tenant SaaS in Laravel: an invoicing and inventory product for small businesses, where each business (tenant) has its own users, customers, invoices and files. It starts with 50 tenants on one server and should grow to 10,000, including a few large customers who need more isolation. This is the most common architecture question for Laravel freelancers and product teams.

Chapters used: [Caching](../docs/02-caching.md), [Queues](../docs/03-queues.md), [Sharding Basics](../docs/06-sharding.md), [Rate Limiting](../docs/07-rate-limiting.md), [File Storage](../docs/08-file-storage.md), [Search](../docs/09-search.md), [Observability](../docs/10-observability.md).

## Requirements

**Functional**

- Tenants sign up, get a subdomain (`acme.app.example.com`) and optionally a custom domain.
- Each tenant manages users and roles, customers, products, invoices (in PKR and other currencies) and uploaded files.
- Plans with limits: number of users, invoices per month, storage, API requests.
- Tenant-level settings: logo, invoice numbering, tax settings, language (English or Urdu).
- Exports and reports per tenant.

**Non-functional**

- **Isolation**: a tenant must never see another tenant's data. This is the number one requirement.
- **Noisy neighbours**: one tenant's huge import must not slow down everyone else.
- **Scalability** from 50 to 10,000 tenants without a rewrite.
- **Per-tenant operations**: backup and restore one tenant, delete a tenant completely, move a large tenant to dedicated infrastructure.

## Capacity estimates

- 10,000 tenants, average 5 active users each: 50,000 users, perhaps 5,000 active at the busiest hour.
- Requests: 5,000 active users times a request every 10 seconds is about **500 requests per second** at peak.
- Data: an average tenant has 20,000 invoices with items, around 100 MB with indexes; 10,000 tenants is about **1 TB** in total. Heavy-tailed: the top 1% of tenants may hold 30% of the data.
- Files: invoices as PDFs and uploaded receipts, perhaps 2 GB per tenant on average: **20 TB** in object storage.

The averages fit a large database server; the skew (a few very large tenants) is what drives the design.

## API design

```http
GET /api/invoices?status=unpaid&cursor=eyJpZCI6MTIzfQ
Host: acme.app.example.com
Authorization: Bearer <token>

200 OK
{"data": [{"id": "01JF...", "number": "INV-2026-0042", "customer": "Al-Noor Traders", "total": "125000.00", "currency": "PKR"}], "next_cursor": "..."}
```

The tenant is identified by the host (subdomain or custom domain) for the web app, and by the API token for the API. **The tenant id never comes from a request parameter** that the client could change.

## Data model

```mermaid
erDiagram
  TENANTS ||--o{ DOMAINS : has
  TENANTS ||--o{ USERS : employs
  TENANTS ||--o{ CUSTOMERS : serves
  TENANTS ||--o{ INVOICES : issues
  CUSTOMERS ||--o{ INVOICES : receives
  INVOICES ||--|{ INVOICE_ITEMS : contains
  TENANTS {
    bigint id PK
    varchar slug UK
    varchar plan
    varchar shard "db connection name"
    json settings
  }
  DOMAINS {
    bigint id PK
    bigint tenant_id FK
    varchar domain UK
  }
  INVOICES {
    char id PK "ULID"
    bigint tenant_id FK
    bigint customer_id FK
    varchar number
    varchar status
    decimal total
    char currency
  }
  INVOICE_ITEMS {
    bigint id PK
    char invoice_id FK
    varchar description
    decimal quantity
    decimal unit_price
  }
```

Every tenant-owned table has `tenant_id`, and every index used by queries starts with it: `(tenant_id, status, created_at)`, and unique keys such as `(tenant_id, number)` for invoice numbers.

## High-level design

There are three common isolation models:

| Model | How | Isolation | Cost and effort | Fits |
| --- | --- | --- | --- | --- |
| Shared database, shared tables | `tenant_id` column on every table | Logical (application enforced) | Cheapest, simplest migrations | Many small tenants |
| Shared server, database per tenant | One database per tenant on shared servers | Strong data isolation, easy per-tenant backup | Migrations run N times, many connections | Fewer, larger tenants, compliance needs |
| Dedicated infrastructure | Own database server (and maybe app servers) per tenant | Full | Most expensive | Enterprise customers |

A practical path: **start with shared tables**, keep a `shard` column on `tenants` from day one, and move large tenants to their own database later. The application routes each request to the tenant's connection.

```mermaid
flowchart LR
  U["Users of tenant acme"] --> LB["Load balancer"]
  LB --> APP["Laravel app"]
  APP --> ID["Identify tenant (domain or token)"]
  ID --> DIR[("Central DB: tenants, domains, plans")]
  ID --> CTX["Tenant context: db connection, cache prefix, storage path, queue tags"]
  CTX --> S1[("Shared DB: small tenants")]
  CTX --> S2[("Shared DB 2")]
  CTX --> D1[("Dedicated DB: large tenant")]
  CTX --> OS[("Object storage: tenants/{id}/...")]
  CTX --> SE[("Search: tenant_id filter")]
```

## Deep dives

### Enforcing isolation in Laravel

Relying on every developer to remember `where('tenant_id', ...)` will eventually fail. Enforce it in one place with a global scope and automatic assignment on create.

```php
<?php

namespace App\Models\Concerns;

use App\Support\CurrentTenant;
use Illuminate\Database\Eloquent\Builder;
use Illuminate\Database\Eloquent\Model;
use LogicException;

trait BelongsToTenant
{
    public static function bootBelongsToTenant(): void
    {
        static::addGlobalScope('tenant', function (Builder $query) {
            $tenantId = app(CurrentTenant::class)->id();

            if ($tenantId === null) {
                throw new LogicException('No tenant in context: refusing to run an unscoped tenant query.');
            }

            $query->where($query->getModel()->getTable().'.tenant_id', $tenantId);
        });

        static::creating(function (Model $model) {
            $model->tenant_id ??= app(CurrentTenant::class)->id();
        });
    }
}
```

```php
<?php

namespace App\Http\Middleware;

use App\Models\Domain;
use App\Support\CurrentTenant;
use Closure;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\Cache;
use Illuminate\Support\Facades\Context;
use Symfony\Component\HttpFoundation\Response;

class IdentifyTenant
{
    public function __construct(private CurrentTenant $tenant)
    {
    }

    public function handle(Request $request, Closure $next): Response
    {
        $tenantId = Cache::remember('domain:'.$request->getHost(), now()->addMinutes(10), function () use ($request) {
            return Domain::where('domain', $request->getHost())->value('tenant_id');
        });

        abort_if($tenantId === null, 404);

        $this->tenant->set($tenantId); // also switches DB connection, cache prefix and storage root
        Context::add('tenant_id', $tenantId); // carried into logs and queued jobs

        return $next($request);
    }
}
```

Throwing when no tenant is set is deliberate: a missing context should fail loudly, not silently return every tenant's data. Admin and cross-tenant code uses `withoutGlobalScope('tenant')` explicitly, which makes it easy to review.

Isolation must cover more than the database:

- **Cache**: prefix keys with the tenant (`tenant:15:settings`), or set a per-tenant cache prefix.
- **Files**: store under `tenants/{id}/...` and authorise every download ([File Storage](../docs/08-file-storage.md)).
- **Queues**: jobs must restore the tenant context before running. Laravel's `Context` and tenancy packages handle this; test it.
- **Search**: always filter by `tenant_id` (or use one index per large tenant), and generate tenant-scoped search keys if the frontend queries the engine directly ([Search](../docs/09-search.md)).
- **Tests**: a test suite that creates two tenants and asserts that tenant A cannot read, update or download tenant B's records, for every resource.

Packages such as `stancl/tenancy` and `spatie/laravel-multitenancy` implement tenant identification, switching and isolation for these concerns.

### Noisy neighbours

```mermaid
sequenceDiagram
  participant T1 as Tenant A (import 200k rows)
  participant App as Laravel
  participant Q as Queues
  participant T2 as Tenant B (normal use)
  T1->>App: upload CSV import
  App->>Q: batch of chunk jobs on queue "imports"
  Note over Q: imports queue has its own limited workers
  T2->>App: create invoice
  App-->>T2: fast response (web tier unaffected)
  loop per chunk
    Q->>App: process 500 rows (rate limited per tenant)
  end
  App-->>T1: import finished notification
```

- **Rate limit per tenant and per plan** on the API and on expensive actions ([Rate Limiting](../docs/07-rate-limiting.md)).
- **Separate queues** for heavy work (imports, exports, PDF generation) with their own workers, and per-tenant concurrency limits (`WithoutOverlapping` keyed by tenant, or `Redis::funnel()`), so one tenant's 200,000-row import cannot occupy every worker.
- **Query limits**: cursor pagination everywhere, maximum page sizes, and timeouts on report queries; run heavy reports on a replica.
- **Quotas**: enforce plan limits (storage, invoices per month) and show usage in the UI.
- **Per-tenant metrics**: requests, queue time and query time tagged by tenant, so you can see who is noisy ([Observability](../docs/10-observability.md)).

### Growing: moving a tenant to its own database

Because every tenant has a `shard` value and the app resolves the connection per request (see [Sharding Basics](../docs/06-sharding.md)), moving a large tenant is an operational task, not a rewrite:

1. Create the dedicated database and run migrations on it.
2. Copy the tenant's rows (all tables, filtered by `tenant_id`) while the tenant keeps working, then put the tenant into a short maintenance mode and copy the final changes.
3. Update `tenants.shard` and clear the cached tenant lookup.
4. Verify, end maintenance mode, and delete the old rows later.

Migrations now run across all tenant databases: run them per connection in a loop, make them backward compatible (expand and contract), and keep a record of which databases are on which version.

### Per-tenant backup, restore and deletion

- **Shared tables**: a per-tenant export job (all rows by `tenant_id` plus files under `tenants/{id}/`) gives tenants a data export and you a per-tenant backup. Restoring a single tenant into shared tables is delicate: practise it.
- **Database per tenant**: backup and restore per tenant is natural.
- **Deletion**: deleting a tenant means rows in every table, files, search documents, cache keys and backups (per your retention policy). Write it as one tested job, and keep a short grace period before the hard delete.

## Failure modes

| Failure | Effect | Mitigation |
| --- | --- | --- |
| Missing tenant scope in a query | Data leak between tenants | Global scope that throws without context, isolation tests, code review of `withoutGlobalScope` |
| Job runs without tenant context | Writes to the wrong tenant or fails | Restore context in job middleware; fail when absent |
| One tenant's import or report | Slow app for everyone | Separate queues, per-tenant concurrency and rate limits, replicas for reports |
| Shared database outage | All tenants on that shard down | Replicas and failover; large tenants on separate shards limit the blast radius |
| Migration fails on some tenant databases | Mixed schema versions | Backward-compatible migrations, per-database tracking, retries |
| Cache key without tenant prefix | Tenant sees another tenant's settings | Tenant-aware cache prefix by default |

## Trade-offs

- **Shared tables vs database per tenant**: shared tables are cheaper and simpler to migrate and query across tenants (analytics, admin); per-tenant databases give stronger isolation and easier per-tenant backup and deletion at the cost of operational overhead. A hybrid (shared by default, dedicated for large or regulated tenants) captures most benefits.
- **Subdomains vs path-based tenants**: subdomains look professional and isolate cookies, but need wildcard DNS and certificates, and custom domains need certificate automation.
- **Package vs custom tenancy**: packages save time and cover queues, cache and storage; custom code is simpler to understand for a shared-tables-only design.
- **ULIDs vs auto-increment ids**: ULIDs make moving tenants between databases painless and do not reveal how many invoices other tenants have.

## Key takeaways

- Isolation is the top requirement: enforce the tenant scope centrally and fail loudly without a tenant context.
- Isolate everything, not just tables: cache keys, files, queues, search and logs.
- Start with shared tables, store a shard per tenant from day one, and move large tenants to dedicated databases when needed.
- Control noisy neighbours with per-tenant rate limits, quotas, separate queues and per-tenant metrics.
- Plan per-tenant export, restore and deletion as first-class, tested operations.

[Back to the README](../README.md) · Previous case study: [Flash Sale](04-flash-sale.md)
