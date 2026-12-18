import { test } from 'node:test';
import assert from 'node:assert/strict';
import { headings, links, lintMermaid, phpForLint, scanMarkdown, slugify } from '../scripts/lib.mjs';

test('slugify follows GitHub heading rules', () => {
  assert.equal(slugify('Read replicas & lag'), 'read-replicas--lag');
  assert.equal(slugify('Cache-aside (lazy loading)'), 'cache-aside-lazy-loading');
  assert.equal(slugify('Step 3: `Cache::remember`'), 'step-3-cacheremember');
});

test('headings get unique slugs and ignore code blocks', () => {
  const markdown = '# Title\n\n## Example\n\n```php\n# not a heading\n```\n\n## Example\n';
  assert.deepEqual(
    headings(markdown).map((heading) => heading.slug),
    ['title', 'example', 'example-1'],
  );
});

test('scanMarkdown collects code blocks and reports unclosed fences', () => {
  const scanned = scanMarkdown('Text\n\n```php\necho 1;\n```\n\n```mermaid\nflowchart LR\n');
  assert.equal(scanned.blocks.length, 1);
  assert.equal(scanned.blocks[0].lang, 'php');
  assert.equal(scanned.blocks[0].code, 'echo 1;');
  assert.equal(scanned.unclosed, 7);
});

test('scanMarkdown reads the language from an info string with more words', () => {
  const scanned = scanMarkdown('```php title="app/Jobs/SendSms.php"\necho 1;\n```\n\n## After\n\n```mermaid\nflowchart LR\n```\n');
  assert.deepEqual(scanned.blocks.map((block) => [block.lang, block.line, block.code]), [
    ['php', 1, 'echo 1;'],
    ['mermaid', 7, 'flowchart LR'],
  ]);
  assert.equal(scanned.unclosed, null);
  assert.equal(scanned.prose[4], '## After');
});

test('links skips inline code and keeps line numbers', () => {
  const found = links('See [cache](02-caching.md#ttl).\n\nNot `[a](b.md)` here.\n\n![diagram](img.png)');
  assert.deepEqual(found, [
    { target: '02-caching.md#ttl', line: 1 },
    { target: 'img.png', line: 5 },
  ]);
});

test('lintMermaid accepts valid flowcharts, sequences and ER diagrams', () => {
  const flowchart = ['flowchart LR', '  U["User (browser)"] --> LB[Load balancer]', '  subgraph App', '    A1[App 1]', '  end', '  LB --> A1'].join('\n');
  assert.deepEqual(lintMermaid(flowchart), []);
  const sequence = [
    'sequenceDiagram',
    '  autonumber',
    '  participant C as Client',
    '  participant API',
    '  C->>API: POST /orders',
    '  alt stock available',
    '    API-->>C: 201 Created',
    '  else out of stock',
    '    API-->>C: 409 Conflict',
    '  end',
    '  Note over C,API: Idempotency key reused on retry',
  ].join('\n');
  assert.deepEqual(lintMermaid(sequence), []);
  const er = ['erDiagram', '  USERS ||--o{ ORDERS : places', '  ORDERS {', '    bigint id PK', '    bigint user_id FK', '    decimal total "PKR, 2 decimals"', '  }'].join('\n');
  assert.deepEqual(lintMermaid(er), []);
});

test('lintMermaid reports common mistakes', () => {
  assert.match(lintMermaid('flowchart XY\n  A --> B')[0], /unknown diagram type/);
  assert.match(lintMermaid('flowchart LR')[0], /empty/);
  assert.match(lintMermaid('flowchart LR\n  A[Open --> B')[0], /unclosed "\["/);
  assert.match(lintMermaid('flowchart LR\n  A["Quote] --> B')[0], /unclosed double quote/);
  assert.match(lintMermaid('flowchart LR\n  subgraph X\n  A --> B')[0], /never closed/);
  assert.match(lintMermaid('flowchart LR\n  A --> B;')[0], /semicolon/);
  assert.match(lintMermaid('sequenceDiagram\n  A->>B hello')[0], /not a recognised/);
  assert.match(lintMermaid('sequenceDiagram\n  loop every minute\n  A->>B: ping')[0], /never closed/);
  assert.match(lintMermaid('erDiagram\n  USERS has ORDERS')[0], /not a valid entity/);
  assert.match(lintMermaid('erDiagram\n  USERS {\n    id\n  }')[0], /attribute/);
  assert.match(lintMermaid('flowchart LR\n\tA --> B')[0], /tabs/);
});

test('brackets inside quoted labels are ignored', () => {
  assert.deepEqual(lintMermaid('flowchart LR\n  A["Cache::remember(key, ttl)"] --> B{"hit?"}'), []);
});

test('phpForLint adds an opening tag only when missing', () => {
  assert.equal(phpForLint('echo 1;'), '<?php\necho 1;\n');
  assert.equal(phpForLint('<?php\necho 1;'), '<?php\necho 1;');
});
