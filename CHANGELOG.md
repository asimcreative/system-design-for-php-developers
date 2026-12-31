# Changelog

All notable changes to this guide are documented in this file. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## Unreleased

### Fixed

- Rate limiting chapter: the OTP controller checked the limit and counted the request afterwards, so requests arriving at the same moment all passed and each sent an SMS. It now counts with `RateLimiter::hit()` and compares the returned total, and checks the IP limit first so a blocked IP does not use up a number's quota. `npm test` runs the controller with 10 interleaved requests (needs PHP).

### Added

- `npm test` runs the flash sale case study's `ClaimGate` and claim controller against a real Redis, with small stand-ins for the Laravel parts: the last unit is claimed, a second customer gets "Sold out", the unpaid claim is released (twice, to show it is returned only once) and the second customer then gets the unit. The release fix in 1.0.1 had only been checked by reading; the case study as it was before that fix fails this test. CI starts a Redis service for it; locally it is skipped when PHP or Redis is missing.

## 1.0.1 - 2026-12-21

### Fixed

- `npm test` did not recognise a code fence with more than a language in its info string (for example ` ```php title="app/Jobs/SendSms.php" `): that block was read as prose, its closing fence opened a new block, and the rest of the file was checked the wrong way round. The language is now the first word of the info string.
- Queues chapter: the idempotent notification job recorded the message as sent before sending it, so when sending failed the retry stopped at "already sent" and the customer never got it. The insert and the send now share a transaction, and the text explains the trade-off.
- Flash sale case study: returned units could not be bought, because releasing an unpaid claim left the 15-minute `sold_out` flag in place. `release()` now clears it. The data model also says how a customer whose claim expired can claim again despite the unique index.

## 1.0.0 - 2026-12-16

### Added

- Ten chapters for PHP and Laravel developers: scalability fundamentals, caching, queues and background jobs, database scaling, read replicas, sharding basics, rate limiting, file storage, search, and observability.
- Five worked case studies with requirements, capacity estimates, API design, data model, high-level design, deep dives, failure modes and trade-offs: URL shortener, e-commerce checkout, notification system, flash sale and multi-tenant SaaS.
- 35 Mermaid diagrams (flowcharts, sequence, ER and state diagrams) and 47 Laravel and PHP code examples for Laravel 12 and 13.
- Pakistan-relevant details where they fit: cash on delivery, PKR amounts, SMS and WhatsApp OTPs, Urdu and Roman Urdu search, shared mobile IPs.
- `npm test`: unit tests plus a dependency-free checker for links and anchors, required sections, Mermaid structure and `php -l` on every PHP snippet.
- Contribution guidelines.
