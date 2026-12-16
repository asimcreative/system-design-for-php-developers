# Case Study 2: E-commerce Checkout

[Back to the README](../README.md) · Previous case study: [URL Shortener](01-url-shortener.md) · Next case study: [Notification System](03-notification-system.md)

Design the checkout for an online store in Pakistan built with Laravel: cart to order, stock reservation, payment by card or mobile wallet through a payment gateway, and cash on delivery (COD). Checkout is where correctness matters more than anywhere else: never sell stock you do not have, never charge twice, never lose a paid order.

Chapters used: [Queues](../docs/03-queues.md), [Database Scaling](../docs/04-database-scaling.md), [Read Replicas](../docs/05-read-replicas.md), [Rate Limiting](../docs/07-rate-limiting.md), [Observability](../docs/10-observability.md).

## Requirements

**Functional**

- Convert a cart into an order with shipping address, delivery charges by city and a total in PKR.
- Payment methods: cash on delivery, and online payment (cards and mobile wallets) through a hosted payment gateway page.
- Reserve stock when the order is placed; release it if online payment is not completed in time.
- Confirm the order to the customer by SMS or WhatsApp and email.
- COD orders may need confirmation (a call or a message) before dispatch, to reduce fake orders and returns.

**Non-functional**

- **No overselling**, even when many customers buy the last items at the same moment.
- **Exactly-once effects**: a double-clicked "Place order" button or a retried request must not create two orders or two charges.
- **Durability**: once the gateway reports a successful payment, the order must be marked paid, even if our server was down at that moment.
- Checkout latency under one second, excluding the time the customer spends on the gateway page.

## Capacity estimates

- 5,000 orders per day on normal days, 50,000 on a big sale day.
- Peak on a sale day: perhaps 20% of orders in the first hour, so 10,000 orders an hour, about **3 orders per second**, with maybe 10 times as many checkout page views and cart updates.
- That is modest for MySQL. The difficulty is not volume but **contention** on popular products and **correctness** across the payment redirect. (For extreme contention, see the [Flash Sale](04-flash-sale.md) case study.)
- Storage: an order with items and payment rows is a few KB; 50,000 orders a day is well under 1 GB per month.

## API design

```http
POST /api/checkout
Authorization: Bearer <token>
Idempotency-Key: 3f9c2a1e-7b5d-4c1a-9e8f-2d6b0a4c8e71
Content-Type: application/json

{"cart_id": 8812, "address_id": 301, "payment_method": "gateway"}

201 Created
{"order_id": 50231, "status": "pending_payment", "payment_redirect_url": "https://gateway.example.com/pay/abc123"}
```

```http
POST /api/payments/callback          (server-to-server notification from the gateway, signed)
GET  /checkout/return?order=50231    (customer's browser returns from the gateway)
GET  /api/orders/50231               (status polling for the thank-you page)
```

The `Idempotency-Key` header is created by the client once per checkout attempt and sent again on retries.

## Data model

```mermaid
erDiagram
  ORDERS ||--|{ ORDER_ITEMS : contains
  ORDERS ||--o{ PAYMENTS : "paid by"
  PRODUCTS ||--o{ ORDER_ITEMS : "sold as"
  ORDERS ||--o{ OUTBOX_MESSAGES : emits
  ORDERS {
    bigint id PK
    bigint customer_id FK
    varchar idempotency_key UK
    varchar status
    varchar payment_method "cod or gateway"
    decimal subtotal
    decimal delivery_charge
    decimal total
    varchar city
    timestamp reserved_until
  }
  ORDER_ITEMS {
    bigint id PK
    bigint order_id FK
    bigint product_id FK
    int quantity
    decimal unit_price
  }
  PRODUCTS {
    bigint id PK
    varchar sku UK
    int stock
    decimal price
  }
  PAYMENTS {
    bigint id PK
    bigint order_id FK
    varchar gateway_reference UK
    varchar status
    decimal amount
    json payload
  }
  OUTBOX_MESSAGES {
    bigint id PK
    varchar type
    json payload
    timestamp sent_at
  }
```

- Money is `DECIMAL(12,2)`, never `FLOAT`.
- `orders.idempotency_key` and `payments.gateway_reference` have unique indexes: the database enforces exactly-once.
- `order_items.unit_price` stores the price at the time of purchase.

Order states:

```mermaid
stateDiagram-v2
  [*] --> pending_payment: gateway order placed
  [*] --> pending_confirmation: COD order placed
  pending_payment --> paid: payment callback success
  pending_payment --> cancelled: reservation expired
  pending_confirmation --> confirmed: customer confirms
  pending_confirmation --> cancelled: no answer or fake order
  paid --> confirmed
  confirmed --> shipped
  shipped --> delivered
  shipped --> returned: COD refused at the door
  delivered --> [*]
  cancelled --> [*]
  returned --> [*]
```

## High-level design

```mermaid
flowchart LR
  C["Customer browser / app"] --> LB["Load balancer"]
  LB --> APP["Laravel checkout"]
  APP --> DB[("MySQL primary")]
  APP --> R[("Redis: carts, sessions, locks")]
  APP -->|"redirect"| GW["Payment gateway hosted page"]
  GW -->|"signed callback"| LB
  DB --> RELAY["Outbox relay"]
  RELAY --> Q[("Queue")]
  Q --> N["Notification jobs: SMS, WhatsApp, email"]
  Q --> COURIER["Courier booking jobs"]
  SCH["Scheduler"] -->|"expire unpaid reservations"| APP
```

Checkout reads and writes go to the **primary** (stock and order status must be fresh). Product listing and search can use replicas and caches.

## Deep dives

### Placing the order: stock reservation without overselling

Reserve stock with a **conditional atomic update** inside the same transaction that creates the order. The `WHERE stock >= ?` condition makes MySQL check and decrement in one step, so two concurrent checkouts cannot both take the last item.

```php
<?php

namespace App\Actions;

use App\Exceptions\OutOfStock;
use App\Models\Cart;
use App\Models\Order;
use Illuminate\Support\Facades\DB;

class PlaceOrder
{
    public function handle(Cart $cart, string $idempotencyKey, string $paymentMethod): Order
    {
        // A retry with the same key returns the original order instead of creating a new one.
        if ($existing = Order::firstWhere('idempotency_key', $idempotencyKey)) {
            return $existing;
        }

        return DB::transaction(function () use ($cart, $idempotencyKey, $paymentMethod) {
            // Lock rows in a consistent order (by product id) to avoid deadlocks.
            foreach ($cart->items->sortBy('product_id') as $item) {
                $reserved = DB::table('products')
                    ->where('id', $item->product_id)
                    ->where('stock', '>=', $item->quantity)
                    ->decrement('stock', $item->quantity);

                if ($reserved === 0) {
                    throw new OutOfStock($item->product_id);
                }
            }

            $order = Order::create([
                'customer_id' => $cart->customer_id,
                'idempotency_key' => $idempotencyKey, // unique index: a concurrent duplicate fails here
                'payment_method' => $paymentMethod,
                'status' => $paymentMethod === 'cod' ? 'pending_confirmation' : 'pending_payment',
                'reserved_until' => $paymentMethod === 'cod' ? null : now()->addMinutes(20),
                'subtotal' => $cart->subtotal(),
                'delivery_charge' => $cart->deliveryCharge(),
                'total' => $cart->total(),
                'city' => $cart->address->city,
            ]);

            $order->items()->createMany($cart->items->map(fn ($item) => [
                'product_id' => $item->product_id,
                'quantity' => $item->quantity,
                'unit_price' => $item->product->price,
            ])->all());

            // Outbox: notifications and courier booking are dispatched after commit by the relay.
            $order->outboxMessages()->create(['type' => 'OrderPlaced', 'payload' => ['order_id' => $order->id]]);

            return $order;
        }, attempts: 3);
    }
}
```

If two identical requests race past the `firstWhere` check, the unique index on `idempotency_key` makes the second `INSERT` fail and its transaction roll back, including the stock decrement. Catch `UniqueConstraintViolationException` in the controller and return the existing order.

### The payment flow

```mermaid
sequenceDiagram
  participant C as Customer
  participant App as Laravel
  participant DB as MySQL
  participant GW as Payment gateway
  C->>App: POST /api/checkout (Idempotency-Key)
  App->>DB: reserve stock, create order (pending_payment)
  App->>GW: create payment session (order id, amount)
  GW-->>App: redirect URL
  App-->>C: redirect to gateway page
  C->>GW: pays by card or wallet
  par server-to-server
    GW->>App: POST /api/payments/callback (signed)
    App->>App: verify signature and amount
    App->>DB: insert payment (unique gateway_reference), mark order paid
    App-->>GW: 200 OK
  and browser return
    GW-->>C: redirect to /checkout/return
    C->>App: GET /checkout/return
    App-->>C: thank-you page polls order status
  end
```

Rules for gateway integrations:

- **Trust the server-to-server callback, not the browser return.** The customer may close the tab before returning; the return URL can also be forged.
- **Verify the signature** (hash or HMAC with your merchant secret) and check that the **amount and currency match** the order.
- **Make the callback idempotent**: gateways retry callbacks. A unique index on the gateway's transaction reference turns a duplicate into a no-op.
- **Reconcile**: a scheduled job asks the gateway for the status of orders stuck in `pending_payment` (missed callbacks happen), and a daily job compares settlements with orders.
- **Respond fast**: verify, record, return 200, and do the rest (notifications, courier) in queued jobs.

### Releasing expired reservations

Customers abandon the gateway page all the time. A scheduled command returns their stock:

```php
<?php

namespace App\Console\Commands;

use App\Models\Order;
use Illuminate\Console\Command;
use Illuminate\Support\Facades\DB;

class ReleaseExpiredReservations extends Command
{
    protected $signature = 'orders:release-expired';

    protected $description = 'Cancel unpaid orders whose reservation expired and return their stock';

    public function handle(): void
    {
        Order::where('status', 'pending_payment')
            ->where('reserved_until', '<', now())
            ->chunkById(100, function ($orders) {
                foreach ($orders as $order) {
                    DB::transaction(function () use ($order) {
                        // Re-check inside the transaction: a late payment callback may have arrived.
                        $updated = Order::whereKey($order->id)
                            ->where('status', 'pending_payment')
                            ->update(['status' => 'cancelled']);

                        if ($updated === 0) {
                            return;
                        }

                        foreach ($order->items as $item) {
                            DB::table('products')->where('id', $item->product_id)->increment('stock', $item->quantity);
                        }
                    });
                }
            });
    }
}
```

A payment that arrives **after** the reservation expired (the customer paid at minute 21) must still be honoured: mark the order paid if stock can be re-reserved, otherwise refund automatically and apologise. Decide this policy up front.

### Cash on delivery

COD is very popular in Pakistan, and so are fake orders and refused deliveries. Design for it:

- Confirm COD orders by SMS or WhatsApp with a reply or a link, or by a call from the support team, before booking the courier.
- Limit open COD orders per phone number and per address, and [rate limit](../docs/07-rate-limiting.md) checkout by phone number.
- Track the refusal rate per phone number and per city; require online payment or an advance for customers with repeated refusals.
- COD orders keep stock reserved until confirmation, so set a confirmation deadline too.

## Failure modes

| Failure | Effect | Mitigation |
| --- | --- | --- |
| Double click or network retry | Duplicate orders or charges | Idempotency key with a unique index |
| Gateway callback lost | Paid order stays `pending_payment`, stock released wrongly | Reconciliation job queries the gateway; late-payment policy |
| Gateway down | No online payments | Offer COD, show a clear message, alert on payment success rate dropping |
| Our server down during callback | Callback fails | Gateways retry; reconciliation catches the rest |
| Redis down | Carts and sessions unavailable | Store carts in MySQL for logged-in users; Redis with persistence and a replica |
| Notification provider down | No confirmation SMS | Outbox plus queue retries, provider failover (see [Notification System](03-notification-system.md)) |
| Deadlocks on popular products | Failed checkouts | Consistent lock ordering, short transactions, automatic retry (`attempts: 3`) |

## Trade-offs

- **Reserve at checkout vs at payment**: reserving at checkout prevents "paid but out of stock" but holds stock for abandoned payments. A short reservation window (15 to 20 minutes) balances both.
- **Database row locks vs Redis counters for stock**: the conditional `UPDATE` is simple and correct for normal traffic. For extreme contention, a Redis counter in front of the database is faster (see [Flash Sale](04-flash-sale.md)).
- **Synchronous vs asynchronous confirmation**: sending SMS in the request is simpler but makes checkout depend on the SMS provider. The outbox and queues keep checkout fast and reliable.
- **Strict vs lenient COD**: strict confirmation reduces returns but adds friction and support work.

## Key takeaways

- Use an atomic conditional `UPDATE ... WHERE stock >= ?` inside the order transaction to prevent overselling.
- Idempotency keys and unique indexes give you exactly-once effects for orders and payments.
- Trust signed server-to-server callbacks, verify amounts, make callbacks idempotent, and reconcile with the gateway.
- Release expired reservations with a scheduled job and decide how to handle late payments.
- Design COD with confirmation, limits and refusal tracking: it is a business problem with technical solutions.

[Back to the README](../README.md) · Previous case study: [URL Shortener](01-url-shortener.md) · Next case study: [Notification System](03-notification-system.md)
