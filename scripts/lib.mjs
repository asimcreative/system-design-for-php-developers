// Helpers for scripts/check.mjs. Pure functions (no file system access) so
// they can be unit tested with node:test.

/** GitHub-style heading slug. */
export function slugify(text) {
  return text
    .trim()
    .toLowerCase()
    .replace(/<[^>]+>/g, '')
    .replace(/[^\p{L}\p{M}\p{N}\p{Pc}\- ]/gu, '')
    .replace(/ /g, '-');
}

/**
 * Splits Markdown into prose lines (code blanked out, so line numbers stay
 * correct) and fenced code blocks with their language and 1-based start line.
 */
export function scanMarkdown(markdown) {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const prose = [];
  const blocks = [];
  let fence = null;
  let current = null;
  lines.forEach((line, index) => {
    // The language is the first word of the info string ("```php title" is php);
    // a closing fence has no info string at all.
    const marker = line.match(/^\s*(`{3,}|~{3,})\s*([^\s`]*)(.*)$/);
    if (fence) {
      prose.push('');
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2] && !marker[3].trim()) {
        blocks.push(current);
        fence = null;
        current = null;
      } else {
        current.lines.push(line);
      }
      return;
    }
    if (marker) {
      fence = marker[1];
      current = { lang: marker[2].toLowerCase(), line: index + 1, lines: [] };
      prose.push('');
      return;
    }
    prose.push(line);
  });
  return { lines, prose, blocks: blocks.map((block) => ({ ...block, code: block.lines.join('\n') })), unclosed: fence ? current.line : null };
}

/** Headings (outside code) with level, text and unique GitHub slug. */
export function headings(markdown) {
  const result = [];
  const seen = new Map();
  scanMarkdown(markdown).prose.forEach((line, index) => {
    const match = line.match(/^(#{1,6})\s+(.+?)\s*#*\s*$/);
    if (!match) return;
    const text = match[2]
      .replace(/`([^`]*)`/g, '$1')
      .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/\*\*|__/g, '');
    const base = slugify(text);
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    result.push({ level: match[1].length, text, slug: count === 0 ? base : `${base}-${count}`, line: index + 1 });
  });
  return result;
}

/** Markdown links [text](target) in prose, ignoring inline code. */
export function links(markdown) {
  const found = [];
  scanMarkdown(markdown).prose.forEach((line, index) => {
    const clean = line.replace(/(`+)[\s\S]*?\1/g, '');
    for (const match of clean.matchAll(/!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
      found.push({ target: match[1], line: index + 1 });
    }
  });
  return found;
}

const DIAGRAM_TYPES = /^(flowchart|graph) (TB|TD|BT|RL|LR)$|^sequenceDiagram$|^erDiagram$|^stateDiagram-v2$|^classDiagram$/;
const SEQUENCE_LINE = new RegExp(
  [
    '^autonumber$',
    '^(participant|actor) \\w+( as .+)?$',
    '^\\w+\\s*(->>|-->>|->|-->|-x|--x|-\\)|--\\))\\s*[+-]?\\w+\\s*:.+$',
    '^Note (left of|right of|over) \\w+(,\\s*\\w+)?\\s*:.+$',
    '^(loop|alt|opt|par|critical|break|rect)( .+)?$',
    '^(else|and|option)( .+)?$',
    '^end$',
    '^(activate|deactivate) \\w+$',
  ].join('|'),
);

/** Counts brackets outside double-quoted strings. Returns an error message or null. */
function bracketProblem(line) {
  const pairs = { ')': '(', ']': '[', '}': '{' };
  const stack = [];
  let quoted = false;
  for (const char of line) {
    if (char === '"') quoted = !quoted;
    if (quoted) continue;
    if ('([{'.includes(char)) stack.push(char);
    if (')]}'.includes(char)) {
      if (stack.pop() !== pairs[char]) return `unbalanced "${char}"`;
    }
  }
  if (quoted) return 'unclosed double quote';
  if (stack.length) return `unclosed "${stack.at(-1)}"`;
  return null;
}

/** Light structural lint for a Mermaid diagram. Returns a list of problems. */
export function lintMermaid(code) {
  const problems = [];
  const lines = code
    .split('\n')
    .map((line, index) => ({ text: line.trim(), number: index + 1, raw: line }))
    .filter((line) => line.text && !line.text.startsWith('%%'));
  if (lines.length < 2) return ['diagram is empty'];
  const header = lines[0].text;
  if (!DIAGRAM_TYPES.test(header)) return [`unknown diagram type "${header}"`];
  const type = header.split(' ')[0];

  for (const line of lines) {
    if (/\t/.test(line.raw)) problems.push(`line ${line.number}: use spaces, not tabs`);
  }

  if (type === 'flowchart' || type === 'graph') {
    let depth = 0;
    for (const line of lines.slice(1)) {
      const problem = bracketProblem(line.text);
      if (problem) problems.push(`line ${line.number}: ${problem}`);
      if (/^subgraph\b/.test(line.text)) depth += 1;
      if (line.text === 'end') depth -= 1;
      if (depth < 0) problems.push(`line ${line.number}: "end" without "subgraph"`);
      if (/;\s*$/.test(line.text)) problems.push(`line ${line.number}: drop the trailing semicolon`);
      if (/\b(end)\b\s*\[/.test(line.text)) problems.push(`line ${line.number}: "end" cannot be a node id`);
    }
    if (depth > 0) problems.push('subgraph is never closed with "end"');
  }

  if (type === 'sequenceDiagram') {
    let depth = 0;
    for (const line of lines.slice(1)) {
      if (!SEQUENCE_LINE.test(line.text)) problems.push(`line ${line.number}: not a recognised sequence diagram statement: ${line.text}`);
      if (/^(loop|alt|opt|par|critical|break|rect)\b/.test(line.text)) depth += 1;
      if (line.text === 'end') depth -= 1;
      if (depth < 0) problems.push(`line ${line.number}: "end" without a block`);
    }
    if (depth > 0) problems.push('a loop, alt, opt or par block is never closed');
  }

  if (type === 'erDiagram') {
    let inEntity = false;
    for (const line of lines.slice(1)) {
      if (inEntity) {
        if (line.text === '}') inEntity = false;
        else if (!/^[\w()]+ \w+( (PK|FK|UK)(, ?(PK|FK|UK))*)?( "[^"]*")?$/.test(line.text)) {
          problems.push(`line ${line.number}: attribute must be "type name [PK|FK|UK]"`);
        }
        continue;
      }
      if (/^[\w-]+ \{$/.test(line.text)) inEntity = true;
      else if (!/^[\w-]+ (\|\||\|o|\}o|\}\|)(--|\.\.)(\|\||o\||o\{|\|\{) [\w-]+ : "?[^"]+"?$/.test(line.text)) {
        problems.push(`line ${line.number}: not a valid entity or relationship: ${line.text}`);
      }
    }
    if (inEntity) problems.push('an entity block is never closed');
  }

  if (type === 'stateDiagram-v2') {
    for (const line of lines.slice(1)) {
      const problem = bracketProblem(line.text);
      if (problem) problems.push(`line ${line.number}: ${problem}`);
    }
  }

  return problems;
}

/** Wraps a PHP snippet so `php -l` can lint it on its own. */
export function phpForLint(code) {
  return /^\s*<\?php/.test(code) ? code : `<?php\n${code}\n`;
}
