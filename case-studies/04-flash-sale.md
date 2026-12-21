# Case Study 4: Flash Sale

[Back to the README](../README.md) · Previous case study: [Notification System](03-notification-system.md) · Next case study: [Multi-tenant SaaS](05-multi-tenant-saas.md)

Design a flash sale for a Laravel store: 500 units of a popular phone at a big discount, going live at exactly 12:00 on a big shopping day (think 11.11 or a Black Friday sale). Tens of thousands of people refresh the page at 11:59. The system must sell exactly 500 units, stay up for everyone else, and feel fair.

Chapters used: [Caching](../docs/02-caching.md), [Queues](../docs/03-queues.md), [Database Scaling](../docs/04-database-scaling.md), [Rate Limiting](../docs/07-rate-limiting.md), [Observability](../docs/10-observability.md).

## Requirements

**Functional**

- A sale product with limited stock (500 units), a start time and a per-customer limit (1 unit).
- Customers see a countdown, then a "Buy now" button at 12:00.
- A successful claim reserves a unit for 10 minutes while the customer pays; unpaid units return to the pool.
- Customers who miss out see "sold out" quickly, not an error page.

**Non-functional**

- **Never oversell** and never sell more than one unit per customer.
- **Survive the spike**: the rest of the store (other products, existing orders) must keep working.
- **Low latency** on the claim request: users decide within seconds whether they got it.
- **Fairness**: bots should not take every unit.

## Capacity estimates

- 50,000 interested users; at 12:00, perhaps 30,000 click "Buy now" within the first 10 seconds: about **3,000 requests per second** for the claim endpoint, plus page refreshes.
- Only 500 of those requests can succeed. **Over 98% of the traffic is for nothing**, so rejecting it cheaply is the main design goal.
- Before 12:00, constant refreshes: 50,000 users refreshing every few seconds is **10,000 or more page views per second** if nothing is cached.
- Writes to MySQL that actually matter: 500 orders. Easy, as long as the 30,000 losers never reach MySQL.

## API design

```http
GET /api/flash-sales/42
200 OK   (cached at the CDN for 1 to 2 seconds)
{"id": 42, "product": "Phone X 128GB", "price": 89999, "starts_at": "2026-11-11T12:00:00+05:00", "remaining_hint": 312}

POST /api/flash-sales/42/claim
Authorization: Bearer <token>
Idempotency-Key: 5d2e0c9a-1f4b-4e8a-bb7c-9a0d3e6f2c18

201 Created   {"claim_id": "01JF...", "pay_before": "2026-11-11T12:10:00+05:00", "checkout_url": "/checkout/flash/01JF..."}
409 Conflict  {"message": "Sold out"}
429 Too Many Requests
```

`remaining_hint` is approximate and cached; only the claim endpoint is authoritative.

## Data model

```mermaid
erDiagram
  FLASH_SALES ||--o{ FLASH_CLAIMS : receives
  USERS ||--o{ FLASH_CLAIMS : makes
  FLASH_CLAIMS ||--o| ORDERS : "becomes"
  FLASH_SALES {
    bigint id PK
    bigint product_id FK
    decimal price
    int total_stock
    timestamp starts_at
    timestamp ends_at
  }
  FLASH_CLAIMS {
    char id PK "ULID"
    bigint flash_sale_id FK
    bigint user_id FK
    varchar status "reserved, paid, expired"
    timestamp expires_at
  }
  ORDERS {
    bigint id PK
    char flash_claim_id FK
    varchar status
    decimal total
  }
```

A unique index on `flash_claims (flash_sale_id, user_id)` enforces one claim per customer in the database, as a backstop to the Redis check. A customer whose claim expired may try again, so the job that saves a claim must reuse the expired row (set it back to `reserved` with the new id and `expires_at`) instead of inserting a second one, which the index would refuse.

## High-level design

```mermaid
flowchart LR
  U["Customers"] --> CDN["CDN: sale page and JSON cached 1 to 2 s"]
  U --> WAF["WAF / edge rate limits, bot rules"]
  WAF --> LB["Load balancer"]
  LB --> APP["Laravel claim endpoint (Octane)"]
  APP -->|"Lua script: check and decrement"| R[("Redis: stock counter, buyers set")]
  APP -->|"winners only"| Q[("Queue: flash-orders")]
  Q --> W["Workers"]
  W --> DB[("MySQL: claims, orders")]
  SCH["Scheduler"] -->|"expire unpaid claims, return stock"| R
```

The key idea: **Redis is the gatekeeper**. MySQL only sees the 500 winners, and it sees them through a queue at a pace it can handle.

## Deep dives

### Atomic claim in Redis

The check "is there stock left and has this user not bought yet?" and the decrement must happen atomically. A Lua script runs atomically inside Redis, so no other command can interleave.

```php
<?php

namespace App\FlashSale;

use Illuminate\Support\Facades\Cache;
use Illuminate\Support\Facades\Redis;

class ClaimGate
{
    /**
     * KEYS[1] = stock counter, KEYS[2] = set of buyers.
     * Returns 1 (claimed), 0 (sold out) or -1 (already claimed).
     */
    private const SCRIPT = <<<'LUA'
if redis.call('SISMEMBER', KEYS[2], ARGV[1]) == 1 then
  return -1
end
local stock = tonumber(redis.call('GET', KEYS[1]) or '0')
if stock <= 0 then
  return 0
end
redis.call('DECR', KEYS[1])
redis.call('SADD', KEYS[2], ARGV[1])
return 1
LUA;

    public function claim(int $saleId, int $userId): int
    {
        return (int) Redis::eval(self::SCRIPT, 2, "flash:{$saleId}:stock", "flash:{$saleId}:buyers", $userId);
    }

    /** Called when a claim expires unpaid: return the unit and let the user try again. */
    public function release(int $saleId, int $userId): void
    {
        Redis::eval(
            "if redis.call('SREM', KEYS[2], ARGV[1]) == 1 then redis.call('INCR', KEYS[1]) end return 1",
            2,
            "flash:{$saleId}:stock",
            "flash:{$saleId}:buyers",
            $userId,
        );

        // The claim endpoint answers from this flag before it asks Redis for stock.
        Cache::forget("flash:{$saleId}:sold_out");
    }
}
```

The stock counter is loaded into Redis before the sale (`SET flash:42:stock 500`), from the database value.

`release()` must also clear the `sold_out` flag that the claim endpoint sets below. The flag lives for 15 minutes and unpaid claims expire after 10, so without that line every returned unit would be refused as "Sold out" until the flag expires.

### The claim endpoint

```php
<?php

namespace App\Http\Controllers;

use App\FlashSale\ClaimGate;
use App\Jobs\CreateFlashOrder;
use App\Models\FlashSale;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\Cache;
use Illuminate\Support\Str;

class ClaimFlashSaleController
{
    public function __invoke(Request $request, int $saleId, ClaimGate $gate): JsonResponse
    {
        // Sale metadata from the cache, never from MySQL on this path.
        $sale = Cache::remember("flash:{$saleId}:meta", now()->addMinutes(10), fn () => FlashSale::findOrFail($saleId)->only(['id', 'starts_at', 'ends_at']));

        if (now()->lt($sale['starts_at'])) {
            return response()->json(['message' => 'The sale has not started yet.'], 409);
        }

        if (Cache::get("flash:{$saleId}:sold_out")) {
            return response()->json(['message' => 'Sold out'], 409); // cheapest possible rejection
        }

        $result = $gate->claim($saleId, $request->user()->id);

        if ($result === 0) {
            Cache::put("flash:{$saleId}:sold_out", true, now()->addMinutes(15));

            return response()->json(['message' => 'Sold out'], 409);
        }

        if ($result === -1) {
            return response()->json(['message' => 'You have already claimed this deal.'], 409);
        }

        $claimId = (string) Str::ulid();
        CreateFlashOrder::dispatch($claimId, $saleId, $request->user()->id)->onQueue('flash-orders');

        return response()->json([
            'claim_id' => $claimId,
            'pay_before' => now()->addMinutes(10)->toIso8601String(),
            'checkout_url' => "/checkout/flash/{$claimId}",
        ], 201);
    }
}
```

The queued job writes the claim row and the order to MySQL. If the database insert fails permanently, the job's `failed()` method calls `$gate->release()` so the unit goes back on sale.

### Shaping the traffic before it arrives

```mermaid
sequenceDiagram
  participant U as Customer
  participant CDN as CDN
  participant App as Laravel
  participant R as Redis
  U->>CDN: GET sale page (every few seconds)
  CDN-->>U: cached page, countdown runs in the browser
  Note over U: At 12:00 the button activates, with a random 0 to 2 s delay
  U->>App: POST /claim
  App->>R: sold_out flag?
  alt sold out
    App-->>U: 409 Sold out
  else stock left
    App->>R: Lua claim
    R-->>App: 1
    App-->>U: 201 Claimed, pay within 10 minutes
  end
```

- **Cache the sale page and JSON at the CDN** for one or two seconds: thousands of refreshes become a handful of origin requests.
- **Countdown in the browser** from a server timestamp; do not poll the server for "has it started?".
- **Jitter the button**: activating it with a small random delay spreads a 1-second spike over several seconds.
- **Rate limit** the claim endpoint per user and per IP, at the edge and in Laravel ([Rate Limiting](../docs/07-rate-limiting.md)).
- **Require login before the sale** and, for very hot sales, a captcha or a verified phone number, to slow down bots.
- **Waiting room** for extreme cases: a queue page that lets users in at a fixed rate. Several CDNs offer this as a feature.

### Isolating the sale from the rest of the store

- Run the claim endpoint on its own app servers or at least its own route group with minimal middleware; Octane helps a lot here.
- Use a separate Redis instance for the sale so a hot key cannot slow down sessions and cache for the whole store.
- Give `flash-orders` its own workers, sized to what MySQL handles comfortably (the 500 orders can take a minute; that is fine).
- Load test the whole flow at two to three times the expected peak before the day, and rehearse the runbook.

## Failure modes

| Failure | Effect | Mitigation |
| --- | --- | --- |
| Redis down during the sale | No claims possible | Redis with a replica and fast failover; pause the sale with a clear message rather than falling back to MySQL under full load |
| Order job fails for a winner | Unit claimed but no order | Retries, then `failed()` releases the unit; reconciliation compares the buyers set with claims |
| Unpaid claims | Units stuck | Expiry job releases claims after 10 minutes; sale shows "units may become available" |
| Bots | Real customers lose | Login, phone verification, per-account limits, captcha, edge bot rules |
| Clock differences between servers | Sale opens early on one server | Use one time source (NTP everywhere) and compare with the cached `starts_at` |
| CDN caches "sold out" too long | Released units are not visible | Very short TTL on the sale JSON, separate from the claim endpoint |

## Trade-offs

- **Redis gatekeeper vs database locks**: Redis handles thousands of atomic operations per second on one key; a MySQL row lock on one product would serialise every request and pile up connections. The cost is keeping Redis and MySQL consistent, handled by the queue, reconciliation and the database unique index.
- **Reserve then pay vs pay to claim**: reserving first feels fair and fast, but some units sit unpaid for 10 minutes. Requiring payment first is slower and loses more customers at the gateway.
- **Fairness vs simplicity**: a waiting room or a lottery (register interest, draw winners) is fairer than "fastest click wins" and removes the spike entirely, at the cost of excitement and extra product work.
- **Separate infrastructure vs shared**: dedicated servers and Redis for the sale cost money for one day, but protect regular sales, which usually matter more.

## Key takeaways

- The hard part is not selling 500 units, it is rejecting tens of thousands of requests cheaply.
- Make Redis the atomic gatekeeper with a Lua script; let only winners reach MySQL through a queue.
- Cache the sale page at the CDN, run the countdown in the browser and add jitter to the button.
- Isolate the sale from the rest of the store, and back Redis decisions with database unique indexes and reconciliation.
- Load test and rehearse: a flash sale is a scheduled incident.

[Back to the README](../README.md) · Previous case study: [Notification System](03-notification-system.md) · Next case study: [Multi-tenant SaaS](05-multi-tenant-saas.md)
