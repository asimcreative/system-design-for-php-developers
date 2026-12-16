# 10. Observability

[Back to the README](../README.md) · Previous: [Search](09-search.md)

You cannot scale or fix what you cannot see. Observability is the ability to answer "what is happening and why?" from the outside: from logs, metrics and traces. For a Laravel application this means structured logs, a few key metrics, error tracking, health checks and alerts that wake you up only when users are affected.

## In this chapter

- [Logs, metrics and traces](#logs-metrics-and-traces)
- [Structured logging with context](#structured-logging-with-context)
- [Request ids and correlation](#request-ids-and-correlation)
- [The metrics that matter](#the-metrics-that-matter)
- [Laravel tools: Pulse, Telescope, Horizon](#laravel-tools-pulse-telescope-horizon)
- [Error tracking](#error-tracking)
- [Health checks](#health-checks)
- [SLOs and alerting](#slos-and-alerting)

## Logs, metrics and traces

| Signal | Answers | Example |
| --- | --- | --- |
| Logs | What happened in this specific request or job? | "Payment callback for order 1042 failed signature check" |
| Metrics | How is the system behaving overall, over time? | p95 latency, error rate, queue wait time |
| Traces | Where did the time go inside one request, across services? | 40 ms in MySQL, 900 ms waiting for the courier API |

```mermaid
flowchart LR
  APP["Laravel app and workers"] -->|"JSON logs"| LOG[("Log storage and search")]
  APP -->|"metrics"| MET[("Metrics and dashboards")]
  APP -->|"traces (OpenTelemetry)"| TR[("Tracing backend")]
  APP -->|"exceptions"| ERR["Error tracker"]
  MET --> AL["Alerts: chat, email, phone"]
  ERR --> AL
```

You do not need all of it on day one. A sensible order: error tracking, then structured logs, then a few metrics with alerts, then tracing when you have several services or slow requests you cannot explain.

## Structured logging with context

Plain text logs are hard to search. Log JSON with consistent fields, and add context once instead of in every message.

```php
<?php

// config/logging.php (inside 'channels'): one JSON line per entry to stderr
use Monolog\Formatter\JsonFormatter;
use Monolog\Handler\StreamHandler;

return [
    'stderr_json' => [
        'driver' => 'monolog',
        'handler' => StreamHandler::class,
        'with' => ['stream' => 'php://stderr'],
        'formatter' => JsonFormatter::class,
        'level' => env('LOG_LEVEL', 'info'),
    ],
];
```

```php
<?php

use Illuminate\Support\Facades\Context;
use Illuminate\Support\Facades\Log;

// Added once (for example in middleware); included in every log entry and in queued jobs
Context::add('tenant_id', $tenant->id);
Context::add('user_id', $request->user()?->id);

Log::info('Order placed', [
    'order_id' => $order->id,
    'total' => $order->total,
    'payment_method' => $order->payment_method,
]);
```

Laravel's `Context` facade shares data across logs and is carried into queued jobs dispatched during the request, so a job's logs carry the same context as the request that created it.

Logging rules:

- **Log events, not noise**: business events (order placed, payment failed), unexpected states and external API failures.
- **Never log secrets or personal data**: passwords, OTPs, card numbers, full CNIC numbers, access tokens. Mask phone numbers and emails where you can.
- **Use levels consistently**: `error` means someone should look at it; `warning` means something odd that might need attention; `info` for business events.

## Request ids and correlation

Give every request an id, return it in a response header, log it with every entry, and pass it to queued jobs and outgoing HTTP calls. When a customer reports a problem, support can ask for the id and find every related log line.

```php
<?php

namespace App\Http\Middleware;

use Closure;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\Context;
use Illuminate\Support\Str;
use Symfony\Component\HttpFoundation\Response;

class AssignRequestId
{
    public function handle(Request $request, Closure $next): Response
    {
        $id = $request->headers->get('X-Request-Id') ?: (string) Str::uuid();

        Context::add('request_id', $id);

        $response = $next($request);
        $response->headers->set('X-Request-Id', $id);

        return $response;
    }
}
```

Only trust an incoming `X-Request-Id` header from your own load balancer or gateway; otherwise always generate one.

## The metrics that matter

Two well-known checklists cover most needs:

- **RED** for request-driven parts (web, API): **R**ate (requests per second), **E**rrors (failed requests per second or percent), **D**uration (latency percentiles: p50, p95, p99).
- **USE** for resources (servers, database, Redis): **U**tilisation, **S**aturation (queues, waiting), **E**rrors.

For a Laravel application, watch at least:

| Area | Metric |
| --- | --- |
| Web | Requests per second, 5xx rate, p95 and p99 latency per route |
| Queues | Jobs per minute, **wait time** per queue, failed jobs |
| Database | Slow queries, connections in use, replication lag, CPU and IOPS |
| Redis | Memory used vs `maxmemory`, evictions, hit ratio |
| PHP-FPM | Active vs max children, listen queue length |
| Business | Orders per hour, payment success rate, OTP delivery rate |

Business metrics are often the fastest way to notice an incident: "orders per hour dropped to zero" catches problems that no technical metric shows.

Use **percentiles, not averages**: an average of 200 ms can hide that 5% of users wait 4 seconds.

## Laravel tools: Pulse, Telescope, Horizon

- **Laravel Pulse**: a production dashboard for slow requests, slow queries, slow jobs, exceptions, cache hit ratio and server usage. Cheap enough to leave on, with sampling for high traffic.
- **Laravel Telescope**: records every request, query, job, mail and exception in detail. Excellent locally and on staging; in production, filter heavily or disable it, because it writes a lot of data.
- **Horizon**: queue throughput, wait times, failed jobs, and alerts when a queue's wait time exceeds a threshold.
- **Laravel Nightwatch, Sentry, Flare** and other hosted tools add error tracking and performance monitoring without running anything yourself.

## Error tracking

An error tracker groups exceptions, shows the stack trace with request context, and notifies you of new or increasing errors. Configure:

- **Release tracking**: tag errors with the deployed version so you can see which deploy introduced them.
- **User context**: user id (not personal details) to judge impact.
- **Ignore lists**: expected exceptions such as 404s and validation errors should not page anyone.
- **Alert on new error types** and on spikes, not on every single occurrence.

## Health checks

```mermaid
sequenceDiagram
  participant LB as Load balancer
  participant App as Laravel
  participant DB as MySQL
  participant R as Redis
  loop every 10 seconds
    LB->>App: GET /up
    App->>DB: SELECT 1
    App->>R: PING
    alt all dependencies OK
      App-->>LB: 200 OK
    else a dependency fails
      App-->>LB: 503 Service Unavailable
    end
  end
```

- **Liveness**: is the process running? Laravel's `/up` route answers this and dispatches a `DiagnosingHealth` event you can listen to for extra checks.
- **Readiness**: can this instance serve traffic (database and Redis reachable)? The load balancer should stop sending traffic to instances that fail it.
- **Deep checks** (disk space, queue size, scheduler heartbeat, certificate expiry) belong in a separate monitored endpoint or a package such as `spatie/laravel-health`, not in the load balancer check: one slow dependency should not remove every server from the pool.
- **External uptime monitoring** from outside your network tells you what users see, including DNS and TLS problems.
- **Scheduler heartbeat**: have the scheduler ping a monitoring URL every minute; alert when the pings stop. A silent scheduler means no invoices, no backups and no reminders.

## SLOs and alerting

A **service level objective** turns "the site should be fast and up" into a measurable target, for example: "99.9% of checkout requests succeed and 95% complete in under 800 ms, measured over 30 days". The remaining 0.1% is the **error budget**: while you are within it, ship features; when you burn through it, focus on reliability.

Alerting rules that keep people sane:

- **Alert on symptoms users feel** (error rate, latency, checkout failures, queue wait time), not on every cause (CPU at 80%).
- **Every alert must be actionable** and link to a runbook: what to check first, how to roll back.
- **Page only for urgent problems**; send everything else to a chat channel or ticket queue.
- **Review alerts after incidents**: delete the noisy ones, add the ones that would have caught it earlier.

## Common mistakes

- **No error tracking**, so customers find bugs before you do.
- **Unstructured logs** without request or user context, impossible to search during an incident.
- **Logging secrets and personal data**, including OTPs, tokens and full CNIC numbers.
- **Telescope recording everything in production** and filling the database.
- **Averages instead of percentiles**, hiding slow requests.
- **Health checks that test every dependency deeply**, so one slow service takes the whole site out of the load balancer.
- **Alerts on everything**, until people mute the channel.

## Key takeaways

- Start with error tracking, structured JSON logs with context, and a few RED and USE metrics.
- Use request ids and Laravel's `Context` to connect logs from requests and the jobs they dispatch.
- Pulse and Horizon cover most production visibility for Laravel; keep Telescope for local and staging.
- Keep load balancer health checks cheap, monitor deeper health separately, and add a scheduler heartbeat.
- Define SLOs and alert on user-facing symptoms with actionable runbooks.

[Back to the README](../README.md) · Previous: [Search](09-search.md)
