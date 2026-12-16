# 5. Read Replicas

[Back to the README](../README.md) · Previous: [Database Scaling](04-database-scaling.md) · Next: [Sharding Basics](06-sharding.md)

Most web applications read far more than they write: product pages, listings, dashboards and reports. A read replica is a copy of the primary database that serves those reads, so the primary can focus on writes. Laravel supports this out of the box, but replication lag means you must think about which reads can be slightly stale.

## In this chapter

- [How replication works](#how-replication-works)
- [Configuring read and write connections in Laravel](#configuring-read-and-write-connections-in-laravel)
- [Replication lag](#replication-lag)
- [Read-your-own-writes](#read-your-own-writes)
- [Routing reports and analytics](#routing-reports-and-analytics)
- [Failover](#failover)

## How replication works

```mermaid
flowchart LR
  APP["Laravel app servers"] -->|"INSERT, UPDATE, DELETE"| P[("Primary")]
  APP -->|"SELECT"| R1[("Replica 1")]
  APP -->|"SELECT"| R2[("Replica 2")]
  P -->|"binlog stream (async)"| R1
  P -->|"binlog stream (async)"| R2
  REP["Reports and exports"] -->|"heavy SELECT"| R3[("Reporting replica")]
  P -->|"binlog stream (async)"| R3
```

- The primary writes every change to its **binary log** (binlog).
- Each replica reads the binlog and applies the same changes to its own copy.
- With standard MySQL replication this is **asynchronous**: the primary does not wait for replicas, so a replica can be a few milliseconds, or during heavy load several seconds, behind.

Replicas help when reads dominate. They do **not** help with write-heavy workloads: every replica must apply every write too.

## Configuring read and write connections in Laravel

Laravel can split reads and writes on one connection: `SELECT` queries go to a `read` host, everything else goes to the `write` host.

```php
<?php

// config/database.php (inside 'connections')
return [
    'mysql' => [
        'driver' => 'mysql',
        'read' => [
            'host' => explode(',', env('DB_READ_HOSTS', '10.0.1.11,10.0.1.12')),
        ],
        'write' => [
            'host' => [env('DB_WRITE_HOST', '10.0.1.10')],
        ],
        'sticky' => true,
        'port' => env('DB_PORT', '3306'),
        'database' => env('DB_DATABASE', 'shop'),
        'username' => env('DB_USERNAME', 'shop'),
        'password' => env('DB_PASSWORD', ''),
        'charset' => 'utf8mb4',
        'collation' => 'utf8mb4_unicode_ci',
    ],
];
```

- When `read.host` has several entries, Laravel picks one at random per request.
- Queries inside a transaction always use the write connection.
- `lockForUpdate()` and `sharedLock()` queries also go to the write connection.
- You can force the primary for a single query with `->useWritePdo()` on the query builder.

## Replication lag

Lag is the delay between a write on the primary and its appearance on a replica. It is usually small, but it grows when replicas are under-powered, when a big migration or bulk update runs, or when a long query blocks the replica's applier.

Typical symptoms:

- A user updates their profile, the page reloads, and the old name is shown.
- An order is created, and the "thank you" page says "order not found".
- A queued job created right after a write cannot find the new row on the replica.

Monitor lag (`Seconds_Behind_Source` in `SHOW REPLICA STATUS`, or better a heartbeat table) and alert when it exceeds a few seconds.

## Read-your-own-writes

The `sticky` option solves the most common case: when a request has written to the database, later reads **in the same request** use the primary. It does not help across requests, so a redirect after a form submit can still read stale data.

Strategies for cross-request consistency:

```mermaid
sequenceDiagram
  participant U as User
  participant App as Laravel
  participant P as Primary
  participant R as Replica
  U->>App: POST /profile
  App->>P: UPDATE users SET name = ...
  App->>App: session put read_primary_until = now + 5s
  App-->>U: 302 redirect to /profile
  U->>App: GET /profile
  App->>App: session says use primary
  App->>P: SELECT user
  App-->>U: fresh profile
  Note over App,R: After 5 seconds, reads go back to the replica
```

```php
<?php

namespace App\Http\Middleware;

use Closure;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\DB;
use Symfony\Component\HttpFoundation\Response;

/** After a write, read from the primary for a few seconds for this user. */
class ReadYourOwnWrites
{
    public function handle(Request $request, Closure $next): Response
    {
        $until = $request->session()->get('read_primary_until', 0);

        if ($until > now()->timestamp) {
            DB::connection()->recordsHaveBeenModified();
        }

        $response = $next($request);

        if (! $request->isMethodSafe() && DB::connection()->hasModifiedRecords()) {
            $request->session()->put('read_primary_until', now()->addSeconds(5)->timestamp);
        }

        return $response;
    }
}
```

`recordsHaveBeenModified()` tells Laravel that this request has written, so with `sticky` enabled all reads go to the primary. Other approaches:

- **Pass the data along**: after creating an order, redirect with the order id and read it with `useWritePdo()` on the confirmation page.
- **Critical reads always use the primary**: balances, stock levels, payment status, permissions.
- **Queued jobs**: dispatch after commit, and read the record from the primary in jobs that run right after a write.

## Routing reports and analytics

Heavy queries (monthly sales report, CSV export of 500,000 orders) can slow down the whole database. Give them their own replica and their own connection name so they never touch the primary.

```php
<?php

use Illuminate\Support\Facades\DB;

// config/database.php has a separate 'reporting' connection pointing to the reporting replica
$salesByCity = DB::connection('reporting')
    ->table('orders')
    ->join('addresses', 'addresses.id', '=', 'orders.shipping_address_id')
    ->where('orders.created_at', '>=', now()->startOfMonth())
    ->groupBy('addresses.city')
    ->selectRaw('addresses.city, COUNT(*) AS orders, SUM(orders.total) AS revenue')
    ->orderByDesc('revenue')
    ->get();
```

A reporting replica can also have extra indexes that only reporting queries need, as long as they do not conflict with replication.

## Failover

A replica can be promoted to primary when the primary fails, but this is not automatic in plain MySQL replication.

- Managed databases (Amazon RDS and Aurora, DigitalOcean, Google Cloud SQL) handle failover for you and expose a stable endpoint.
- Self-managed setups use tools such as Orchestrator or MySQL InnoDB Cluster with MySQL Router.
- With asynchronous replication, failover can lose the last few transactions that had not reached the replica. Semi-synchronous replication reduces that risk at the cost of write latency.
- Your app should connect to a **DNS name or proxy**, not a hard-coded IP, so failover does not need a deploy.

## Common mistakes

- **Adding replicas for a write-heavy workload.** They do not reduce write load.
- **Forgetting `sticky`**, so a request reads stale data right after writing it.
- **Reading critical data from replicas**: balances, stock and payment status should come from the primary.
- **Running reports on the primary** during business hours.
- **Not monitoring lag**, and discovering it through customer complaints.
- **Queued jobs that read from a replica** immediately after the write that triggered them.

## Key takeaways

- Read replicas scale reads, not writes, and replication is usually asynchronous.
- Laravel splits reads and writes with `read` and `write` hosts; enable `sticky` for read-your-own-writes within a request.
- Handle cross-request consistency deliberately: short primary pinning after writes, or always use the primary for critical data.
- Give reports their own replica and connection, and monitor replication lag.

[Back to the README](../README.md) · Previous: [Database Scaling](04-database-scaling.md) · Next: [Sharding Basics](06-sharding.md)
