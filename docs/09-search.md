# 9. Search

[Back to the README](../README.md) · Previous: [File Storage](08-file-storage.md) · Next: [Observability](10-observability.md)

Search starts as `WHERE name LIKE '%shirt%'` and works fine until the products table has a few hundred thousand rows, users expect typo tolerance, and the database starts scanning tables on every keystroke. This chapter covers the options from MySQL full-text to dedicated search engines, and how to keep an index in sync with Laravel Scout.

## In this chapter

- [The search ladder](#the-search-ladder)
- [MySQL full-text search](#mysql-full-text-search)
- [Dedicated search engines](#dedicated-search-engines)
- [Laravel Scout](#laravel-scout)
- [Keeping the index in sync](#keeping-the-index-in-sync)
- [Designing the search document](#designing-the-search-document)
- [Urdu and Roman Urdu search](#urdu-and-roman-urdu-search)
- [Autocomplete at scale](#autocomplete-at-scale)

## The search ladder

| Option | Good for | Limits |
| --- | --- | --- |
| `LIKE 'term%'` on an indexed column | Prefix lookups: SKU, phone number, order number | No relevance, no typos, no words in the middle |
| `LIKE '%term%'` | Tiny tables, admin screens | Full table scan on every query |
| MySQL `FULLTEXT` | Medium datasets, basic relevance, no extra service | Weak typo tolerance, limited ranking and facets |
| Search engine (Meilisearch, Typesense, OpenSearch, Algolia) | Large catalogues, typo tolerance, facets, instant search | Another service to run and keep in sync |

Move up the ladder when users or the database tell you to, not before.

## MySQL full-text search

InnoDB supports `FULLTEXT` indexes with natural language and boolean modes. Laravel has helpers for both the index and the query.

```php
<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\Schema;

return new class extends Migration
{
    public function up(): void
    {
        Schema::table('products', function (Blueprint $table) {
            $table->fullText(['name', 'description']);
        });
    }

    public function down(): void
    {
        Schema::table('products', function (Blueprint $table) {
            $table->dropFullText(['name', 'description']);
        });
    }
};
```

```php
<?php

use App\Models\Product;

$results = Product::query()
    ->whereFullText(['name', 'description'], $request->string('q'))
    ->where('is_active', true)
    ->limit(24)
    ->get();
```

Things to know:

- Words shorter than `innodb_ft_min_token_size` (3 by default) and stopwords are ignored.
- The default parser splits on spaces and punctuation; the `ngram` parser helps for languages without spaces between words.
- Relevance ranking is basic. There are no typo tolerance, synonyms or facet counts out of the box.

## Dedicated search engines

```mermaid
flowchart LR
  U["User types a query"] --> APP["Laravel"]
  APP -->|"search request"| SE[("Search engine")]
  SE -->|"ids + highlights"| APP
  APP -->|"load models by id"| DB[("MySQL")]
  W["Queue worker"] -->|"index changes"| SE
  DB -.->|"model events"| W
```

- **Meilisearch** and **Typesense**: open source, easy to run, fast, typo tolerant out of the box, with filters, facets and sorting. A great fit for product catalogues and listings.
- **OpenSearch or Elasticsearch**: very powerful for complex queries, analytics and logs, but heavier to operate.
- **Algolia**: hosted, very fast, priced per search and record.

The database stays the **source of truth**. The search engine is a derived, rebuildable index: if it is lost, you re-index.

## Laravel Scout

Scout gives models a `Searchable` trait and drivers for Algolia, Meilisearch, Typesense and the database.

```php
<?php

namespace App\Models;

use Illuminate\Database\Eloquent\Model;
use Laravel\Scout\Searchable;

class Product extends Model
{
    use Searchable;

    /** The document sent to the search engine. Keep it small and flat. */
    public function toSearchableArray(): array
    {
        return [
            'id' => (string) $this->id,
            'name' => $this->name,
            'brand' => $this->brand?->name,
            'category' => $this->category?->name,
            'city' => $this->warehouse_city,
            'price' => (float) $this->price,
            'in_stock' => $this->stock > 0,
            'created_at' => $this->created_at->timestamp,
        ];
    }

    /** Only index products that customers can buy. */
    public function shouldBeSearchable(): bool
    {
        return $this->is_active;
    }
}
```

```php
<?php

use App\Models\Product;

$products = Product::search($request->string('q'))
    ->where('in_stock', true)
    ->query(fn ($query) => $query->with('images'))
    ->paginate(24);
```

Configure filterable and sortable attributes in the engine (for Meilisearch, `index-settings` in `config/scout.php`), then run `php artisan scout:sync-index-settings`.

## Keeping the index in sync

With Scout, saving a model updates the index. At scale, do it on a queue so a slow search engine never slows down saves.

```mermaid
sequenceDiagram
  participant Admin as Admin panel
  participant App as Laravel
  participant DB as MySQL
  participant Q as Queue
  participant SE as Search engine
  Admin->>App: update product price
  App->>DB: UPDATE products
  App->>Q: MakeSearchable job (after commit)
  App-->>Admin: saved
  Q->>SE: upsert document
  Note over DB,SE: The index is eventually consistent, usually within seconds
```

- Set `'queue' => true` in `config/scout.php` (and `after_commit` on the queue connection).
- Bulk updates through the query builder (`Product::where(...)->update(...)`) **skip model events**, so the index goes stale. Call `->searchable()` on the affected models, or re-import.
- Use `php artisan scout:import "App\Models\Product"` for a full rebuild, ideally into a new index that you swap in when done, so search keeps working during the rebuild.
- Reconcile regularly: a nightly job that compares counts or recently updated ids catches missed updates.

## Designing the search document

- **Denormalise**: include brand and category names in the document so you can filter and display results without joins.
- **Only fields you search, filter, sort or display**: large descriptions slow down indexing and cost memory.
- **Numbers as numbers, booleans as booleans**, so range filters and sorting work.
- **Ranking**: decide what "best match" means for the business (text relevance, then in stock, then popularity) and configure ranking rules accordingly.
- **Facets**: filterable attributes such as brand, size, colour and city give users filters with counts.

## Urdu and Roman Urdu search

Pakistani products often need search across English, Urdu script and Roman Urdu.

- Store and index text as UTF-8 (`utf8mb4` in MySQL). Normalise Urdu text before indexing: unify characters that have several Unicode forms (for example Arabic and Urdu forms of yeh and heh), and remove diacritics (aerab) that users rarely type.
- Roman Urdu has no standard spelling: "khana", "khaana" and "kana" can mean the same thing. Typo tolerance in search engines helps; synonyms help more ("chawal" and "rice", "joota" and "shoes").
- Index a separate `name_ur` field for Urdu script, and search both fields.
- Test with real queries from your logs. Users type the way they speak.

## Autocomplete at scale

Autocomplete sends a request on every keystroke, so it can multiply your search traffic many times over.

- **Debounce** in the browser (wait 150 to 300 ms after the last keystroke) and cancel outdated requests.
- Require at least 2 or 3 characters.
- Return a small payload: id, name, thumbnail URL.
- Cache popular prefixes for a short time.
- Search engines like Meilisearch and Typesense are built for search-as-you-type; MySQL full-text is not.
- Apply a [rate limit](07-rate-limiting.md) to the search endpoint.

## Common mistakes

- **`LIKE '%term%'` on large tables** in a hot path.
- **Treating the search engine as the source of truth**, so data lost there is lost for good.
- **Mass updates that bypass model events**, leaving the index stale.
- **Indexing everything**: full HTML descriptions, internal notes, personal data.
- **Synchronous indexing in the request**, so saving a product fails when the search engine is down.
- **Autocomplete without debounce**, multiplying search load by the number of keystrokes.

## Key takeaways

- Climb the ladder: prefix `LIKE`, MySQL full-text, then a dedicated search engine when you need typo tolerance, facets and speed.
- Keep MySQL as the source of truth; the search index is derived and rebuildable.
- Use Scout with queued indexing, after-commit dispatch, and regular reconciliation.
- Design small, denormalised documents and plan for Urdu and Roman Urdu text.

[Back to the README](../README.md) · Previous: [File Storage](08-file-storage.md) · Next: [Observability](10-observability.md)
