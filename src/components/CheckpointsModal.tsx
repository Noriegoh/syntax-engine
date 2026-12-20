import React, { useMemo, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import { History, X, GitCompare, RotateCcw, Plus, ChevronDown, ChevronRight } from "lucide-react";
import { Checkpoint, lineDiff } from "../lib/checkpoints";
import { cn } from "../lib/utils";

interface CheckpointsModalProps {
  open: boolean;
  onClose: () => void;
  checkpoints: Checkpoint[];
  /** Grammar and input currently in the editors. */
  currentGrammar: string;
  currentInput: string;
  onCreate: () => void;
  onRestore: (checkpoint: Checkpoint) => void;
  onDelete: (id: string) => void;
}

const MAX_DIFF_LINES = 500;

/** Unified diff against the current grammar, with a context window. */
const DiffView: React.FC<{ before: string; after: string }> = ({ before, after }) => {
  const lines = useMemo(() => lineDiff(before, after), [before, after]);
  const changed = lines.map((l, i) => l.kind !== 'same' ? i : -1).filter(i => i !== -1);
  const shown = useMemo(() => {
    if (changed.length === 0) return [];
    // Keep changed lines plus 2 lines of context around each group.
    const keep = new Set<number>();
    for (const index of changed) {
      for (let k = Math.max(0, index - 2); k <= Math.min(lines.length - 1, index + 2); k++) keep.add(k);
    }
    return [...keep].sort((a, b) => a - b).slice(0, MAX_DIFF_LINES);
  }, [lines, changed]);

  if (changed.length === 0) {
    return <div className="px-4 py-3 text-[11px] text-slate-500 font-mono">No differences with the current grammar.</div>;
  }
  let lastShown = -1;
  return (
    <div className="max-h-72 overflow-auto custom-scrollbar font-mono text-[10.5px] leading-relaxed bg-slate-950/60">
      {shown.map(index => {
        const line = lines[index];
        const gap = lastShown !== -1 && index > lastShown + 1;
        lastShown = index;
        return (
          <React.Fragment key={index}>
            {gap && <div className="px-2 py-0.5 text-slate-600 select-none">...</div>}
            <div className={cn(
              "flex gap-3 px-2 whitespace-pre",
              line.kind === 'add' && "bg-emerald-500/10 text-emerald-300",
              line.kind === 'remove' && "bg-rose-500/10 text-rose-300",
              line.kind === 'same' && "text-slate-500"
            )}>
              <span className="w-8 text-right shrink-0 opacity-60 select-none">{line.oldLine ?? ''}</span>
              <span className="w-8 text-right shrink-0 opacity-60 select-none">{line.newLine ?? ''}</span>
              <span className="shrink-0 select-none">{line.kind === 'add' ? '+' : line.kind === 'remove' ? '-' : ' '}</span>
              <span>{line.text || ' '}</span>
            </div>
          </React.Fragment>
        );
      })}
      {changed.length > MAX_DIFF_LINES && (
        <div className="px-2 py-1 text-slate-500">... diff truncated</div>
      )}
    </div>
  );
};

export const CheckpointsModal: React.FC<CheckpointsModalProps> = ({
  open,
  onClose,
  checkpoints,
  currentGrammar,
  currentInput,
  onCreate,
  onRestore,
  onDelete,
}) => {
  const [expandedId, setExpandedId] = useState<string | null>(null);

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          className="fixed inset-0 z-[100] bg-slate-950/85 backdrop-blur-lg flex items-center justify-center p-6"
          onClick={onClose}
        >
          <motion.div
            initial={{ scale: 0.95, y: 15 }}
            animate={{ scale: 1, y: 0 }}
            exit={{ scale: 0.95, y: 15 }}
            className="w-full max-w-4xl bg-slate-900 border border-white/10 rounded-3xl shadow-2xl overflow-hidden flex flex-col max-h-[85vh]"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="p-6 border-b border-white/5 flex items-center justify-between bg-white/[0.02]">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-xl bg-indigo-500/20 flex items-center justify-center border border-indigo-500/30">
                  <History className="text-indigo-400 w-5 h-5" />
                </div>
                <div>
                  <h2 className="text-xl font-bold text-white tracking-tight leading-none mb-1">Checkpoints</h2>
                  <p className="text-xs text-slate-500 font-medium uppercase tracking-widest font-mono">Grammar history - diff and restore</p>
                </div>
              </div>
              <button onClick={onClose} className="w-8 h-8 rounded-full hover:bg-white/5 flex items-center justify-center text-slate-400 hover:text-white transition-colors">
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto custom-scrollbar p-6 space-y-3">
              {checkpoints.length === 0 && (
                <div className="flex flex-col items-center justify-center py-16 text-slate-600 gap-3 opacity-60">
                  <History className="w-10 h-10" />
                  <p className="text-sm font-medium">No checkpoints yet - save one, or let the assistant edit your grammar.</p>
                </div>
              )}
              {checkpoints.map(checkpoint => {
                const expanded = expandedId === checkpoint.id;
                const grammarChanged = checkpoint.grammar !== currentGrammar;
                return (
                  <div key={checkpoint.id} className="rounded-2xl border border-white/10 bg-white/[0.03] overflow-hidden">
                    <div className="flex items-center gap-3 px-4 py-3">
                      <button onClick={() => setExpandedId(expanded ? null : checkpoint.id)} className="flex items-center gap-2 flex-1 min-w-0 text-left">
                        {expanded ? <ChevronDown className="w-3.5 h-3.5 text-slate-500 shrink-0" /> : <ChevronRight className="w-3.5 h-3.5 text-slate-500 shrink-0" />}
                        <span className="text-sm font-bold text-slate-200 truncate">{checkpoint.label}</span>
                        <span className="text-[10px] text-slate-500 font-mono shrink-0">
                          {new Date(checkpoint.createdAt).toLocaleString()} · {checkpoint.grammar.split('\n').length} lines
                          {grammarChanged ? ' · differs' : ' · same as now'}
                        </span>
                      </button>
                      <button
                        onClick={() => onRestore(checkpoint)}
                        title="Restore this checkpoint"
                        className="px-3 py-1.5 rounded-lg bg-indigo-500/15 border border-indigo-500/30 text-indigo-300 hover:bg-indigo-500/25 text-[10px] font-bold uppercase tracking-wider transition-colors flex items-center gap-1.5 shrink-0"
                      >
                        <RotateCcw className="w-3 h-3" /> Restore
                      </button>
                      <button onClick={() => onDelete(checkpoint.id)} className="p-1.5 rounded-lg text-slate-600 hover:text-rose-400 hover:bg-rose-500/10 transition-colors shrink-0">
                        <X className="w-3.5 h-3.5" />
                      </button>
                    </div>
                    {expanded && (
                      <div className="border-t border-white/5">
                        <div className="flex items-center gap-2 px-4 py-1.5 text-[9px] uppercase tracking-widest text-slate-500 font-mono bg-black/10">
                          <GitCompare className="w-3 h-3" /> checkpoint vs current grammar (old / new)
                        </div>
                        <DiffView before={checkpoint.grammar} after={currentGrammar} />
                        {checkpoint.input !== currentInput && (
                          <div className="px-4 py-1.5 text-[10px] text-amber-300/80 font-mono border-t border-white/5">The test input also differs and is restored with this checkpoint.</div>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>

            <div className="p-4 border-t border-white/5 bg-white/[0.01] flex items-center justify-center gap-3">
              <button
                onClick={onCreate}
                className="px-6 py-2 bg-white/5 hover:bg-white/10 text-white rounded-xl text-xs font-bold uppercase tracking-widest border border-white/10 transition-all flex items-center gap-2"
              >
                <Plus className="w-4 h-4" /> Save Checkpoint Now
              </button>
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
};
