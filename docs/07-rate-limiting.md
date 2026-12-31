# 7. Rate Limiting

[Back to the README](../README.md) · Previous: [Sharding Basics](06-sharding.md) · Next: [File Storage](08-file-storage.md)

Rate limiting caps how often a client can do something in a time window. It protects your servers from abuse and accidental floods, protects your wallet from SMS and API bills, and keeps one noisy customer from degrading the service for everyone. Laravel's `RateLimiter` covers most needs with a few lines.

## In this chapter

- [Why rate limit](#why-rate-limit)
- [Algorithms](#algorithms)
- [Named limiters for routes](#named-limiters-for-routes)
- [Protecting login, OTP and password reset](#protecting-login-otp-and-password-reset)
- [Limits per plan and per tenant](#limits-per-plan-and-per-tenant)
- [Limiting outgoing calls](#limiting-outgoing-calls)
- [Where to enforce limits](#where-to-enforce-limits)
- [Responding to limited clients](#responding-to-limited-clients)

## Why rate limit

- **Security**: slow down password guessing, OTP brute force and credential stuffing.
- **Cost**: every OTP SMS costs money; a bot requesting OTPs in a loop can burn through your SMS balance overnight.
- **Fairness**: one API customer's script should not slow down everyone else.
- **Stability**: shed load before it reaches the database.
- **Third-party limits**: payment, courier and messaging APIs have their own limits; exceeding them gets you blocked.

## Algorithms

```mermaid
flowchart LR
  subgraph FW["Fixed window"]
    F1["Count requests per minute bucket"] --> F2["Reset at the start of each minute"]
  end
  subgraph SW["Sliding window"]
    S1["Weight previous and current window"] --> S2["Smooth limit, no burst at the boundary"]
  end
  subgraph TKB["Token bucket"]
    T1["Bucket refills at a steady rate"] --> T2["Each request takes a token, bursts allowed up to capacity"]
  end
```

| Algorithm | How it works | Pros | Cons |
| --- | --- | --- | --- |
| Fixed window | Counter per key per window (for example per minute) | Simple, cheap: one `INCR` with expiry | Up to double the limit at a window boundary |
| Sliding window log | Store a timestamp per request, count the last N seconds | Exact | Memory grows with traffic |
| Sliding window counter | Weighted mix of previous and current window counts | Smooth and cheap | Approximate |
| Token bucket | Tokens refill at a fixed rate up to a capacity | Allows short bursts, smooth average | Slightly more state |
| Leaky bucket | Requests queue and drain at a fixed rate | Smooth output to a downstream service | Adds latency |

Laravel's `RateLimiter` uses fixed windows stored in the cache. Use a shared cache store such as Redis so every server sees the same counters.

## Named limiters for routes

Define limiters in a service provider and attach them with the `throttle` middleware.

```php
<?php

namespace App\Providers;

use Illuminate\Cache\RateLimiting\Limit;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\RateLimiter;
use Illuminate\Support\ServiceProvider;

class AppServiceProvider extends ServiceProvider
{
    public function boot(): void
    {
        // 60 requests per minute per user, or per IP for guests
        RateLimiter::for('api', function (Request $request) {
            return Limit::perMinute(60)->by($request->user()?->id ?: $request->ip());
        });

        // Searches are expensive: tighter limit, plus a global cap
        RateLimiter::for('search', function (Request $request) {
            return [
                Limit::perMinute(20)->by('user:'.($request->user()?->id ?: $request->ip())),
                Limit::perMinute(2000)->by('search:global'),
            ];
        });
    }
}
```

```php
<?php

use App\Http\Controllers\ProductSearchController;
use Illuminate\Support\Facades\Route;

Route::middleware('throttle:search')->get('/search', ProductSearchController::class);
```

When a limit is exceeded, Laravel responds with `429 Too Many Requests` and `Retry-After` and `X-RateLimit-*` headers.

## Protecting login, OTP and password reset

Authentication endpoints need limits on **several keys at once**: per phone number or email (protects the account), per IP (slows down one attacker) and sometimes globally (protects your SMS budget).

```php
<?php

namespace App\Http\Controllers;

use App\Services\OtpSender;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\RateLimiter;

class SendOtpController
{
    public function __invoke(Request $request, OtpSender $otp): JsonResponse
    {
        $data = $request->validate(['phone' => ['required', 'regex:/^03\d{9}$/']]);

        // IP first: a blocked IP must not use up the quota of the numbers it asks for.
        $keys = [
            'otp:ip:'.$request->ip() => [10, 3600],  // 10 per hour per IP
            'otp:phone:'.$data['phone'] => [3, 600],  // 3 per 10 minutes per number
        ];

        foreach ($keys as $key => [$max, $decay]) {
            // hit() counts this request and returns the new total in one step.
            if (RateLimiter::hit($key, $decay) > $max) {
                return response()->json([
                    'message' => 'Too many OTP requests. Please try again later.',
                    'retry_after' => RateLimiter::availableIn($key),
                ], 429);
            }
        }

        $otp->send($data['phone']);

        return response()->json(['message' => 'OTP sent.']);
    }
}
```

Count first, then decide. With `tooManyAttempts()` before `hit()`, requests that arrive at the same moment all read the old count, all pass, and each one sends an SMS. `RateLimiter::attempt()` checks and counts in that order too, so it does not close the gap.

Also:

- **Verify attempts separately** from send attempts: 5 wrong codes should invalidate the OTP.
- **Do not reveal** whether an account exists in the response.
- **Add a captcha** or proof-of-work after repeated failures, rather than blocking forever.
- **Clear the counter on success** for login (`RateLimiter::clear($key)`), so a user who mistyped twice is not penalised later.

## Limits per plan and per tenant

For APIs sold on plans, the limit depends on who is calling. Return different `Limit` objects per plan, and include the tenant in the key.

```php
<?php

use Illuminate\Cache\RateLimiting\Limit;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\RateLimiter;

RateLimiter::for('partner-api', function (Request $request) {
    $tenant = $request->user()->tenant;

    return match ($tenant->plan) {
        'enterprise' => Limit::perMinute(3000)->by("tenant:{$tenant->id}"),
        'business' => Limit::perMinute(600)->by("tenant:{$tenant->id}"),
        default => Limit::perMinute(60)->by("tenant:{$tenant->id}"),
    };
});
```

Document the limits, return them in headers, and give customers a way to see their usage. Unexpected 429 errors without explanation create support tickets.

## Limiting outgoing calls

Rate limits also apply in the other direction: your queue workers must not exceed the limits of the APIs you call. Use the `RateLimited` job middleware, or `Redis::throttle()` for finer control.

```php
<?php

namespace App\Jobs;

use App\Models\Message;
use App\Services\SmsGateway;
use Illuminate\Contracts\Queue\ShouldQueue;
use Illuminate\Foundation\Queue\Queueable;
use Illuminate\Queue\Middleware\RateLimited;

class SendSms implements ShouldQueue
{
    use Queueable;

    public int $tries = 10;

    public function __construct(public Message $message)
    {
    }

    /** Uses RateLimiter::for('sms-gateway', ...) defined in a service provider, e.g. 50 per second. */
    public function middleware(): array
    {
        return [new RateLimited('sms-gateway')];
    }

    public function handle(SmsGateway $gateway): void
    {
        $gateway->send($this->message->phone, $this->message->body);
    }
}
```

Jobs over the limit are released back to the queue and tried again later, so they count against `$tries`. Prefer `retryUntil()` for rate-limited jobs.

## Where to enforce limits

```mermaid
flowchart LR
  C["Clients"] --> E["CDN / WAF: per-IP limits, bot rules"]
  E --> N["Nginx: limit_req per IP"]
  N --> L["Laravel: per user, per tenant, per action"]
  L --> Q["Queue middleware: outgoing API limits"]
```

- **Edge (CDN or WAF)**: cheapest place to drop floods and obvious bots, before they reach your servers.
- **Nginx `limit_req`**: protects PHP-FPM from bursts per IP.
- **Laravel**: the only layer that knows the user, tenant, plan and action. Business rules belong here.
- **Queues**: for limits imposed by third parties.

IP-based limits are blunt: many users in Pakistan share IP addresses through mobile carrier NAT, so a strict per-IP limit can block a whole carrier's users. Prefer per-account or per-phone keys, and keep per-IP limits generous.

## Responding to limited clients

- Return **429** with `Retry-After`, and a clear JSON message for APIs.
- In the UI, disable the button and show a countdown ("You can request a new code in 2:00") instead of a generic error.
- Log and monitor 429s: a spike means either an attack or a limit that is too tight.

## Common mistakes

- **Using the `file` or `array` cache store for rate limits** with several servers, so each server counts separately.
- **Only per-IP limits** on login and OTP, which attackers bypass with many IPs while shared mobile IPs block real users.
- **No limit on OTP sending**, which turns into an SMS bill.
- **Same limit for every endpoint**: searches, exports and logins need different limits.
- **Ignoring third-party limits** until the provider blocks your account.

## Key takeaways

- Rate limits protect security, cost, fairness and stability.
- Laravel's `RateLimiter` with Redis covers per-user, per-tenant, per-plan and multi-key limits.
- Protect login, OTP and password reset with limits per account and per IP, plus attempt limits on verification.
- Respect outgoing API limits with the `RateLimited` job middleware.
- Enforce coarse limits at the edge and business limits in Laravel, and always return 429 with `Retry-After`.

[Back to the README](../README.md) · Previous: [Sharding Basics](06-sharding.md) · Next: [File Storage](08-file-storage.md)
