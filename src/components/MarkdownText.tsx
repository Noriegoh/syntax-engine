import React, { useState } from "react";
import { Check, Copy } from "lucide-react";

/**
 * Minimal markdown renderer for assistant replies: fenced code blocks
 * (```lang ... ```), headings, unordered/ordered lists, paragraphs, bold and
 * inline code. It deliberately covers the subset an LLM reply uses instead of
 * pulling a full markdown parser into the workbench.
 */

type Block =
  | { type: 'code'; lang: string; code: string }
  | { type: 'heading'; level: number; text: string }
  | { type: 'list'; ordered: boolean; items: string[] }
  | { type: 'table'; header: string[]; rows: string[][] }
  | { type: 'paragraph'; text: string };

function parseBlocks(markdown: string): Block[] {
  const blocks: Block[] = [];
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  let paragraph: string[] = [];
  let list: { ordered: boolean; items: string[] } | null = null;
  let table: { header: string[]; rows: string[][] } | null = null;
  let fence: { lang: string; lines: string[] } | null = null;

  const cells = (line: string) => line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim());
  const isTableRow = (line: string) => /^\s*\|.*\|\s*$/.test(line);
  const isTableSeparator = (line: string) => /^\s*\|[\s:|-]+\|\s*$/.test(line) && line.includes('-');

  const flushParagraph = () => {
    if (paragraph.length > 0) {
      blocks.push({ type: 'paragraph', text: paragraph.join('\n') });
      paragraph = [];
    }
  };
  const flushList = () => {
    if (list) {
      blocks.push({ type: 'list', ordered: list.ordered, items: list.items });
      list = null;
    }
  };
  const flushTable = () => {
    if (table) {
      blocks.push({ type: 'table', header: table.header, rows: table.rows });
      table = null;
    }
  };

  for (const line of lines) {
    if (fence) {
      if (/^\s*```/.test(line)) {
        blocks.push({ type: 'code', lang: fence.lang, code: fence.lines.join('\n') });
        fence = null;
      } else {
        fence.lines.push(line);
      }
      continue;
    }
    const fenceStart = /^\s*```(\S*)\s*$/.exec(line);
    if (fenceStart) {
      flushParagraph();
      flushList();
      flushTable();
      fence = { lang: fenceStart[1] ?? '', lines: [] };
      continue;
    }
    if (isTableRow(line)) {
      if (table && isTableSeparator(line)) continue;
      flushParagraph();
      flushList();
      if (table) {
        table.rows.push(cells(line));
      } else {
        table = { header: cells(line), rows: [] };
      }
      continue;
    }
    flushTable();
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      flushParagraph();
      flushList();
      blocks.push({ type: 'heading', level: heading[1].length, text: heading[2] });
      continue;
    }
    const unordered = /^\s*[-*]\s+(.*)$/.exec(line);
    const ordered = /^\s*\d+[.)]\s+(.*)$/.exec(line);
    if (unordered || ordered) {
      flushParagraph();
      const isOrdered = !!ordered;
      if (!list || list.ordered !== isOrdered) {
        flushList();
        list = { ordered: isOrdered, items: [] };
      }
      list.items.push((unordered ?? ordered)![1]);
      continue;
    }
    if (line.trim() === '') {
      flushParagraph();
      flushList();
      continue;
    }
    flushList();
    paragraph.push(line);
  }
  // Unclosed fence: render what was collected as code.
  if (fence) blocks.push({ type: 'code', lang: fence.lang, code: fence.lines.join('\n') });
  flushTable();
  flushParagraph();
  flushList();
  return blocks;
}

/** Inline `code` and **bold** spans. */
function renderInline(text: string): React.ReactNode[] {
  const parts = text.split(/(`[^`]+`|\*\*[^*]+\*\*)/g).filter(p => p !== '');
  return parts.map((part, i) => {
    if (part.startsWith('`') && part.endsWith('`') && part.length > 2) {
      return <code key={i} className="font-mono text-[0.92em] text-indigo-300 bg-indigo-500/10 px-1 py-0.5 rounded">{part.slice(1, -1)}</code>;
    }
    if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
      return <b key={i} className="font-semibold text-white">{part.slice(2, -2)}</b>;
    }
    return <React.Fragment key={i}>{part}</React.Fragment>;
  });
}

const CodeBlock: React.FC<{ lang: string; code: string }> = ({ lang, code }) => {
  const [copied, setCopied] = useState(false);
  return (
    <div className="my-2 rounded-xl border border-white/10 bg-slate-950/80 overflow-hidden">
      <div className="flex items-center justify-between px-3 py-1.5 border-b border-white/5 bg-white/[0.02]">
        <span className="text-[9px] font-mono uppercase tracking-widest text-slate-500">{lang || 'code'}</span>
        <button
          onClick={() => {
            navigator.clipboard.writeText(code);
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          }}
          className="flex items-center gap-1 text-[9px] font-mono uppercase tracking-widest text-slate-500 hover:text-slate-200 transition-colors"
        >
          {copied ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
          {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
      <pre className="px-3 py-2 text-[11px] leading-relaxed font-mono text-slate-300 overflow-x-auto">{code}</pre>
    </div>
  );
};

export const MarkdownText: React.FC<{ text: string }> = ({ text }) => {
  const blocks = parseBlocks(text);
  return (
    <div className="flex flex-col gap-1.5">
      {blocks.map((block, i) => {
        if (block.type === 'code') return <CodeBlock key={i} lang={block.lang} code={block.code} />;
        if (block.type === 'heading') {
          return <div key={i} className="font-bold text-white mt-1" style={{ fontSize: `${Math.max(11, 15 - block.level)}px` }}>{renderInline(block.text)}</div>;
        }
        if (block.type === 'list') {
          const Tag = block.ordered ? 'ol' : 'ul';
          return (
            <Tag key={i} className={cnList(block.ordered)}>
              {block.items.map((item, k) => <li key={k} className="ml-4 list-item">{renderInline(item)}</li>)}
            </Tag>
          );
        }
        if (block.type === 'table') {
          return (
            <div key={i} className="my-2 overflow-x-auto rounded-xl border border-white/10">
              <table className="w-full border-collapse text-[11px]">
                <thead>
                  <tr className="bg-white/[0.04]">
                    {block.header.map((cell, k) => (
                      <th key={k} className="text-left font-bold text-slate-200 px-3 py-1.5 border-b border-white/10 whitespace-nowrap">{renderInline(cell)}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {block.rows.map((row, r) => (
                    <tr key={r} className="odd:bg-white/[0.01]">
                      {row.map((cell, k) => (
                        <td key={k} className="align-top text-slate-300 px-3 py-1.5 border-b border-white/5">{renderInline(cell)}</td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          );
        }
        return <p key={i} className="whitespace-pre-wrap">{renderInline(block.text)}</p>;
      })}
    </div>
  );
};

function cnList(ordered: boolean): string {
  return ordered ? 'list-decimal' : 'list-disc';
}
