# 6. Sharding Basics

[Back to the README](../README.md) · Previous: [Read Replicas](05-read-replicas.md) · Next: [Rate Limiting](07-rate-limiting.md)

Sharding splits one logical database across several physical databases, each holding a subset of the rows. It is the most powerful way to scale writes and storage, and also the most expensive in complexity. This chapter explains when it is worth it, how to choose a shard key, and how a Laravel application routes queries to the right shard.

## In this chapter

- [Do you need sharding?](#do-you-need-sharding)
- [Vertical splitting first](#vertical-splitting-first)
- [Choosing a shard key](#choosing-a-shard-key)
- [Sharding strategies](#sharding-strategies)
- [Routing queries in Laravel](#routing-queries-in-laravel)
- [Unique ids across shards](#unique-ids-across-shards)
- [Cross-shard queries and transactions](#cross-shard-queries-and-transactions)
- [Rebalancing](#rebalancing)

## Do you need sharding?

Probably not yet. Before sharding, make sure you have:

1. Fixed slow queries and indexes ([Database Scaling](04-database-scaling.md)).
2. Cached hot reads and queued slow writes.
3. Moved reads to [replicas](05-read-replicas.md).
4. Scaled the primary vertically and archived old data.

Shard when **writes** or **data size** exceed what one primary can handle even after all of that, or when you have a hard requirement to isolate customers (for example large enterprise tenants or data residency).

## Vertical splitting first

Before splitting a table's rows across servers, split **features** across databases. Move independent, high-volume parts of the system to their own database: analytics events, logs, notifications, search. This is often called vertical partitioning or functional sharding.

```mermaid
flowchart LR
  APP["Laravel app"] --> CORE[("Core DB: users, orders, products")]
  APP --> EVT[("Events DB: clicks, page views")]
  APP --> NOTIF[("Notifications DB")]
  APP --> SEARCH[("Search engine")]
```

In Laravel this is just more connections and `protected $connection = 'events';` on the relevant models. There are no cross-database joins, so keep relationships inside each database.

## Choosing a shard key

The shard key decides which shard a row lives on. It is the most important decision, and the hardest to change later.

A good shard key:

- **Is present in almost every query**, so each query goes to exactly one shard.
- **Keeps related data together**: all of a tenant's orders, invoices and customers on the same shard, so joins and transactions stay local.
- **Spreads load evenly**: no single shard receives most of the traffic.
- **Never changes** for a row.

| Application | Good shard key | Why |
| --- | --- | --- |
| Multi-tenant SaaS | `tenant_id` | Every query is scoped to a tenant |
| Marketplace | `seller_id` for catalogue, `buyer_id` for orders | Different access patterns, sometimes different keys per table group |
| Chat | `conversation_id` | Messages are always read per conversation |
| URL shortener | short code | Lookups are always by code |

Bad shard keys: `created_at` (all new writes hit one shard), `country` (one country dominates), anything users can change.

## Sharding strategies

```mermaid
flowchart TB
  K["shard key: tenant_id = 4821"] --> H{"Strategy"}
  H -->|"hash: crc32(4821) mod 4"| S1[("Shard 1")]
  H -->|"range: 4001 to 6000"| S2[("Shard 2")]
  H -->|"directory: lookup table"| S3[("Shard 3")]
```

- **Hash-based**: `shard = hash(key) mod N`. Spreads data evenly, but changing N moves most keys. Consistent hashing or a large fixed number of virtual shards (for example 256 logical shards mapped to 4 servers) limits the movement.
- **Range-based**: tenant ids 1 to 2,000 on shard 1, and so on. Simple, and easy to add new shards for new ranges, but new tenants are hot while old ranges cool down.
- **Directory-based**: a lookup table maps each key to a shard. The most flexible: you can move a big tenant to its own server. The directory itself must be fast (cached) and highly available.

For most Laravel SaaS products, a **directory** keyed by tenant is the practical choice: it supports "big customers get their own database" and lets you move tenants one at a time.

## Routing queries in Laravel

Define a connection per shard and choose the connection at runtime, based on the shard key.

```php
<?php

namespace App\Support;

use App\Models\Tenant;
use Illuminate\Support\Facades\Cache;
use Illuminate\Support\Facades\Config;
use Illuminate\Support\Facades\DB;

class ShardManager
{
    /** Returns the connection name for a tenant, using a cached directory lookup. */
    public function connectionFor(int $tenantId): string
    {
        $shard = Cache::remember("shard-directory:{$tenantId}", now()->addHour(), function () use ($tenantId) {
            return Tenant::on('directory')->whereKey($tenantId)->value('shard');
        });

        $connection = "shard_{$shard}";

        if (! Config::has("database.connections.{$connection}")) {
            Config::set("database.connections.{$connection}", array_merge(
                config('database.connections.mysql'),
                ['host' => config("shards.hosts.{$shard}"), 'database' => "app_shard_{$shard}"],
            ));
        }

        return $connection;
    }

    /** Points the default connection at the tenant's shard for the rest of the request or job. */
    public function use(int $tenantId): void
    {
        $connection = $this->connectionFor($tenantId);

        Config::set('database.default', $connection);
        DB::purge($connection);
    }
}
```

Call `ShardManager::use()` in a middleware after identifying the tenant (from the subdomain or the authenticated user), and at the start of every queued job that works for a tenant. Packages such as `stancl/tenancy` implement this pattern, including per-tenant databases, cache prefixes and queue context.

## Unique ids across shards

Auto-increment ids are unique only within one database. Across shards, two orders can both get id 1001. Options:

- **UUIDs or ULIDs**: generated in PHP, globally unique, no coordination. ULIDs (`$table->ulid('id')` and the `HasUlids` trait) are sortable by time, which keeps B-tree indexes efficient. They are larger than integers.
- **Shard-prefixed ids**: combine the shard number and a local sequence, as in Snowflake-style ids (timestamp, shard id, sequence in a 64-bit integer).
- **Ticket server**: a central service that hands out id ranges. Simple, but another component to keep available.

## Cross-shard queries and transactions

Sharding makes some things hard:

- **Queries across shards** ("total revenue across all tenants", "search all users by email") must fan out to every shard and merge results in PHP, or run against a separate analytics store that receives data from all shards.
- **Transactions across shards** are not atomic. Avoid them by keeping related data on the same shard; when unavoidable, use the saga pattern: a sequence of local transactions with compensating actions if a step fails.
- **Global uniqueness** (unique email across all tenants) needs a global table, for example in the directory database.
- **Joins** only work within a shard. Duplicate small reference tables (countries, cities, plans) to every shard.

## Rebalancing

Shards fill up unevenly. Plan how to move data before you need to:

1. Copy the tenant's rows to the new shard while the old one keeps serving traffic.
2. Replay changes made during the copy (binlog-based tools, or briefly put the tenant in read-only mode).
3. Switch the directory entry and clear the cached lookup.
4. Delete the old rows after verifying.

A directory-based design makes step 3 a single update, which is why it is popular for SaaS products.

## Common mistakes

- **Sharding too early**, before indexes, caching, queues and replicas.
- **A shard key that is missing from common queries**, so most queries fan out to every shard.
- **Hot shards** from time-based or skewed keys.
- **Auto-increment ids** that collide across shards.
- **Forgetting queued jobs, scheduled commands and cache keys** when switching shards per request.
- **Cross-shard transactions** without a plan for partial failure.

## Key takeaways

- Sharding scales writes and storage, at a high complexity cost. Exhaust simpler options first.
- Split by feature before splitting rows.
- Choose a shard key that appears in nearly every query and keeps related data together; for SaaS, that is usually the tenant.
- A cached directory gives the most flexibility for moving and isolating tenants.
- Use ULIDs or another global id scheme, and design around cross-shard queries and transactions.

[Back to the README](../README.md) · Previous: [Read Replicas](05-read-replicas.md) · Next: [Rate Limiting](07-rate-limiting.md)
