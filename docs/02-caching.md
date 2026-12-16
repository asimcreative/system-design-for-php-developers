# 2. Caching

[Back to the README](../README.md) · Previous: [Scalability Fundamentals](01-fundamentals.md) · Next: [Queues and Background Jobs](03-queues.md)

Caching is the cheapest way to make a PHP application faster and to protect the database. It is also the easiest way to show users stale or wrong data. This chapter covers where to cache, which pattern to use, and how to keep the cache correct.

## In this chapter

- [Cache layers](#cache-layers)
- [Cache-aside with Cache::remember](#cache-aside-with-cacheremember)
- [Invalidation strategies](#invalidation-strategies)
- [Cache stampede and locks](#cache-stampede-and-locks)
- [Stale-while-revalidate with Cache::flexible](#stale-while-revalidate-with-cacheflexible)
- [Choosing keys and TTLs](#choosing-keys-and-ttls)
- [Redis memory and eviction](#redis-memory-and-eviction)

## Cache layers

Every layer you can serve a response from is a layer that never reaches PHP or MySQL.

```mermaid
flowchart LR
  U["User"] --> BC["Browser cache"]
  BC --> CDN["CDN edge cache"]
  CDN --> NG["Nginx / full-page cache"]
  NG --> APP["Laravel app"]
  APP --> RC[("Redis: application cache")]
  APP --> DB[("MySQL")]
  APP --> OP["OPcache + config, route and view caches"]
```

| Layer | What to cache | Tool |
| --- | --- | --- |
| Browser | CSS, JS, images with hashed file names | `Cache-Control: public, max-age=31536000, immutable` |
| CDN | Static assets, public pages, images | Cloudflare, CloudFront, Bunny |
| Full page | Pages that are the same for every guest | Response cache middleware, Nginx `fastcgi_cache` |
| Application | Query results, computed values, API responses | `Cache` facade with Redis |
| Framework | Config, routes, events, compiled views | `php artisan optimize`, OPcache |

Work from the outside in: a CDN hit costs nothing on your servers, while an application cache hit still boots Laravel.

## Cache-aside with Cache::remember

**Cache-aside** (lazy loading) is the default pattern: read from the cache; on a miss, load from the database and store the result.

```mermaid
sequenceDiagram
  participant App as Laravel
  participant Cache as Redis
  participant DB as MySQL
  App->>Cache: GET products:featured
  alt cache hit
    Cache-->>App: cached value
  else cache miss
    Cache-->>App: null
    App->>DB: SELECT featured products
    DB-->>App: rows
    App->>Cache: SET products:featured (TTL 10 min)
  end
```

```php
<?php

use App\Models\Product;
use Illuminate\Support\Facades\Cache;

$featured = Cache::remember('products:featured', now()->addMinutes(10), function () {
    return Product::query()
        ->where('is_featured', true)
        ->with('images')
        ->orderBy('sort_order')
        ->limit(12)
        ->get();
});
```

Other patterns, for completeness:

- **Write-through**: update the cache whenever you write to the database. Reads are always warm, but every write pays the cost, and data that is never read still fills the cache.
- **Write-behind**: write to the cache and flush to the database later. Fast, but you can lose data. Rarely the right choice for business data in PHP apps.
- **Read-through**: the cache itself loads from the database. Laravel's `remember` gives you the same behaviour from application code.

## Invalidation strategies

There are only a few ways to keep cached data correct. Pick one per piece of data, deliberately.

1. **Time-based expiry (TTL)**: simplest. Accept that data can be up to TTL seconds old. Good for listings, counts and dashboards.
2. **Explicit delete on write**: delete the key when the underlying data changes, usually from a model event or observer.
3. **Versioned keys**: include a version or `updated_at` timestamp in the key. Changing data produces a new key, and old keys expire on their own.

```php
<?php

namespace App\Observers;

use App\Models\Product;
use Illuminate\Support\Facades\Cache;

class ProductObserver
{
    public function saved(Product $product): void
    {
        Cache::forget("products:{$product->id}");

        if ($product->wasChanged('is_featured') || $product->is_featured) {
            Cache::forget('products:featured');
        }
    }

    public function deleted(Product $product): void
    {
        Cache::forget("products:{$product->id}");
        Cache::forget('products:featured');
    }
}
```

Versioned keys avoid a whole class of race conditions:

```php
<?php

use Illuminate\Support\Facades\Cache;

$key = sprintf('product:%d:v%d', $product->id, $product->updated_at->timestamp);

$html = Cache::remember($key, now()->addDay(), fn () => view('products.card', compact('product'))->render());
```

Be careful with **deleting inside a transaction**: if you delete the key before the transaction commits, another request can re-cache the old value. Use `DB::afterCommit()` or set `$afterCommit = true` on observers so invalidation runs only after the commit.

## Cache stampede and locks

When a popular key expires, hundreds of requests can miss at the same moment and all run the same expensive query. That is a **cache stampede** (thundering herd).

Ways to prevent it:

- **Atomic locks**: only one request rebuilds; the others wait briefly or serve the old value.
- **Stale-while-revalidate**: serve the old value and refresh in the background (next section).
- **Jittered TTLs**: add a random few seconds so related keys do not expire together.
- **Pre-warming**: refresh important keys from a scheduled job before they expire.

```php
<?php

use App\Services\ReportBuilder;
use Illuminate\Support\Facades\Cache;

$report = Cache::get('reports:sales-today');

if ($report === null) {
    $report = Cache::lock('locks:reports:sales-today', 30)->block(5, function () {
        // Another request may have rebuilt it while we waited for the lock.
        return Cache::remember('reports:sales-today', now()->addMinutes(5), fn () => app(ReportBuilder::class)->salesToday());
    });
}
```

## Stale-while-revalidate with Cache::flexible

Laravel's `Cache::flexible()` implements stale-while-revalidate: within the first window the value is fresh; within the second window the stale value is returned immediately and refreshed after the response is sent.

```php
<?php

use App\Models\Order;
use Illuminate\Support\Facades\Cache;

// Fresh for 5 minutes, then served stale for up to 15 more while it refreshes.
$stats = Cache::flexible('dashboard:stats', [300, 900], function () {
    return [
        'orders_today' => Order::whereDate('created_at', today())->count(),
        'revenue_today' => Order::whereDate('created_at', today())->sum('total'),
    ];
});
```

This is ideal for dashboards and listings where a few minutes of staleness is fine and latency matters more.

## Choosing keys and TTLs

- **Namespace keys**: `products:42`, `users:7:permissions`, `tenant:15:settings`. It makes debugging and targeted deletes easy.
- **Include everything that changes the result**: locale, currency, tenant, user role, page number. A key of `products:list` for a list that depends on the city and the language will leak one user's view to another.
- **Never cache per-user data under a shared key**, and never cache responses that contain CSRF tokens or personal data in a shared full-page cache.
- **Pick TTLs from the business**: how stale may this be? Exchange rates: minutes. Category tree: hours. Product page: until it changes (explicit invalidation plus a long TTL as a safety net).
- **Cache tags** (`Cache::tags(['products'])`) help flush groups of keys, but they are only supported by some stores (Redis and Memcached), and they add overhead. Versioned keys are often simpler.

## Redis memory and eviction

Redis keeps everything in memory, so plan for it:

- Set `maxmemory` and an eviction policy. For a pure cache, `allkeys-lru` (or `allkeys-lfu`) is a good default.
- **Do not share one Redis database between cache and queues** with an eviction policy: Redis could evict queued jobs. Use separate Redis instances, or at least a non-evicting instance for queues and sessions.
- Watch the hit ratio (`keyspace_hits` vs `keyspace_misses` in `INFO stats`). A low ratio means keys are too specific or TTLs are too short.
- Avoid huge values. Caching a 5 MB collection means every hit transfers and unserialises 5 MB. Cache ids or a trimmed array instead of full Eloquent models with relations.

## Common mistakes

- **Caching without invalidation**, then adding a "clear cache" button for the client to press.
- **Caching Eloquent models with loaded relations**, which bloats memory and goes stale in surprising ways.
- **Keys missing a dimension** (locale, tenant, currency), so users see each other's data.
- **Using the `file` cache driver with several servers**, so each server has a different cache.
- **One Redis instance with eviction for cache, sessions and queues together.**
- **Running `php artisan cache:clear` on deploy** when you only needed `php artisan optimize`, causing a stampede on every release.

## Key takeaways

- Cache from the outside in: browser and CDN first, then full-page, then application data.
- Use cache-aside with `Cache::remember` and decide the invalidation strategy (TTL, explicit delete or versioned keys) for each piece of data.
- Protect hot keys from stampedes with locks, `Cache::flexible` or pre-warming.
- Keys must include every input that changes the result, and Redis needs memory limits and the right eviction policy.

[Back to the README](../README.md) · Previous: [Scalability Fundamentals](01-fundamentals.md) · Next: [Queues and Background Jobs](03-queues.md)
