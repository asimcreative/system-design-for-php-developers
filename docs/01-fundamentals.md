# 1. Scalability Fundamentals for PHP Applications

[Back to the README](../README.md) · Next: [Caching](02-caching.md)

Before reaching for Redis clusters and sharding, you need a clear picture of how a PHP request is served, where time goes, and what "scaling" actually means for a Laravel application. This chapter builds that picture.

## In this chapter

- [How a Laravel request is served](#how-a-laravel-request-is-served)
- [Latency numbers worth knowing](#latency-numbers-worth-knowing)
- [Vertical vs horizontal scaling](#vertical-vs-horizontal-scaling)
- [Stateless application servers](#stateless-application-servers)
- [Load balancing](#load-balancing)
- [Back-of-the-envelope estimates](#back-of-the-envelope-estimates)
- [A system design checklist](#a-system-design-checklist)

## How a Laravel request is served

PHP follows a **shared-nothing** model: with PHP-FPM, every request boots the framework, handles the request, and throws everything away. That is what makes PHP easy to scale horizontally: no request depends on memory left behind by another one.

```mermaid
flowchart LR
  B["Browser or mobile app"] --> CDN["CDN (static files)"]
  B --> LB["Load balancer"]
  LB --> N1["Nginx + PHP-FPM (server 1)"]
  LB --> N2["Nginx + PHP-FPM (server 2)"]
  N1 --> R[("Redis: cache, sessions, queues")]
  N2 --> R
  N1 --> DB[("MySQL")]
  N2 --> DB
  R --> W["Queue workers"]
  W --> DB
```

A typical request spends its time in four places:

1. **Network**: DNS, TLS handshake, the distance between the user and your server. A server in Europe adds latency for users in Pakistan; a CDN hides most of it for static assets.
2. **Framework boot**: loading config, service providers and routes. `php artisan optimize` (config, route, event and view caches) and OPcache make this small.
3. **Your code**: business logic, usually cheap.
4. **I/O**: database queries, cache calls, HTTP calls to other services. This is almost always where the time goes.

Laravel Octane changes the model: the application boots once and stays in memory between requests (FrankenPHP, Swoole or RoadRunner). Boot time disappears, but you must avoid leaking state between requests, for example in singletons or static properties.

## Latency numbers worth knowing

These are rough orders of magnitude. The exact values depend on hardware and network, but the ratios are what matter.

| Operation | Rough time |
| --- | --- |
| Read a value from PHP memory | nanoseconds |
| Redis `GET` on the same network | 0.2 to 1 ms |
| Simple indexed MySQL query | 0.5 to 2 ms |
| MySQL query with a full table scan on a large table | 100 ms to seconds |
| HTTP call to another service in the same data centre | 1 to 10 ms |
| HTTP call to a third-party API (payment gateway, SMS provider) | 100 ms to several seconds |
| Round trip Karachi to Europe | around 120 to 180 ms |

Two conclusions follow:

- **One slow query or one external API call outweighs everything else.** Optimise I/O first.
- **N+1 queries are expensive** even when each query is fast: 200 queries of 1 ms each is 200 ms.

## Vertical vs horizontal scaling

**Vertical scaling** means a bigger server: more CPU, more RAM, faster disks. It is simple and it is the right first step for most PHP applications. A single well-tuned server with enough PHP-FPM workers, OPcache, Redis and MySQL on fast SSDs can serve a surprising amount of traffic.

**Horizontal scaling** means more servers behind a load balancer. It removes the ceiling of a single machine and gives you redundancy, but it forces you to solve shared state: sessions, uploaded files, cache, scheduled tasks and deployments.

| | Vertical | Horizontal |
| --- | --- | --- |
| Effort | Change the server size | Load balancer, shared storage, shared sessions |
| Limit | Largest available machine | Practically none for the app tier |
| Failure | One server, one point of failure | Survives the loss of a server |
| Good first step for | Most apps under moderate load | Apps that need high availability or outgrow one server |

The database usually stays vertical much longer than the app tier. Chapters 4 to 6 cover what to do when it cannot.

## Stateless application servers

To run more than one app server, any server must be able to handle any request. Move every piece of state out of the server:

| State | Default in Laravel | Change to |
| --- | --- | --- |
| Sessions | `file` | `redis` or `database` |
| Cache | `file` or `database` | `redis` |
| Uploaded files | `local` disk | S3-compatible object storage |
| Queue | `sync` or `database` | `redis` (or SQS) |
| Scheduled tasks | runs on every server | `onOneServer()` with a shared cache lock |
| Logs | files on each server | central log collection |

```php
<?php

// .env on every app server
// SESSION_DRIVER=redis
// CACHE_STORE=redis
// QUEUE_CONNECTION=redis
// FILESYSTEM_DISK=s3

use Illuminate\Support\Facades\Schedule;

// routes/console.php: run the report once, not once per server
Schedule::command('reports:daily')
    ->dailyAt('02:00')
    ->onOneServer()
    ->withoutOverlapping();
```

## Load balancing

A load balancer spreads requests across app servers and stops sending traffic to unhealthy ones.

- **Round robin** or **least connections** are fine for stateless PHP servers.
- **Sticky sessions** (always send a user to the same server) are a workaround for state stored on the server. Avoid them: move the state out instead.
- **Health checks** should hit a cheap endpoint that confirms the app can reach its dependencies. Laravel ships a `/up` route for this.
- **TLS termination** usually happens at the load balancer. Configure `TrustProxies` so Laravel sees the real client IP and the `https` scheme.

```php
<?php

// bootstrap/app.php
use Illuminate\Foundation\Configuration\Middleware;

return Illuminate\Foundation\Application::configure(basePath: dirname(__DIR__))
    ->withRouting(web: __DIR__.'/../routes/web.php', health: '/up')
    ->withMiddleware(function (Middleware $middleware) {
        $middleware->trustProxies(at: ['10.0.0.0/8']);
    })
    ->create();
```

## Back-of-the-envelope estimates

System design starts with rough numbers. You do not need precision, you need the right order of magnitude to choose between "one server is fine" and "we need a queue and a replica".

Example: a Pakistani e-commerce store expects 200,000 visits a day, with traffic concentrated in the evening.

- Requests per visit: about 10 (pages plus API calls), so 2 million requests a day.
- Average: 2,000,000 / 86,400 seconds is about **23 requests per second**.
- Peak: evenings and sale days can be 5 to 10 times the average, so plan for **150 to 250 requests per second**.
- If an average request takes 50 ms of PHP worker time, one worker handles about 20 requests per second. At peak you need roughly 10 to 15 busy workers, so 20 to 30 PHP-FPM workers with headroom: one or two mid-sized servers.

Useful shortcuts:

- 1 million requests a day is about 12 requests per second on average.
- A day has about 86,400 seconds; round it to 100,000 for quick maths.
- Storage: rows per day times row size times retention. 1 million rows of 500 bytes is about 500 MB before indexes.

## A system design checklist

Use these questions for every design in this guide, and in interviews:

1. **Requirements**: what must the system do, and what must it never do (lose orders, charge twice)?
2. **Scale**: requests per second at peak, data size, read-to-write ratio.
3. **Data model**: which entities, which queries, which indexes.
4. **Hot paths**: which requests are frequent or slow, and how will they be cached or moved to a queue?
5. **Failure modes**: what happens when Redis, the database or a third-party API is down or slow?
6. **Operations**: how will you deploy, monitor, and recover?

## Common mistakes

- **Scaling the app tier when the database is the bottleneck.** More PHP servers send more queries to the same database.
- **Keeping sessions or uploads on local disk** and then adding a second server.
- **Running the scheduler on every server**, so a daily invoice job runs three times.
- **Optimising PHP code before measuring.** Profile first; it is usually a query or an external call.
- **Sticky sessions as a permanent solution** instead of making the servers stateless.

## Key takeaways

- PHP's shared-nothing model makes the app tier easy to scale horizontally once state lives in Redis, the database and object storage.
- I/O dominates request time: queries, cache calls and external APIs.
- Scale vertically first, then horizontally, and expect the database to be the hardest part.
- Rough numbers (requests per second at peak, data size) drive every design decision.

[Back to the README](../README.md) · Next: [Caching](02-caching.md)
