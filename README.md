# System Design for PHP Developers: scaling Laravel apps, with diagrams and case studies

System Design for PHP Developers is a free, open-source system design guide for PHP and Laravel developers that explains caching, queues, database scaling, read replicas, sharding, rate limiting, file storage, search and observability, with Mermaid diagrams, Laravel code and five worked case studies. It is written by [Muhammad Asim Saleem](https://www.asimsaleem.dev).

**Start reading: [Scalability Fundamentals](docs/01-fundamentals.md)** · Get a local copy: `git clone https://github.com/asimcreative/system-design-for-php-developers.git`

[![CI](https://github.com/asimcreative/system-design-for-php-developers/actions/workflows/ci.yml/badge.svg)](https://github.com/asimcreative/system-design-for-php-developers/actions/workflows/ci.yml) [![Chapters: 10](https://img.shields.io/badge/chapters-10-success.svg)](#chapters) [![Case studies: 5](https://img.shields.io/badge/case%20studies-5-blue.svg)](#case-studies) [![Diagrams: Mermaid](https://img.shields.io/badge/diagrams-Mermaid-ff3670.svg)](#how-to-read-this-guide) [![Laravel 12 and 13](https://img.shields.io/badge/Laravel-12%20%7C%2013-FF2D20.svg?logo=laravel&logoColor=white)](https://laravel.com/docs) [![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Most system design material is written for Java or Go teams running hundreds of microservices. This guide is for the rest of us: PHP and Laravel developers who run real products on a few servers, want to understand what happens when traffic grows, and want to answer system design interview questions with confidence. Every idea comes with the Laravel feature or package that implements it.

> **Tip:** Pehle [Scalability Fundamentals](docs/01-fundamentals.md) parhein. Baqi chapters kisi bhi tarteeb mein parhe ja sakte hain, aur case studies mein sab kuch ek saath istemal hota hai.

## Features

- **10 chapters** on the building blocks of scalable PHP apps: fundamentals, caching, queues, database scaling, read replicas, sharding, rate limiting, file storage, search and observability.
- **5 case studies** (URL shortener, e-commerce checkout, notification system, flash sale, multi-tenant SaaS), each with requirements, estimates, API, data model, design, failure modes and trade-offs.
- **Mermaid diagrams** that GitHub renders directly in Markdown.
- **Laravel code** for every idea, targeting Laravel 12 and 13 on PHP 8.3+.
- **A six-step structure** for system design interviews and design documents.
- **Checked in CI:** links, required sections, Mermaid syntax and PHP snippets are verified on every push.

## Who this guide is for

- **Laravel developers** whose app is getting slower as traffic and data grow.
- **Mid-level PHP developers** preparing for senior roles or system design interviews.
- **Freelancers and agencies** who need to explain architecture decisions to clients.
- **Students** who know Laravel basics and want to understand how large systems work.

## Chapters

| # | Chapter | What you will learn |
| --- | --- | --- |
| 1 | [Scalability Fundamentals](docs/01-fundamentals.md) | The PHP request lifecycle, latency numbers, vertical vs horizontal scaling, stateless servers, load balancing, estimates |
| 2 | [Caching](docs/02-caching.md) | Cache layers, cache-aside, invalidation, stampedes and locks, `Cache::flexible`, keys, TTLs and Redis eviction |
| 3 | [Queues and Background Jobs](docs/03-queues.md) | When to queue, Horizon, retries and backoff, idempotency, batches and chains, dead letters, scaling workers |
| 4 | [Database Scaling](docs/04-database-scaling.md) | Indexes and EXPLAIN, N+1 queries, pagination, connection limits, partitioning, archiving, zero-downtime migrations |
| 5 | [Read Replicas](docs/05-read-replicas.md) | Primary-replica replication, Laravel read and write connections, the `sticky` option, replication lag |
| 6 | [Sharding Basics](docs/06-sharding.md) | When to shard, shard keys, routing in Laravel, cross-shard queries, unique ids, multi-tenancy |
| 7 | [Rate Limiting](docs/07-rate-limiting.md) | Fixed window, sliding window and token bucket, `RateLimiter`, per-plan limits, protecting OTP and login, outgoing limits |
| 8 | [File Storage](docs/08-file-storage.md) | Object storage, direct uploads with presigned URLs, image processing on queues, CDNs, private files, backups |
| 9 | [Search](docs/09-search.md) | `LIKE` vs full-text vs search engines, Laravel Scout, Meilisearch and Typesense, keeping the index in sync, Urdu text |
| 10 | [Observability](docs/10-observability.md) | Logs, metrics and traces, structured logging, Pulse and Telescope, health checks, SLOs and alerts |

## Case studies

Each case study follows the same structure: requirements, capacity estimates, API design, data model, high-level design, deep dives, failure modes, trade-offs and key takeaways.

| # | Case study | Main topics |
| --- | --- | --- |
| 1 | [URL Shortener](case-studies/01-url-shortener.md) | Short code generation, read-heavy caching, redirects, click analytics through a queue |
| 2 | [E-commerce Checkout](case-studies/02-ecommerce-checkout.md) | Stock reservation, idempotency keys, payment gateway callbacks, cash on delivery, the outbox pattern |
| 3 | [Notification System](case-studies/03-notification-system.md) | Email, SMS, WhatsApp and push, user preferences, fan-out, provider failover, rate limits |
| 4 | [Flash Sale](case-studies/04-flash-sale.md) | Extreme contention on stock, Redis counters, waiting rooms, protecting the database |
| 5 | [Multi-tenant SaaS](case-studies/05-multi-tenant-saas.md) | Tenant isolation models, noisy neighbours, per-tenant limits, storage, search and growing into shards |

## How to read this guide

- Read [chapter 1](docs/01-fundamentals.md) first: it introduces the vocabulary and the estimation method used everywhere else.
- Diagrams are written in [Mermaid](https://mermaid.js.org), which GitHub renders directly in Markdown. You can copy any diagram into your own docs.
- Code targets **Laravel 12 and 13** on **PHP 8.3+**. Snippets are short and focused; they leave out imports only where the class is obvious.
- Numbers (latency, throughput) are rough orders of magnitude for reasoning, not benchmarks. Measure your own system.

### A system design answer in six steps

Use the same structure in interviews and in real design documents:

1. **Clarify requirements**: functional (what it does) and non-functional (latency, availability, consistency).
2. **Estimate scale**: requests per second at peak, storage, read-to-write ratio.
3. **Design the API** and **the data model**.
4. **Draw the high-level design**: clients, load balancer, app servers, cache, queue, database, storage.
5. **Deep dive** into the hardest parts: hot paths, contention, consistency.
6. **Discuss failure modes and trade-offs**: what breaks, what you chose, and why.

## Checks

`npm test` (Node 22+, no dependencies) runs unit tests and then checks the whole guide:

- relative links and `#anchor` links between files,
- required sections in every chapter and case study, in order,
- a structural lint of every Mermaid diagram (diagram type, brackets, quotes, block nesting, sequence and ER statements),
- `php -l` on every PHP snippet, when PHP is installed,
- the flash sale case study's `ClaimGate` and claim controller, run with small Laravel stand-ins against a real Redis (database 15 at `REDIS_HOST`:`REDIS_PORT`, default `127.0.0.1:6379`): claim, sold out, release and claim again. Skipped when PHP or Redis is missing.

```bash
npm test
```

## Contributing

Corrections, better diagrams and new case studies are welcome. Please read [CONTRIBUTING.md](CONTRIBUTING.md) and run `npm test` before opening a pull request.

## FAQ

### Is this system design guide free?

Yes. It is open source under the [MIT License](LICENSE), so you can read, copy and adapt it, including the diagrams and code.

### Do I need microservices to scale a Laravel app?

No. A well-structured Laravel monolith with Redis, queues, a read replica and a CDN handles a lot of traffic. This guide shows how far that goes and what to do after.

### Is this enough for system design interviews?

It covers the building blocks and the six-step answer structure that interviewers look for, with PHP-specific depth. Practise by redoing the case studies on a whiteboard without looking.

### Which Laravel and PHP versions does the code target?

Laravel 12 and 13 on PHP 8.3 or newer. Snippets are short and focused and are linted with `php -l` in the checks.

### Why Mermaid and not images?

Mermaid diagrams are text: they render on GitHub, are easy to review in pull requests, and you can edit them.

### Does this apply to WordPress or Symfony?

The concepts do. The code examples use Laravel, but caching, queues, replicas, rate limiting and observability work the same way in any PHP stack.

## License

[MIT](LICENSE). Laravel is a trademark of Taylor Otwell; this guide is not affiliated with Laravel or any product it mentions.

---

Built by [Asim Saleem](https://www.asimsaleem.dev), a Laravel developer in Karachi. If this guide helps you, a star on [GitHub](https://github.com/asimcreative/system-design-for-php-developers) helps other developers find it.
