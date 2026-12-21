# 3. Queues and Background Jobs

[Back to the README](../README.md) · Previous: [Caching](02-caching.md) · Next: [Database Scaling](04-database-scaling.md)

A queue lets a request do the minimum work, respond quickly, and hand the rest to background workers. It also absorbs traffic spikes and isolates you from slow third-party APIs. This chapter covers how to use Laravel queues safely at scale.

## In this chapter

- [When to use a queue](#when-to-use-a-queue)
- [How Laravel queues work](#how-laravel-queues-work)
- [Retries, backoff and timeouts](#retries-backoff-and-timeouts)
- [Idempotent jobs](#idempotent-jobs)
- [Ordering, uniqueness and overlap](#ordering-uniqueness-and-overlap)
- [Batches and chains](#batches-and-chains)
- [Failed jobs and dead letters](#failed-jobs-and-dead-letters)
- [Scaling workers](#scaling-workers)
- [Dispatching after commit and the outbox pattern](#dispatching-after-commit-and-the-outbox-pattern)

## When to use a queue

Move work to a queue when it is:

- **Slow**: sending email or SMS, generating PDFs, resizing images, calling payment or courier APIs.
- **Unreliable**: anything that talks to a third party and may time out or fail.
- **Bursty**: imports, bulk notifications, webhooks that arrive in floods.
- **Not needed for the response**: analytics, search indexing, cache warming, audit logs.

Keep work in the request when the user needs the result immediately and it is fast, for example validating a form and saving a row.

## How Laravel queues work

```mermaid
flowchart LR
  W["Web request"] -->|"dispatch(job)"| Q[("Redis queue")]
  Q --> H1["Worker 1"]
  Q --> H2["Worker 2"]
  Q --> H3["Worker 3"]
  H1 --> DB[("MySQL")]
  H2 --> EXT["Email / SMS / payment API"]
  H3 --> S3[("Object storage")]
  H1 -.->|"failed after retries"| F[("failed_jobs table")]
```

- The **producer** (a controller, listener or command) serialises a job and pushes it onto a queue.
- **Workers** (`php artisan queue:work`, or Horizon for Redis) pop jobs and run `handle()`.
- A job that throws is **released** back onto the queue for another attempt, or moved to `failed_jobs` when it runs out of attempts.

Use **Redis** for queues in production. The `database` driver works for small apps but adds load and locking to MySQL. **Horizon** gives you a dashboard, metrics, balancing between queues and configuration in code.

## Retries, backoff and timeouts

Every job needs explicit answers to three questions: how many attempts, how long to wait between them, and how long a single attempt may run.

```php
<?php

namespace App\Jobs;

use App\Models\Order;
use App\Services\CourierClient;
use Illuminate\Contracts\Queue\ShouldQueue;
use Illuminate\Foundation\Queue\Queueable;

class BookCourierPickup implements ShouldQueue
{
    use Queueable;

    public int $tries = 5;

    public int $timeout = 30;

    public function __construct(public Order $order)
    {
    }

    /** Wait 10s, 30s, 1m, 2m, then 5m between attempts. */
    public function backoff(): array
    {
        return [10, 30, 60, 120, 300];
    }

    public function handle(CourierClient $courier): void
    {
        if ($this->order->courier_tracking_number !== null) {
            return; // already booked by an earlier attempt
        }

        $tracking = $courier->bookPickup($this->order);

        $this->order->update(['courier_tracking_number' => $tracking]);
    }
}
```

Rules of thumb:

- `$timeout` must be shorter than the queue connection's `retry_after`, otherwise a slow job can be picked up twice while it is still running.
- Use exponential backoff for third-party APIs so you do not hammer a provider that is already struggling.
- For jobs that depend on a time window (for example a sale), use `retryUntil()` instead of a fixed number of tries.
- Distinguish permanent failures (invalid phone number) from temporary ones (timeout). Call `$this->fail($exception)` for permanent ones instead of retrying.

## Idempotent jobs

Queues deliver jobs **at least once**. A worker can crash after charging a card but before marking the job done, and the job will run again. Every job with side effects must be **idempotent**: running it twice must have the same effect as running it once.

Techniques:

- **Check before acting**: as in the courier example, skip work that is already done.
- **Unique constraints**: a unique index on `(order_id, type)` for a notifications table makes a duplicate insert fail instead of sending twice.
- **Idempotency keys for external APIs**: many payment and messaging APIs accept a key so that a repeated request is ignored.
- **State machines**: only move an order from `paid` to `shipped` once; a second attempt sees `shipped` and stops.

```php
<?php

namespace App\Jobs;

use App\Models\Order;
use App\Notifications\OrderShipped;
use Illuminate\Contracts\Queue\ShouldQueue;
use Illuminate\Database\UniqueConstraintViolationException;
use Illuminate\Foundation\Queue\Queueable;
use Illuminate\Support\Facades\DB;

class SendShippedNotification implements ShouldQueue
{
    use Queueable;

    public function __construct(public Order $order)
    {
    }

    public function handle(): void
    {
        try {
            DB::transaction(function () {
                // sent_notifications has a unique index on (order_id, type)
                DB::table('sent_notifications')->insert([
                    'order_id' => $this->order->id,
                    'type' => 'shipped',
                    'created_at' => now(),
                ]);

                // If sending throws, the insert is rolled back and the retry sends again.
                $this->order->customer->notifyNow(new OrderShipped($this->order));
            });
        } catch (UniqueConstraintViolationException) {
            return; // already sent
        }
    }
}
```

The transaction matters. With a plain insert followed by the send, a gateway timeout leaves the row behind, the retry finds it and stops, and the customer never gets the message. `notifyNow()` sends inside the transaction even if the notification class is itself queued. One gap is left: if the worker dies after sending but before the commit, the retry sends a second time. For a shipping notice a rare duplicate is better than a lost message; for a payment, use an idempotency key at the provider.

## Ordering, uniqueness and overlap

Queues do not guarantee order once you have more than one worker. If order matters, design for it:

- **`ShouldBeUnique`** prevents the same job (by `uniqueId()`) from being queued twice while one is pending. Useful for "recalculate stock for product 42".
- **`WithoutOverlapping` middleware** prevents two jobs with the same key from running at the same time, for example two balance updates for one wallet.
- **Version checks**: store a version or timestamp on the record and ignore jobs carrying older data.
- **Separate queues by priority**: `high` for OTPs and password resets, `default` for most work, `low` for reports and exports. Workers process queues in the order you list them.

```php
<?php

namespace App\Jobs;

use App\Models\Wallet;
use Illuminate\Contracts\Queue\ShouldQueue;
use Illuminate\Foundation\Queue\Queueable;
use Illuminate\Queue\Middleware\WithoutOverlapping;

class RecalculateWalletBalance implements ShouldQueue
{
    use Queueable;

    public function __construct(public Wallet $wallet)
    {
    }

    public function middleware(): array
    {
        return [(new WithoutOverlapping("wallet:{$this->wallet->id}"))->releaseAfter(5)->expireAfter(60)];
    }

    public function handle(): void
    {
        $this->wallet->update(['balance' => $this->wallet->transactions()->sum('amount')]);
    }
}
```

## Batches and chains

- **Chains** run jobs one after another; if one fails, the rest do not run. Use them for pipelines: download the file, then parse it, then notify the user.
- **Batches** run many jobs in parallel and let you react when all of them finish. Use them for imports and bulk sends, and show progress in the UI.

```php
<?php

use App\Jobs\ImportProductChunk;
use App\Models\Import;
use Illuminate\Bus\Batch;
use Illuminate\Support\Facades\Bus;

$import = Import::findOrFail($importId);

$jobs = collect(range(0, $import->total_rows - 1, 500))
    ->map(fn (int $offset) => new ImportProductChunk($import, $offset, 500));

$batch = Bus::batch($jobs->all())
    ->name("import {$import->id}")
    ->allowFailures()
    ->then(fn (Batch $batch) => $import->update(['status' => 'done']))
    ->catch(fn (Batch $batch, Throwable $e) => $import->update(['status' => 'has_errors']))
    ->onQueue('low')
    ->dispatch();
```

Batches need the `job_batches` table (`php artisan make:queue-batches-table`).

## Failed jobs and dead letters

Jobs that exhaust their attempts land in the `failed_jobs` table: Laravel's dead letter queue. Treat it as an inbox, not a bin.

- Implement `failed()` on important jobs to alert someone or mark the record (for example "courier booking failed, retry manually").
- Monitor the size of `failed_jobs` and alert when it grows.
- Use `php artisan queue:retry` after fixing the cause, and `queue:prune-failed` to clean up old entries.
- Make sure failed payloads do not contain secrets or full card details: they are stored in plain text.

## Scaling workers

```mermaid
flowchart TB
  subgraph Horizon["Horizon supervisor"]
    S1["high: 2 to 10 processes"]
    S2["default: 3 to 20 processes"]
    S3["low: 1 to 4 processes"]
  end
  Q1[("queue: high")] --> S1
  Q2[("queue: default")] --> S2
  Q3[("queue: low")] --> S3
```

- **Throughput** = workers times jobs per second per worker. If a job takes 200 ms, one worker handles 5 jobs a second; 10,000 notifications with 20 workers take about 100 seconds.
- **Watch queue wait time**, not only queue length. Horizon shows both and can alert when wait time exceeds a threshold.
- **Auto-balancing**: Horizon's `auto` balancing moves processes to the busiest queue within the limits you set.
- **Run workers on separate servers** from the web tier for heavy jobs (PDF, images), so a burst of jobs does not slow down page loads.
- **Restart workers on deploy** (`php artisan horizon:terminate` or `queue:restart`): long-running workers keep the old code in memory.
- **Memory**: workers are long-running PHP processes. Set `--max-jobs` or `--max-time` so they restart regularly and release leaked memory.

## Dispatching after commit and the outbox pattern

A classic bug: dispatch a job inside a database transaction, the worker picks it up before the transaction commits, and the job cannot find the new order. Or the transaction rolls back and the job runs for an order that does not exist.

- Set `'after_commit' => true` on the queue connection, or call `->afterCommit()` when dispatching, so the job is pushed only after the transaction commits.

That still leaves a gap: the commit succeeds but pushing to Redis fails (Redis is down), and the job is lost. When that matters (payments, stock, accounting), use the **transactional outbox** pattern:

```mermaid
sequenceDiagram
  participant App as Laravel request
  participant DB as MySQL
  participant Relay as Outbox relay (scheduled)
  participant Q as Redis queue
  App->>DB: BEGIN
  App->>DB: INSERT order
  App->>DB: INSERT outbox_messages (OrderPlaced)
  App->>DB: COMMIT
  loop every few seconds
    Relay->>DB: SELECT unsent outbox_messages
    Relay->>Q: dispatch job
    Relay->>DB: mark message as sent
  end
```

The order and the message are saved in one transaction, so either both exist or neither does. A relay command dispatches pending messages and marks them as sent. Because the relay can crash between dispatching and marking, consumers must be idempotent, which they already are if you followed this chapter.

## Common mistakes

- **No `$tries`, `$timeout` or backoff**, so a failing job retries forever or blocks a worker.
- **Non-idempotent jobs** that charge, send or create records twice after a retry.
- **Serialising huge payloads** (whole collections, uploaded files) into the job instead of passing ids.
- **Dispatching inside transactions without `afterCommit`.**
- **One queue for everything**, so a 50,000-email campaign delays password reset emails.
- **Forgetting to restart workers on deploy**, so they run old code against a new database schema.
- **Ignoring `failed_jobs`** until a customer complains.

## Key takeaways

- Queue anything slow, unreliable, bursty or not needed for the response, and use Redis with Horizon in production.
- Jobs run at least once: make every job with side effects idempotent.
- Configure tries, backoff and timeouts on every job, and keep `timeout` below `retry_after`.
- Split work into priority queues, scale workers on wait time, and restart them on deploy.
- Dispatch after commit, and use the outbox pattern when losing a job is unacceptable.

[Back to the README](../README.md) · Previous: [Caching](02-caching.md) · Next: [Database Scaling](04-database-scaling.md)
