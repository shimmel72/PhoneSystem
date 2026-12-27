import type { ReactNode } from 'react';

/**
 * Enough Markdown to show the agreements: headings, paragraphs, bullet and
 * numbered lists, tables, block quotes, rules, and bold, italic, code and
 * links inside them. Not a general renderer: it exists so the four
 * documents in docs/legal read on screen the way they read in the repo,
 * without a dependency for it. Everything is rendered as React nodes, so
 * nothing in the text reaches the page as HTML.
 */

type Block =
  | { kind: 'h'; level: number; text: string }
  | { kind: 'p'; text: string }
  | { kind: 'ul'; items: string[] }
  | { kind: 'ol'; items: string[] }
  | { kind: 'quote'; lines: string[] }
  | { kind: 'table'; header: string[]; rows: string[][] }
  | { kind: 'hr' };

function splitRow(line: string): string[] {
  return line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
}

export function parseMarkdown(src: string): Block[] {
  const lines = src.replace(/\r\n/g, '\n').split('\n');
  const blocks: Block[] = [];
  let i = 0;
  const isTableSep = (l: string) => /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/.test(l);

  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i += 1;
      continue;
    }
    const h = line.match(/^(#{1,6})\s+(.*)$/);
    if (h) {
      blocks.push({ kind: 'h', level: h[1].length, text: h[2].trim() });
      i += 1;
      continue;
    }
    if (/^\s*(---+|\*\*\*+)\s*$/.test(line)) {
      blocks.push({ kind: 'hr' });
      i += 1;
      continue;
    }
    if (/^\s*>/.test(line)) {
      const quote: string[] = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) {
        quote.push(lines[i].replace(/^\s*>\s?/, ''));
        i += 1;
      }
      blocks.push({ kind: 'quote', lines: quote });
      continue;
    }
    if (/^\s*\|/.test(line) && i + 1 < lines.length && isTableSep(lines[i + 1])) {
      const header = splitRow(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && /^\s*\|/.test(lines[i])) {
        rows.push(splitRow(lines[i]));
        i += 1;
      }
      blocks.push({ kind: 'table', header, rows });
      continue;
    }
    if (/^\s*[-*]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && (/^\s*[-*]\s+/.test(lines[i]) || (/^\s{2,}\S/.test(lines[i]) && items.length))) {
        if (/^\s*[-*]\s+/.test(lines[i])) items.push(lines[i].replace(/^\s*[-*]\s+/, ''));
        else items[items.length - 1] += ' ' + lines[i].trim();
        i += 1;
      }
      blocks.push({ kind: 'ul', items });
      continue;
    }
    if (/^\s*\d+\.\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && (/^\s*\d+\.\s+/.test(lines[i]) || (/^\s{2,}\S/.test(lines[i]) && items.length))) {
        if (/^\s*\d+\.\s+/.test(lines[i])) items.push(lines[i].replace(/^\s*\d+\.\s+/, ''));
        else items[items.length - 1] += ' ' + lines[i].trim();
        i += 1;
      }
      blocks.push({ kind: 'ol', items });
      continue;
    }
    // A paragraph runs until a blank line or the start of another block.
    const para: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^(#{1,6})\s/.test(lines[i]) &&
      !/^\s*>/.test(lines[i]) &&
      !/^\s*[-*]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i]) &&
      !/^\s*\|/.test(lines[i]) &&
      !/^\s*(---+|\*\*\*+)\s*$/.test(lines[i])
    ) {
      para.push(lines[i].trim());
      i += 1;
    }
    if (para.length) blocks.push({ kind: 'p', text: para.join(' ') });
    else i += 1;
  }
  return blocks;
}

/**
 * A star that is a star: `\*97` is a code somebody dials, and the marks for bold
 * and italic are found by looking for stars. Set aside before that, as a
 * character no text has in it, and put back in what is shown.
 */
const STAR = '\uE000';
const starred = (text: string) => text.replaceAll(STAR, '*');

/** Bold, italic, code and links inside a line. */
export function inline(source: string): ReactNode[] {
  const text = source.replaceAll('\\*', STAR);
  const out: ReactNode[] = [];
  const re = /(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\([^)]+\)|\*[^*\s][^*]*\*)/g;
  let last = 0;
  let key = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    if (m.index > last) out.push(starred(text.slice(last, m.index)));
    const tok = m[0];
    if (tok.startsWith('**')) out.push(<strong key={key++}>{starred(tok.slice(2, -2))}</strong>);
    else if (tok.startsWith('`')) out.push(<code key={key++} className="rounded bg-slate-100 px-1 text-[0.9em] dark:bg-neutral-800">{starred(tok.slice(1, -1))}</code>);
    else if (tok.startsWith('[')) {
      const link = tok.match(/^\[([^\]]+)\]\(([^)]+)\)$/);
      if (link && /^(https?:|mailto:)/.test(link[2])) {
        out.push(<a key={key++} href={starred(link[2])} target="_blank" rel="noreferrer" className="underline">{starred(link[1])}</a>);
      } else out.push(starred(link ? link[1] : tok));
    } else out.push(<em key={key++}>{starred(tok.slice(1, -1))}</em>);
    last = m.index + tok.length;
  }
  if (last < text.length) out.push(starred(text.slice(last)));
  return out;
}

export function Markdown({ source }: { source: string }) {
  const blocks = parseMarkdown(source);
  return (
    <div className="prose-legal space-y-3 text-[15px] leading-relaxed text-slate-800 dark:text-neutral-200">
      {blocks.map((b, i) => {
        switch (b.kind) {
          case 'h': {
            const cls =
              b.level === 1
                ? 'mt-2 text-2xl font-semibold tracking-tight'
                : b.level === 2
                  ? 'mt-8 text-lg font-semibold'
                  : 'mt-5 text-base font-semibold';
            return b.level === 1 ? <h1 key={i} className={cls}>{inline(b.text)}</h1>
              : b.level === 2 ? <h2 key={i} className={cls}>{inline(b.text)}</h2>
              : <h3 key={i} className={cls}>{inline(b.text)}</h3>;
          }
          case 'p':
            return <p key={i}>{inline(b.text)}</p>;
          case 'ul':
            return (
              <ul key={i} className="list-disc space-y-1 pl-6">
                {b.items.map((it, j) => <li key={j}>{inline(it)}</li>)}
              </ul>
            );
          case 'ol':
            return (
              <ol key={i} className="list-decimal space-y-1 pl-6">
                {b.items.map((it, j) => <li key={j}>{inline(it)}</li>)}
              </ol>
            );
          case 'quote':
            return (
              <blockquote key={i} className="border-l-4 border-amber-400 bg-amber-50 px-4 py-2 text-sm text-amber-900 dark:bg-amber-950/40 dark:text-amber-200">
                {b.lines.map((l, j) => <p key={j}>{inline(l)}</p>)}
              </blockquote>
            );
          case 'table':
            return (
              <div key={i} className="overflow-x-auto">
                <table className="w-full border-collapse text-sm">
                  <thead>
                    <tr>
                      {b.header.map((h, j) => (
                        <th key={j} className="border border-slate-200 bg-slate-50 px-2 py-1.5 text-left font-medium dark:border-neutral-700 dark:bg-neutral-900">
                          {inline(h)}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {b.rows.map((r, j) => (
                      <tr key={j}>
                        {r.map((c, k) => (
                          <td key={k} className="border border-slate-200 px-2 py-1.5 align-top dark:border-neutral-700">
                            {inline(c)}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            );
          case 'hr':
            return <hr key={i} className="my-6 border-slate-200 dark:border-neutral-800" />;
          default:
            return null;
        }
      })}
    </div>
  );
}
