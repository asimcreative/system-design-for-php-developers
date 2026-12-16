# Case Study 1: URL Shortener

[Back to the README](../README.md) · Next case study: [E-commerce Checkout](02-ecommerce-checkout.md)

Design a service like bit.ly in Laravel: users create short links such as `https://sho.rt/aZ3kQ9` that redirect to long URLs, and see click statistics. It is a classic interview question because it is simple to describe but touches id generation, caching, read-heavy scaling and analytics.

Chapters used: [Caching](../docs/02-caching.md), [Queues](../docs/03-queues.md), [Database Scaling](../docs/04-database-scaling.md), [Rate Limiting](../docs/07-rate-limiting.md).

## Requirements

**Functional**

- Create a short link for a long URL, optionally with a custom alias (`/eid-sale`).
- Redirect `GET /{code}` to the long URL.
- Optional expiry date; expired links show a friendly page.
- Click statistics per link: total clicks, clicks per day, top countries, referrers and devices.

**Non-functional**

- Redirects must be **fast** (under 50 ms server time) and **highly available**: a broken redirect breaks someone's campaign.
- Short codes must be **unique** and should not be easy to enumerate.
- Reads vastly outnumber writes.
- Click statistics can be a few minutes behind.

## Capacity estimates

- 100,000 new links per day: about **1.2 writes per second** on average.
- Read-to-write ratio of 100:1: 10 million redirects per day, about **115 per second** on average, and maybe **1,000 per second** at peak when a link goes viral.
- Storage: 100,000 links a day times 365 days times 5 years is about 180 million links. At roughly 500 bytes per row with indexes, that is around **90 GB**: large, but a single MySQL server can hold it.
- Code length: base62 (a to z, A to Z, 0 to 9) with 7 characters gives 62^7, about **3.5 trillion** codes. Plenty.
- Clicks: 10 million click events a day is the biggest write volume in the system, much more than link creation.

## API design

```http
POST /api/links
Authorization: Bearer <token>
Content-Type: application/json

{"url": "https://shop.example.com/products/lawn-suits?utm_source=whatsapp", "alias": "eid-sale", "expires_at": "2026-12-31T23:59:59+05:00"}

201 Created
{"code": "eid-sale", "short_url": "https://sho.rt/eid-sale", "url": "https://shop.example.com/products/lawn-suits?utm_source=whatsapp"}
```

```http
GET /eid-sale

301 Moved Permanently    (or 302 Found, see trade-offs)
Location: https://shop.example.com/products/lawn-suits?utm_source=whatsapp
```

```http
GET /api/links/eid-sale/stats?from=2026-12-01&to=2026-12-16
```

## Data model

```mermaid
erDiagram
  USERS ||--o{ LINKS : creates
  LINKS ||--o{ LINK_DAILY_STATS : aggregates
  LINKS {
    bigint id PK
    varchar code UK "base62, 7 chars or custom alias"
    text url
    bigint user_id FK
    timestamp expires_at
    timestamp created_at
  }
  LINK_DAILY_STATS {
    bigint link_id PK, FK
    date day PK
    varchar country PK
    int clicks
  }
```

- `code` has a unique index: it is the lookup key for every redirect.
- Raw click events are not stored in MySQL row by row; they are aggregated (see deep dives).

## High-level design

```mermaid
flowchart LR
  U["Visitor"] --> CDN["CDN / edge"]
  CDN --> LB["Load balancer"]
  LB --> APP["Laravel redirect endpoint"]
  APP --> RC[("Redis: code to URL cache")]
  APP -.->|"cache miss"| DB[("MySQL: links")]
  APP -->|"push click event"| CQ[("Redis list: clicks")]
  CQ --> AGG["Aggregator job (every minute)"]
  AGG --> DB
  C["Link creator (dashboard / API)"] --> LB
```

- The redirect path reads from Redis first and falls back to MySQL.
- Clicks are recorded by pushing a small event to a Redis list, not by writing to MySQL in the request.
- A scheduled job drains the list every minute and upserts aggregated counts.

## Deep dives

### Generating short codes

| Approach | How | Pros | Cons |
| --- | --- | --- | --- |
| Hash the URL | `base62(substr(md5(url), 0, 7))` | Same URL gets the same code | Collisions must be handled; codes leak nothing but are deterministic |
| Encode the auto-increment id | `base62(id)` | No collisions, very short codes | Sequential: easy to enumerate all links |
| Random code | 7 random base62 characters, retry on collision | Not guessable, simple | Needs a unique index and a retry loop |
| Pre-generated pool | A job fills a table of unused codes | No collision checks at request time | Another moving part |

Random codes with a unique index are a good default. With 3.5 trillion possible codes and a few hundred million used, a collision is rare, and the unique index makes it safe.

```php
<?php

namespace App\Actions;

use App\Models\Link;
use Illuminate\Database\UniqueConstraintViolationException;
use RuntimeException;

class CreateShortLink
{
    private const ALPHABET = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';

    public function handle(string $url, int $userId, ?string $alias = null): Link
    {
        if ($alias !== null) {
            return Link::create(['code' => $alias, 'url' => $url, 'user_id' => $userId]);
        }

        for ($attempt = 0; $attempt < 5; $attempt++) {
            try {
                return Link::create(['code' => $this->randomCode(7), 'url' => $url, 'user_id' => $userId]);
            } catch (UniqueConstraintViolationException) {
                continue; // extremely rare: try another code
            }
        }

        throw new RuntimeException('Could not generate a unique short code.');
    }

    private function randomCode(int $length): string
    {
        $code = '';
        for ($i = 0; $i < $length; $i++) {
            $code .= self::ALPHABET[random_int(0, 61)];
        }

        return $code;
    }
}
```

### The redirect hot path

```php
<?php

namespace App\Http\Controllers;

use App\Models\Link;
use Illuminate\Http\RedirectResponse;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\Cache;
use Illuminate\Support\Facades\Redis;

class RedirectController
{
    public function __invoke(Request $request, string $code): RedirectResponse
    {
        $link = Cache::remember("link:{$code}", now()->addDay(), function () use ($code) {
            $link = Link::where('code', $code)->first(['id', 'url', 'expires_at']);

            // Cache misses too ("negative caching"), so bots probing random codes do not hit MySQL.
            return $link ? $link->only(['id', 'url', 'expires_at']) : false;
        });

        abort_if($link === false, 404);
        abort_if($link['expires_at'] !== null && now()->greaterThan($link['expires_at']), 410);

        Redis::rpush('clicks', json_encode([
            'link_id' => $link['id'],
            'at' => now()->timestamp,
            'country' => $request->header('CF-IPCountry', 'XX'),
            'referrer' => parse_url((string) $request->headers->get('referer'), PHP_URL_HOST),
        ]));

        return redirect()->away($link['url'], 302);
    }
}
```

- The whole redirect is one Redis read and one Redis write: well under a few milliseconds.
- Negative caching stores "not found" briefly so random scans do not reach the database. Use a shorter TTL for misses in production.
- Run the redirect route with minimal middleware (no sessions, no CSRF, no cookies). Laravel Octane makes it faster still.

### Click analytics without hammering MySQL

Writing one row per click at 1,000 clicks per second would make the analytics table the biggest load in the system. Instead:

1. Push click events to a Redis list in the request.
2. Every minute, a scheduled job pops events in batches with `LPOP clicks 1000`, aggregates them in PHP by link, day and country, and runs one `upsert()` per batch that increments counters.
3. For long-term or detailed analytics, write raw events to a column store or a log pipeline instead of MySQL.

If Redis loses the list (crash without persistence), you lose a few minutes of clicks, which is acceptable for this requirement. Enable Redis AOF persistence if it is not.

## Failure modes

| Failure | Effect | Mitigation |
| --- | --- | --- |
| Redis down | Cache misses go to MySQL; click events cannot be pushed | Fall back to MySQL reads; catch the push error and drop the click rather than failing the redirect |
| MySQL down | New links cannot be created; uncached codes fail | Cached links keep working; long TTLs on popular links; a replica for reads |
| Viral link | One key receives thousands of reads per second | Redis handles it; a CDN can cache the redirect response itself for a short time |
| Abuse: phishing or malware links | Your domain gets blocklisted | Check URLs against a safe-browsing service on creation, rate limit creation per user, allow reporting |
| Enumeration | Someone downloads all your links | Random codes, rate limits on the redirect endpoint per IP |

## Trade-offs

- **301 vs 302**: a 301 is cached by browsers, so repeat visits never reach you: faster for users, but you lose those clicks in analytics and cannot change the destination. Most shorteners with analytics use 302.
- **Random vs sequential codes**: sequential ids are shorter and collision-free but guessable. Random codes cost a unique index check.
- **Exact vs approximate analytics**: aggregating through Redis is cheap but can lose a few events during failures. Exact counting needs a durable log, which costs more.
- **Cache TTL vs editability**: long TTLs make redirects fast but delay link edits; invalidate the key on update to get both.

## Key takeaways

- Identify the hot path (redirects) and make it a single cache read; everything else can be slower.
- Random base62 codes with a unique index are simple, safe and hard to enumerate.
- Cache misses as well as hits to protect the database from scans.
- Never write analytics one row per event in the request: buffer in Redis and aggregate on a schedule.
- Decide 301 vs 302 based on whether analytics and editability matter more than repeat-visit speed.

[Back to the README](../README.md) · Next case study: [E-commerce Checkout](02-ecommerce-checkout.md)
