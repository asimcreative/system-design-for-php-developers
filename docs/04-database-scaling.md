# 4. Database Scaling

[Back to the README](../README.md) · Previous: [Queues and Background Jobs](03-queues.md) · Next: [Read Replicas](05-read-replicas.md)

The database is where most PHP applications hit their first real scaling wall. The good news: the first ten times of improvement usually come from indexes, better queries and less work per request, not from new infrastructure. This chapter goes through those steps in the order you should try them.

## In this chapter

- [The scaling ladder](#the-scaling-ladder)
- [Indexes and EXPLAIN](#indexes-and-explain)
- [Eliminating N+1 queries](#eliminating-n1-queries)
- [Pagination that scales](#pagination-that-scales)
- [Write less, write smarter](#write-less-write-smarter)
- [Connections and timeouts](#connections-and-timeouts)
- [Partitioning and archiving](#partitioning-and-archiving)
- [Zero-downtime migrations](#zero-downtime-migrations)

## The scaling ladder

Climb one step at a time and measure after each one. Most applications never need the top rungs.

```mermaid
flowchart BT
  A["1. Indexes and query fixes"] --> B["2. Cache hot reads (Redis)"]
  B --> C["3. Move slow writes to queues"]
  C --> D["4. Bigger database server, tuned InnoDB"]
  D --> E["5. Read replicas"]
  E --> F["6. Partitioning and archiving old data"]
  F --> G["7. Split by feature or tenant (sharding)"]
```

Before changing anything, find the actual slow queries: enable the MySQL slow query log (`long_query_time = 0.5`), use Laravel Pulse's slow queries card, or Telescope locally. Optimise the queries that cost the most in total (frequency times duration), not only the slowest single query.

## Indexes and EXPLAIN

An index lets MySQL find rows without scanning the whole table. Without the right index, a query that takes 1 ms on 1,000 rows takes seconds on 10 million.

```sql
-- Orders page: the customer's recent orders
SELECT id, status, total, created_at
FROM orders
WHERE customer_id = 1842 AND status <> 'cancelled'
ORDER BY created_at DESC
LIMIT 20;

-- A composite index that matches the filter and the sort
CREATE INDEX orders_customer_created_idx ON orders (customer_id, created_at);

EXPLAIN SELECT id, status, total, created_at
FROM orders
WHERE customer_id = 1842 AND status <> 'cancelled'
ORDER BY created_at DESC
LIMIT 20;
```

When reading `EXPLAIN`, look at:

- **`type`**: `ALL` means a full table scan. `ref`, `range` and `const` are good.
- **`key`**: which index MySQL chose (`NULL` means none).
- **`rows`**: how many rows MySQL expects to examine. Compare it with how many you return.
- **`Extra`**: `Using filesort` or `Using temporary` on large result sets is a warning sign; `Using index` means the index alone answered the query (a covering index).

Index rules that cover most cases:

- **Equality columns first, then range or sort columns**: `(customer_id, created_at)` for "this customer, newest first".
- **Leftmost prefix**: an index on `(a, b, c)` helps queries on `a`, `a, b` and `a, b, c`, but not on `b` alone.
- **Functions on columns disable the index**: `WHERE DATE(created_at) = '2026-12-16'` cannot use an index on `created_at`; use a range instead. In Laravel, `whereDate()` produces `DATE(...)`, so prefer `whereBetween('created_at', [$start, $end])` on big tables.
- **Leading wildcards cannot use B-tree indexes**: `LIKE '%shirt%'` scans the table. See [Search](09-search.md).
- **Every index slows down writes** and uses memory. Remove unused ones.

In migrations:

```php
<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\Schema;

return new class extends Migration
{
    public function up(): void
    {
        Schema::table('orders', function (Blueprint $table) {
            $table->index(['customer_id', 'created_at']);
            $table->index(['status', 'created_at']);
        });
    }

    public function down(): void
    {
        Schema::table('orders', function (Blueprint $table) {
            $table->dropIndex(['customer_id', 'created_at']);
            $table->dropIndex(['status', 'created_at']);
        });
    }
};
```

## Eliminating N+1 queries

An N+1 query happens when you load a list and then run one extra query per item for a relation. It hides well in Blade templates and API resources.

```php
<?php

use App\Models\Order;
use Illuminate\Database\Eloquent\Model;

// 1 query for orders + 1 query per order for the customer + 1 per order for items
$orders = Order::latest()->limit(50)->get();

// 3 queries in total, regardless of the number of orders
$orders = Order::with(['customer:id,name,phone', 'items.product:id,name'])
    ->withCount('items')
    ->latest()
    ->limit(50)
    ->get();

// In AppServiceProvider::boot(): throw in development when a relation is lazy loaded
Model::preventLazyLoading(! app()->isProduction());
```

Also watch for:

- **Counting with `->count()` on a loaded relation inside a loop**: use `withCount()`.
- **Loading full models when you need two columns**: select only the columns you use, or use `pluck()`.
- **Aggregates in PHP**: `Order::all()->sum('total')` loads every order into memory; `Order::sum('total')` asks MySQL.

## Pagination that scales

`OFFSET` pagination gets slower with every page, because MySQL must read and discard all the skipped rows. Page 5,000 of 20 items reads 100,000 rows.

| Method | Laravel | Good for | Limitation |
| --- | --- | --- | --- |
| Offset | `paginate()` | Admin tables, small datasets, "jump to page 7" | Slow on deep pages, `COUNT(*)` on every request |
| Simple offset | `simplePaginate()` | Same, without total count | Still slow on deep pages |
| Cursor (keyset) | `cursorPaginate()` | Feeds, APIs, infinite scroll, exports | No page numbers, needs a unique sort key |

```php
<?php

use App\Models\Order;

// Uses "WHERE id < last_seen_id ORDER BY id DESC LIMIT 20": constant speed on any page
$orders = Order::where('status', 'paid')->orderByDesc('id')->cursorPaginate(20);
```

For background processing of big tables, use `chunkById()` or `lazyById()` instead of `chunk()`, which uses offsets and can skip rows when data changes during the loop.

## Write less, write smarter

- **Batch inserts**: `insert()` or `upsert()` with hundreds of rows per statement instead of one query per row.
- **Counters**: incrementing a `views` column on every page view creates lock contention on hot rows. Count in Redis (`INCR`) and flush to MySQL every minute from a scheduled job.
- **Short transactions**: never call an external API inside a database transaction; you hold locks for the whole HTTP call.
- **Lock ordering**: when a transaction updates several rows, always update them in the same order (for example by id) to avoid deadlocks.
- **Retry deadlocks**: `DB::transaction($callback, attempts: 3)` retries on deadlock.

```php
<?php

use Illuminate\Support\Facades\DB;

// One statement instead of 1,000. Updates the price if the SKU already exists.
DB::table('products')->upsert(
    $rows, // [['sku' => 'TSHIRT-RED-M', 'price' => 1499, 'stock' => 20], ...]
    uniqueBy: ['sku'],
    update: ['price', 'stock'],
);
```

## Connections and timeouts

Every PHP-FPM worker and every queue worker holds its own database connection. With 4 app servers of 50 workers each and 30 queue workers, that is 230 connections.

- Make sure MySQL's `max_connections` is above your total worker count with headroom, and that memory per connection fits on the server.
- PHP-FPM does not pool connections between requests; persistent connections exist but bring their own problems. If you need real pooling at large scale, put **ProxySQL** in front of MySQL.
- Set timeouts so a stuck query does not hold a worker forever: `max_execution_time` for `SELECT` statements in MySQL, and sensible PHP and Nginx timeouts.
- Separate heavy reporting queries onto a [read replica](05-read-replicas.md) so they do not compete with checkout.

## Partitioning and archiving

Tables that only grow (orders, logs, events, notifications) eventually make every index and backup slower.

- **Archive**: move rows older than N months to an archive table or cheaper storage, and keep the hot table small. A scheduled job with `chunkById()` and small batches avoids long locks.
- **Prune**: Laravel's `Prunable` and `MassPrunable` traits delete old rows on a schedule (`php artisan model:prune`).
- **Partition**: MySQL native partitioning (for example by month on `created_at`) lets you drop a whole month instantly with `DROP PARTITION`. The partition key must be part of every unique key, which is often awkward with an `id` primary key, so plan it early.

```php
<?php

namespace App\Models;

use Illuminate\Database\Eloquent\Builder;
use Illuminate\Database\Eloquent\MassPrunable;
use Illuminate\Database\Eloquent\Model;

class LoginAttempt extends Model
{
    use MassPrunable;

    public function prunable(): Builder
    {
        return static::where('created_at', '<', now()->subDays(90));
    }
}
```

## Zero-downtime migrations

On a big table, a careless migration locks writes for minutes. Use the **expand and contract** approach:

```mermaid
flowchart LR
  A["1. Expand: add nullable column or new table"] --> B["2. Deploy code that writes both old and new"]
  B --> C["3. Backfill in small batches (queued job)"]
  C --> D["4. Deploy code that reads the new column"]
  D --> E["5. Contract: drop the old column"]
```

- Adding a nullable column or an index is usually online in modern MySQL (InnoDB online DDL), but check the algorithm and lock for your version; renaming or changing a column type may copy the whole table.
- For very large tables, tools like `pt-online-schema-change` or `gh-ost` copy the table in the background.
- Never deploy code that depends on a column before the migration that adds it has run everywhere.

## Common mistakes

- **Adding servers before adding indexes.**
- **`whereDate()`, `LIKE '%term%'` or functions on indexed columns** in hot queries on large tables.
- **N+1 queries in API resources** that only show up with real data.
- **Deep offset pagination** on feeds and exports.
- **Hot-row counters** (views, likes, stock) updated on every request.
- **External API calls inside transactions.**
- **Huge migrations run during peak hours** on a busy table.

## Key takeaways

- Find the expensive queries first (slow log, Pulse) and fix them with the right composite indexes and `EXPLAIN`.
- Remove N+1 queries with eager loading, and turn on `preventLazyLoading` in development.
- Use cursor pagination and `chunkById()` for large tables.
- Batch writes, keep transactions short, and move hot counters to Redis.
- Keep growing tables small with pruning, archiving or partitioning, and change big tables with expand and contract.

[Back to the README](../README.md) · Previous: [Queues and Background Jobs](03-queues.md) · Next: [Read Replicas](05-read-replicas.md)
