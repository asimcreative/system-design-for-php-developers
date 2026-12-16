# Contributing

Thanks for helping improve this guide. Corrections, clearer explanations, better diagrams and new case studies are all welcome.

## Ground rules

- **Be accurate.** If you state how Laravel, MySQL or Redis behaves, it should match the current documentation or source. Link to it in your pull request.
- **Stay practical.** Every idea should connect to something a PHP or Laravel developer can actually do: a config option, a package, a query, a pattern.
- **Keep numbers rough.** Latency and throughput figures are orders of magnitude for reasoning, not benchmarks. Say so when you add one.
- **No vendor lock-in advice.** Mention managed services as options, not requirements.

## Structure

Chapters live in `docs/NN-name.md` and must contain, in this order:

- `## In this chapter` (a list of links to the sections),
- the content sections,
- `## Common mistakes`,
- `## Key takeaways`,
- at least one Mermaid diagram and a link back to the README.

Case studies live in `case-studies/NN-name.md` and must contain, in this order: `## Requirements`, `## Capacity estimates`, `## API design`, `## Data model`, `## High-level design`, `## Deep dives`, `## Failure modes`, `## Trade-offs` and `## Key takeaways`, with at least two Mermaid diagrams.

New chapters and case studies must be added to the tables in the README.

## Code and diagrams

- PHP snippets must be valid PHP on their own (the checker runs `php -l` on each one). Wrap methods in a class rather than showing a bare method.
- Every code block needs a language: `php`, `mermaid`, `bash`, `sql`, `json`, `text`, `nginx`, `ini`, `yaml`, `http`, `js` or `env`.
- Mermaid: use `flowchart`, `sequenceDiagram`, `erDiagram` or `stateDiagram-v2`. Quote labels that contain brackets or punctuation, for example `A["Cache::remember()"]`. Use spaces, not tabs.

## Before opening a pull request

```bash
npm test
```

This runs the unit tests and the guide checker: links and anchors, required sections, Mermaid lint and PHP syntax. Please also preview your diagrams on GitHub or in the Mermaid live editor.
