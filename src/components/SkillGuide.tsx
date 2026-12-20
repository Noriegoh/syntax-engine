import React, { useState } from "react";
import { BookOpen, Code2, Copy, Check } from "lucide-react";
import { MarkdownText } from "./MarkdownText";
import skillDoc from "../../docs/SKILL.md?raw";

/**
 * Reads the grammar-authoring guide (docs/SKILL.md) inside the workbench,
 * as rendered markdown or as the raw source.
 */
export const SkillGuide: React.FC = () => {
  const [raw, setRaw] = useState(false);
  const [copied, setCopied] = useState(false);

  return (
    <div className="h-full w-full flex flex-col bg-[#1e1e24] text-slate-200 overflow-hidden">
      <div className="flex items-center justify-between px-4 py-2 border-b border-white/5 shrink-0">
        <div className="flex items-center gap-2">
          <BookOpen className="w-4 h-4 text-indigo-400" />
          <span className="text-xs font-bold tracking-wider uppercase font-sans">Grammar Authoring Guide</span>
          <span className="text-[9px] font-mono uppercase tracking-widest text-slate-500">docs/SKILL.md</span>
        </div>
        <div className="flex items-center gap-1.5">
          <button
            onClick={() => setRaw(false)}
            className={`px-2.5 py-1 rounded-lg text-[9px] font-extrabold uppercase tracking-wider border transition-colors ${!raw ? 'bg-indigo-600/15 border-indigo-500/30 text-indigo-300' : 'border-transparent text-slate-500 hover:text-slate-300'}`}
          >
            Rendered
          </button>
          <button
            onClick={() => setRaw(true)}
            className={`px-2.5 py-1 rounded-lg text-[9px] font-extrabold uppercase tracking-wider border transition-colors flex items-center gap-1 ${raw ? 'bg-indigo-600/15 border-indigo-500/30 text-indigo-300' : 'border-transparent text-slate-500 hover:text-slate-300'}`}
          >
            <Code2 className="w-3 h-3" /> Markdown
          </button>
          <button
            onClick={() => {
              navigator.clipboard.writeText(skillDoc);
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            }}
            title="Copy the guide"
            className="p-1.5 rounded-lg text-slate-500 hover:text-slate-200 hover:bg-white/5 transition-colors"
          >
            {copied ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
          </button>
        </div>
      </div>
      <div className="flex-1 overflow-auto custom-scrollbar px-6 py-5">
        <div className="max-w-4xl mx-auto text-xs leading-relaxed">
          {raw
            ? <pre className="whitespace-pre-wrap font-mono text-[11px] text-slate-300">{skillDoc}</pre>
            : <MarkdownText text={skillDoc} />}
        </div>
      </div>
    </div>
  );
};
