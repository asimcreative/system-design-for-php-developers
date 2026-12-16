# Case Study 3: Notification System

[Back to the README](../README.md) · Previous case study: [E-commerce Checkout](02-ecommerce-checkout.md) · Next case study: [Flash Sale](04-flash-sale.md)

Design a notification service for a Laravel platform that sends order updates, OTPs, reminders and marketing messages through email, SMS, WhatsApp and push notifications. It must respect user preferences, survive provider outages, and send a campaign to a million users without delaying a single OTP.

Chapters used: [Queues](../docs/03-queues.md), [Rate Limiting](../docs/07-rate-limiting.md), [Database Scaling](../docs/04-database-scaling.md), [Observability](../docs/10-observability.md).

## Requirements

**Functional**

- Channels: email, SMS, WhatsApp (business messaging templates), mobile push and in-app (database) notifications.
- Types: transactional (OTP, order confirmed, order shipped), reminders (appointment tomorrow), and marketing campaigns.
- User preferences per type and channel (for example "order updates by WhatsApp, no marketing SMS"), quiet hours, and unsubscribe links.
- Templates in English and Urdu.
- Delivery status per message: queued, sent, delivered, failed.

**Non-functional**

- **Priorities**: an OTP must arrive within seconds even while a campaign is being sent.
- **No duplicates**: a retry must not send the same SMS twice.
- **Resilience**: when one SMS provider fails, fall back to another.
- **Cost control**: SMS and WhatsApp messages cost money; never send more than intended.
- Respect provider rate limits.

## Capacity estimates

- Transactional: 200,000 messages per day, about **2 to 3 per second** on average, peaks of 30 per second.
- Campaigns: up to 1 million recipients, to be sent within one hour: about **280 messages per second** during a campaign.
- If one provider accepts 100 SMS per second on your account, a 1-million SMS campaign takes nearly 3 hours on one provider: either lower expectations, split across providers, or use cheaper channels (push, in-app, WhatsApp) where the user allows.
- Message log: 30 million rows a month at about 300 bytes is roughly 9 GB a month; partition or archive by month.

## API design

Internal API (used by other parts of the platform):

```http
POST /internal/notifications
Content-Type: application/json
Idempotency-Key: order-50231-shipped

{"user_id": 7712, "type": "order_shipped", "data": {"order_id": 50231, "tracking": "KHI123456"}, "priority": "high"}

202 Accepted
{"notification_id": "01JFA3Q9W8M2X0V6T4C1B7N5PZ"}
```

```http
POST /internal/campaigns/88/send          (starts a campaign fan-out)
GET  /api/me/notification-preferences      (user settings)
POST /webhooks/sms/{provider}              (delivery reports from providers)
```

In a Laravel monolith, the "internal API" is usually just a class: `$user->notify(new OrderShipped($order))`.

## Data model

```mermaid
erDiagram
  USERS ||--o{ NOTIFICATION_PREFERENCES : sets
  USERS ||--o{ MESSAGES : receives
  CAMPAIGNS ||--o{ MESSAGES : produces
  NOTIFICATION_PREFERENCES {
    bigint user_id PK, FK
    varchar type PK "order_updates, marketing, reminders"
    varchar channel PK "email, sms, whatsapp, push"
    boolean enabled
  }
  MESSAGES {
    char id PK "ULID"
    bigint user_id FK
    bigint campaign_id FK
    varchar dedupe_key UK
    varchar type
    varchar channel
    varchar provider
    varchar provider_message_id
    varchar status
    timestamp sent_at
    timestamp delivered_at
  }
  CAMPAIGNS {
    bigint id PK
    varchar name
    varchar status
    int total_recipients
    int sent_count
  }
```

`messages.dedupe_key` (for example `order-50231-shipped-sms`) has a unique index, so the same logical message is never recorded or sent twice.

## High-level design

```mermaid
flowchart LR
  SRC["Order, auth and booking modules"] -->|"notify()"| NS["Notification service (Laravel)"]
  CAMP["Campaign fan-out job"] --> NS
  NS --> PREF[("Preferences (cached)")]
  NS --> QH[("Queue: high")]
  NS --> QD[("Queue: default")]
  NS --> QL[("Queue: bulk")]
  QH --> W1["Workers"]
  QD --> W1
  QL --> W2["Bulk workers (rate limited)"]
  W1 --> SMS1["SMS provider A"]
  W1 -.->|"failover"| SMS2["SMS provider B"]
  W1 --> WA["WhatsApp provider"]
  W1 --> EM["Email (SES, Mailgun, SMTP)"]
  W1 --> PUSH["Push (FCM, APNs)"]
  W2 --> SMS1
  W2 --> EM
  SMS1 -->|"delivery reports"| HOOK["Webhook endpoint"]
  HOOK --> LOG[("messages table")]
```

Three queues keep priorities apart: `high` for OTPs and security alerts, `default` for order updates, `bulk` for campaigns. High-priority workers never process bulk jobs.

## Deep dives

### Laravel notifications with preferences and priorities

Laravel's notification system already supports multiple channels and queueing per channel. Add preferences in `via()` and route each channel to the right queue.

```php
<?php

namespace App\Notifications;

use App\Models\Order;
use App\Notifications\Channels\SmsChannel;
use App\Notifications\Channels\WhatsAppChannel;
use Illuminate\Bus\Queueable;
use Illuminate\Contracts\Queue\ShouldQueue;
use Illuminate\Notifications\Messages\MailMessage;
use Illuminate\Notifications\Notification;

class OrderShipped extends Notification implements ShouldQueue
{
    use Queueable;

    public function __construct(public Order $order)
    {
        $this->afterCommit();
    }

    /** Only the channels the user has enabled for order updates. */
    public function via(object $notifiable): array
    {
        $channels = $notifiable->enabledChannelsFor('order_updates'); // e.g. ['mail', 'whatsapp']

        return array_map(fn (string $channel) => match ($channel) {
            'sms' => SmsChannel::class,
            'whatsapp' => WhatsAppChannel::class,
            default => $channel,
        }, $channels);
    }

    public function viaQueues(): array
    {
        return ['mail' => 'default', SmsChannel::class => 'default', WhatsAppChannel::class => 'default'];
    }

    public function toMail(object $notifiable): MailMessage
    {
        return (new MailMessage)
            ->subject("Order #{$this->order->id} has been shipped")
            ->line("Tracking number: {$this->order->courier_tracking_number}");
    }

    public function toSms(object $notifiable): string
    {
        return __('sms.order_shipped', ['id' => $this->order->id, 'tracking' => $this->order->courier_tracking_number], $notifiable->locale);
    }
}
```

Cache preferences per user (they are read on every notification) and invalidate on change. Check quiet hours for non-urgent types: delay the job with `->delay()` until the morning rather than dropping it.

### Deduplication and idempotent sending

At-least-once queues plus provider timeouts create duplicates: the provider accepted the SMS but the response timed out, the job failed, and the retry sends it again. Layers of protection:

1. **Dedupe key on the message row**, inserted before sending: a second job for the same key stops.
2. **Status check** before calling the provider: if the row is already `sent`, skip.
3. **Provider idempotency** where supported (a client reference that the provider deduplicates).
4. **Do not retry blindly on timeouts** for paid channels: mark as `unknown` and let the delivery report or a status query settle it.

```php
<?php

namespace App\Notifications\Channels;

use App\Models\Message;
use App\Services\Sms\SmsRouter;
use Illuminate\Database\UniqueConstraintViolationException;
use Illuminate\Notifications\Notification;

class SmsChannel
{
    public function __construct(private SmsRouter $router)
    {
    }

    public function send(object $notifiable, Notification $notification): void
    {
        $dedupeKey = $notification->id.'-sms';

        try {
            $message = Message::create([
                'user_id' => $notifiable->id,
                'dedupe_key' => $dedupeKey,
                'type' => class_basename($notification),
                'channel' => 'sms',
                'status' => 'sending',
            ]);
        } catch (UniqueConstraintViolationException) {
            return; // this notification was already sent (or is being sent) by an earlier attempt
        }

        $result = $this->router->send($notifiable->phone, $notification->toSms($notifiable));

        $message->update([
            'provider' => $result->provider,
            'provider_message_id' => $result->id,
            'status' => 'sent',
            'sent_at' => now(),
        ]);
    }
}
```

`$notification->id` is a UUID that Laravel assigns once per notification and keeps across retries, which makes it a natural dedupe key.

### Provider failover

```mermaid
sequenceDiagram
  participant W as Worker
  participant R as SmsRouter
  participant A as Provider A
  participant B as Provider B
  W->>R: send(phone, text)
  R->>R: is provider A circuit open?
  alt circuit closed
    R->>A: send SMS
    alt success
      A-->>R: accepted (id)
    else error or timeout
      A-->>R: failure
      R->>R: record failure, open circuit after 5 failures in 1 minute
      R->>B: send SMS
      B-->>R: accepted (id)
    end
  else circuit open
    R->>B: send SMS
    B-->>R: accepted (id)
  end
  R-->>W: result (provider, id)
```

A **circuit breaker** stops calling a provider that keeps failing, sends traffic to the backup, and retries the primary after a cool-down. The state lives in Redis so all workers share it. Be careful to only fail over on errors where the message was definitely **not** accepted (connection refused, 5xx before acceptance); on ambiguous timeouts, failing over can deliver the SMS twice.

### Campaign fan-out

Sending to a million users means a million jobs, built without loading a million users into memory.

```php
<?php

namespace App\Jobs;

use App\Models\Campaign;
use App\Models\User;
use Illuminate\Contracts\Queue\ShouldQueue;
use Illuminate\Foundation\Queue\Queueable;

class FanOutCampaign implements ShouldQueue
{
    use Queueable;

    public function __construct(public Campaign $campaign)
    {
        $this->onQueue('bulk');
    }

    public function handle(): void
    {
        User::query()
            ->whereHas('preferences', fn ($q) => $q->where('type', 'marketing')->where('enabled', true))
            ->select('id')
            ->chunkById(1000, function ($users) {
                SendCampaignChunk::dispatch($this->campaign, $users->pluck('id')->all())->onQueue('bulk');
            });
    }
}
```

- One job per **chunk** of 500 to 1,000 recipients, not one per recipient, keeps queue overhead down; each chunk job sends with the provider's bulk API where available.
- Bulk workers use the `RateLimited` middleware to stay under provider limits (see [Rate Limiting](../docs/07-rate-limiting.md)).
- Track progress in the `campaigns` row; allow pausing (chunk jobs check the campaign status before sending).

### Delivery reports

Providers call webhooks with delivery status. Verify the signature, look the message up by `provider_message_id`, update the status, and respond quickly. Reports can arrive before your `sent` update, more than once, or out of order: only move status forward (`sent` to `delivered`, never `delivered` back to `sent`).

## Failure modes

| Failure | Effect | Mitigation |
| --- | --- | --- |
| SMS provider outage | OTPs not delivered, users cannot log in | Circuit breaker and failover provider; offer WhatsApp or email OTP as an alternative |
| Campaign floods the queue | Transactional messages delayed | Separate `bulk` queue and workers; Horizon alerts on `high` queue wait time |
| Duplicate jobs or retries | Users receive the same SMS twice; double cost | Dedupe key with unique index; careful retry rules for paid channels |
| Provider rate limit exceeded | Messages rejected, account throttled | `RateLimited` job middleware per provider |
| Invalid numbers or bounced emails | Wasted money, damaged sender reputation | Validate numbers on input, suppress hard bounces, honour unsubscribes |
| Webhook endpoint down | Delivery status missing | Providers retry; periodic status polling for recent messages |

## Trade-offs

- **One job per recipient vs per chunk**: per-recipient jobs are simpler and retry precisely; chunks are far cheaper at a million recipients.
- **Failover on timeouts**: faster delivery vs the risk of duplicates. For OTPs, a duplicate is acceptable; for marketing, it is not.
- **Storing every message**: great for support and audits, but the table grows fast; keep 90 days hot and archive the rest.
- **Build vs buy**: notification platforms exist as hosted services. Building on Laravel notifications is cheaper and flexible; a hosted platform gives templates, analytics and failover out of the box.

## Key takeaways

- Separate queues and workers by priority so campaigns never delay OTPs.
- Respect preferences, quiet hours and unsubscribes in `via()`, with cached preferences.
- Deduplicate with a unique key per message and channel, and be careful retrying paid channels.
- Use a circuit breaker and a backup provider for critical channels.
- Fan out campaigns in chunks, rate limited per provider, with progress tracking and a pause switch.

[Back to the README](../README.md) · Previous case study: [E-commerce Checkout](02-ecommerce-checkout.md) · Next case study: [Flash Sale](04-flash-sale.md)
