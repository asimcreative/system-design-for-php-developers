#!/usr/bin/env node
// Checks the guide. No dependencies: `npm test` or `npm run check`.
//
// 1. Required files exist and the README links every chapter and case study.
// 2. Every relative link points to an existing file, and every #anchor matches
//    a heading in the target file (GitHub-style slugs).
// 3. Every fenced code block is closed and has a language.
// 4. Chapters and case studies have their required sections, a link back to
//    the README, and at least one (chapters) or two (case studies) diagrams.
// 5. Every Mermaid diagram passes a structural lint (diagram type, brackets,
//    quotes, subgraph and block nesting, sequence and ER statements).
// 6. Every PHP code block passes `php -l` when PHP is installed.

import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { headings, links, lintMermaid, phpForLint, scanMarkdown } from './lib.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const IGNORED = new Set(['node_modules', '.git']);
const REQUIRED_FILES = ['README.md', 'CHANGELOG.md', 'CONTRIBUTING.md', 'LICENSE', '.gitignore', 'package.json'];

export const CHAPTER_SECTIONS = ['In this chapter', 'Common mistakes', 'Key takeaways'];
export const CASE_STUDY_SECTIONS = [
  'Requirements',
  'Capacity estimates',
  'API design',
  'Data model',
  'High-level design',
  'Deep dives',
  'Failure modes',
  'Trade-offs',
  'Key takeaways',
];
const CODE_LANGS = new Set(['php', 'mermaid', 'bash', 'sql', 'json', 'text', 'nginx', 'ini', 'yaml', 'http', 'js', 'env']);

const problems = [];
const toRel = (file) => relative(root, file).replaceAll('\\', '/');

async function findMarkdown(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!IGNORED.has(entry.name)) out.push(...(await findMarkdown(join(dir, entry.name))));
    } else if (entry.name.endsWith('.md')) {
      out.push(join(dir, entry.name));
    }
  }
  return out.sort();
}

for (const file of REQUIRED_FILES) {
  const info = await stat(join(root, file)).catch(() => null);
  if (!info?.isFile()) problems.push(`missing required file: ${file}`);
}

const files = await findMarkdown(root);
const sources = new Map();
for (const file of files) sources.set(file, (await readFile(file, 'utf8')).replace(/\r\n/g, '\n'));

const chapters = files.filter((file) => /^docs\/\d{2}-[a-z0-9-]+\.md$/.test(toRel(file)));
const caseStudies = files.filter((file) => /^case-studies\/\d{2}-[a-z0-9-]+\.md$/.test(toRel(file)));
if (chapters.length === 0) problems.push('no chapters found in docs/');

// 1. README links every chapter and case study
const readme = sources.get(join(root, 'README.md')) ?? '';
for (const file of [...chapters, ...caseStudies]) {
  if (!readme.includes(`](${toRel(file)})`)) problems.push(`README.md does not link to ${toRel(file)}`);
}

// 2 and 3. Links, anchors and code fences
let linkCount = 0;
for (const file of files) {
  const rel = toRel(file);
  const source = sources.get(file);
  const { blocks, unclosed } = scanMarkdown(source);
  if (unclosed) problems.push(`${rel}:${unclosed}: code block is never closed`);
  for (const block of blocks) {
    if (!block.lang) problems.push(`${rel}:${block.line}: code block needs a language (use "text" for plain output)`);
    else if (!CODE_LANGS.has(block.lang)) problems.push(`${rel}:${block.line}: unexpected code block language "${block.lang}"`);
  }
  for (const { target, line } of links(source)) {
    if (/^(https?:|mailto:)/.test(target)) continue;
    linkCount += 1;
    const [pathPart, anchor] = target.split('#');
    const targetFile = pathPart ? resolve(dirname(file), decodeURIComponent(pathPart)) : file;
    const info = await stat(targetFile).catch(() => null);
    if (!info) {
      problems.push(`${rel}:${line}: broken link to ${target}`);
      continue;
    }
    if (anchor !== undefined) {
      if (!info.isFile() || !targetFile.endsWith('.md')) {
        problems.push(`${rel}:${line}: anchor on a non-Markdown target ${target}`);
        continue;
      }
      const targetSource = sources.get(targetFile) ?? (await readFile(targetFile, 'utf8'));
      if (!headings(targetSource).some((heading) => heading.slug === anchor)) {
        problems.push(`${rel}:${line}: no heading for #${anchor} in ${toRel(targetFile)}`);
      }
    }
  }
}

// 4. Structure of chapters and case studies
function checkStructure(file, required, minDiagrams) {
  const rel = toRel(file);
  const source = sources.get(file);
  const list = headings(source);
  const h1 = list.filter((heading) => heading.level === 1);
  if (h1.length !== 1 || list[0]?.level !== 1) problems.push(`${rel}: must start with exactly one "# Title"`);
  const h2 = list.filter((heading) => heading.level === 2).map((heading) => heading.text);
  let last = -1;
  for (const section of required) {
    const index = h2.indexOf(section);
    if (index === -1) problems.push(`${rel}: missing "## ${section}" section`);
    else if (index < last) problems.push(`${rel}: "## ${section}" is out of order`);
    else last = index;
  }
  if (!/\]\((\.\.\/)?README\.md\)/.test(source)) problems.push(`${rel}: needs a link back to the README`);
  const diagrams = scanMarkdown(source).blocks.filter((block) => block.lang === 'mermaid').length;
  if (diagrams < minDiagrams) problems.push(`${rel}: needs at least ${minDiagrams} Mermaid diagram(s), found ${diagrams}`);
}
for (const file of chapters) checkStructure(file, CHAPTER_SECTIONS, 1);
for (const file of caseStudies) checkStructure(file, CASE_STUDY_SECTIONS, 2);

// 5. Mermaid lint
let diagramCount = 0;
const phpBlocks = [];
for (const file of files) {
  for (const block of scanMarkdown(sources.get(file)).blocks) {
    if (block.lang === 'mermaid') {
      diagramCount += 1;
      for (const problem of lintMermaid(block.code)) problems.push(`${toRel(file)}:${block.line}: mermaid: ${problem}`);
    }
    if (block.lang === 'php') phpBlocks.push({ file, block });
  }
}

// 6. PHP syntax
let phpChecked = 0;
let phpNote = '';
let phpAvailable = true;
try {
  execFileSync('php', ['-v'], { stdio: 'ignore' });
} catch {
  phpAvailable = false;
  phpNote = ' (PHP not found, skipped php -l)';
}
if (phpAvailable && phpBlocks.length) {
  const dir = mkdtempSync(join(tmpdir(), 'sd-php-lint-'));
  try {
    phpBlocks.forEach(({ file, block }, index) => {
      const path = join(dir, `snippet-${index}.php`);
      writeFileSync(path, phpForLint(block.code));
      try {
        execFileSync('php', ['-l', path], { stdio: 'pipe' });
        phpChecked += 1;
      } catch (error) {
        const output = `${error.stdout ?? ''}${error.stderr ?? ''}`.replaceAll(path, 'snippet').trim().split('\n')[0];
        problems.push(`${toRel(file)}:${block.line}: php -l failed: ${output}`);
      }
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (problems.length) {
  console.error(`Found ${problems.length} problem(s):`);
  for (const problem of problems) console.error(`  - ${problem}`);
  process.exit(1);
}
console.log(
  `Guide OK: ${chapters.length} chapters, ${caseStudies.length} case studies, ${linkCount} relative links, ` +
    `${diagramCount} Mermaid diagrams, ${phpChecked} PHP snippets linted${phpNote}.`,
);
