import React, { useEffect, useMemo, useState } from "react";
import { motion, AnimatePresence } from "motion/react";
import { Code2, X, Check, Rocket, Copy, FileCode, Loader2 } from "lucide-react";
import { cn } from "../lib/utils";
import CodeMirror from '@uiw/react-codemirror';
import { cpp } from '@codemirror/lang-cpp';
import { EditorView } from '@codemirror/view';
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { tags as t } from '@lezer/highlight';
import { SyntaxElement } from '../lib/syntax-element';
import * as codegenCs from '../lib/codegen-cs';
import * as codegenGlrCs from '../lib/codegen-glr-cs';
import * as codegenJava from '../lib/codegen-java';
import * as codegenCpp from '../lib/codegen-cpp';
import * as codegenGo from '../lib/codegen-go';
import * as codegenTs from '../lib/codegen-ts';
import * as codegenPython from '../lib/codegen-python';
import * as codegenDart from '../lib/codegen-dart';
import * as codegenRust from '../lib/codegen-rust';
import * as codegenSwift from '../lib/codegen-swift';

const csTheme = EditorView.theme({
  "&": {
    color: "#cbd5e1",
    backgroundColor: "transparent"
  },
  ".cm-content": {
    caretColor: "#6366f1",
    fontFamily: '"Fira Code", monospace',
    fontSize: "13px"
  },
  "&.cm-focused .cm-cursor": {
    borderLeftColor: "#6366f1"
  },
  "&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection": {
    backgroundColor: "rgba(99, 102, 241, 0.25)"
  },
  ".cm-gutters": {
    backgroundColor: "transparent",
    color: "#475569",
    border: "none"
  },
  ".cm-activeLine": {
    backgroundColor: "rgba(255, 255, 255, 0.04)"
  },
  ".cm-activeLineGutter": {
    backgroundColor: "rgba(255, 255, 255, 0.04)"
  }
});

const csHighlightStyle = HighlightStyle.define([
  { tag: t.comment, color: '#64748b', fontStyle: 'italic' },
  { tag: t.keyword, color: '#f472b6', fontWeight: 'bold' },
  { tag: t.string, color: '#fcd34d' },
  { tag: t.number, color: '#22d3ee' },
  { tag: t.typeName, color: '#2dd4bf' },
  { tag: t.className, color: '#38bdf8' },
  { tag: t.function(t.variableName), color: '#34d399' },
  { tag: t.operator, color: '#818cf8' },
]);

const csExtensions = [cpp(), csTheme, syntaxHighlighting(csHighlightStyle)];

interface GeneratedFile {
  name: string;
  content: string;
}

export type CodegenTargetId = 'cs' | 'java' | 'cpp' | 'go' | 'ts' | 'js' | 'python' | 'dart' | 'rust' | 'swift';
export type CodegenEngineMode = 'peg' | 'glr';

interface TargetInfo {
  id: CodegenTargetId;
  label: string;
  /** Extension of the single-file output. */
  ext: string;
  /** Whether the target has a single-file (bundle) entry point. */
  hasBundle: boolean;
  /** Whether the target has a GLR emitter. */
  hasGlr?: boolean;
}

// Java cannot hold the whole program in one file, so it is modular only.
const TARGETS: TargetInfo[] = [
  { id: 'cs', label: 'C#', ext: '.cs', hasBundle: true, hasGlr: true },
  { id: 'java', label: 'Java', ext: '.java', hasBundle: false },
  { id: 'cpp', label: 'C++', ext: '.h', hasBundle: true },
  { id: 'go', label: 'Go', ext: '.go', hasBundle: true },
  { id: 'ts', label: 'TypeScript', ext: '.ts', hasBundle: true },
  { id: 'js', label: 'JavaScript', ext: '.js', hasBundle: true },
  { id: 'python', label: 'Python', ext: '.py', hasBundle: true },
  { id: 'dart', label: 'Dart', ext: '.dart', hasBundle: true },
  { id: 'rust', label: 'Rust', ext: '.rs', hasBundle: true },
  { id: 'swift', label: 'Swift', ext: '.swift', hasBundle: true },
];

/** Default namespace/package: SyntaxEngine.<RootName>, adapted per language. */
function defaultNamespace(target: CodegenTargetId, rootName: string): string {
  const base = `SyntaxEngine.${rootName}`;
  if (target === 'cpp') return base.replace(/\./g, '::');
  if (target === 'go') return base.replace(/\./g, '_');
  return base;
}

interface GenerateOptions {
  namespace: string;
  profiler: boolean;
  bundle: boolean;
  engine: CodegenEngineMode;
  includeCore: boolean;
  includePegCore: boolean;
  includeGlrCore: boolean;
}

/** Synchronous targets. JavaScript is generated lazily (it pulls in tsc). */
function generateFiles(target: CodegenTargetId, root: SyntaxElement, o: GenerateOptions, rootName: string): GeneratedFile[] {
  switch (target) {
    case 'cs': {
      if (o.bundle) {
        return o.engine === 'glr'
          ? [{ name: `${rootName}Parser.cs`, content: codegenGlrCs.generateGlrCSharp(root, o.namespace) }]
          : [{ name: `${rootName}Parser.cs`, content: codegenCs.generateFullCSharp(root, o.namespace, o.profiler) }];
      }
      // Modular exports: shared/PEG/GLR cores are optional (users may have
      // exported them once already). The parser file is always <Root>Parser.cs.
      const files: GeneratedFile[] = [];
      if (o.includeCore) {
        files.push({ name: 'SyntaxEngine.Core.cs', content: codegenCs.generateSharedCoreCSharpCode(o.profiler) });
        if (o.includePegCore) {
          files.push({ name: 'SyntaxEngine.Core.Peg.cs', content: codegenCs.generatePegCoreCSharpCode(o.profiler) });
        }
        if (o.includeGlrCore) {
          files.push({ name: 'SyntaxEngine.Core.Glr.cs', content: codegenGlrCs.generateGlrCoreCSharpCode() });
        }
      }
      if (o.engine === 'glr') {
        files.push({
          name: `${rootName}Parser.cs`,
          content: codegenGlrCs.generateGlrCSharp(root, o.namespace, { includeCoreBridge: true, omitCoreRuntime: true }),
        });
      } else {
        files.push({
          name: `${rootName}Parser.cs`,
          content: codegenCs.generateParserAndNodeCSharpCode(root, o.namespace, o.profiler),
        });
      }
      return files;
    }
    case 'java':
      return codegenJava.generateModularJava(root, { package: o.namespace, includeProfiler: o.profiler });
    case 'cpp':
      return o.bundle
        ? [{ name: `${rootName}Parser.h`, content: codegenCpp.generateFullCpp(root, o.namespace, o.profiler) }]
        : codegenCpp.generateModularCpp(root, { namespace: o.namespace, includeProfiler: o.profiler });
    case 'go':
      return o.bundle
        ? [{ name: `${rootName}Parser.go`, content: codegenGo.generateFullGo(root, o.namespace, o.profiler) }]
        : codegenGo.generateModularGo(root, { package: o.namespace, includeProfiler: o.profiler });
    case 'ts':
      return o.bundle
        ? [{ name: `${rootName}Parser.ts`, content: codegenTs.generateFullTS(root, { namespace: o.namespace, includeProfiler: o.profiler }) }]
        : codegenTs.generateModularTS(root, { namespace: o.namespace, includeProfiler: o.profiler });
    case 'python':
      return o.bundle
        ? [{ name: `${rootName}Parser.py`, content: codegenPython.generateFullPython(root, { package: o.namespace, includeProfiler: o.profiler }) }]
        : codegenPython.generateModularPython(root, { package: o.namespace, includeProfiler: o.profiler });
    case 'dart':
      return o.bundle
        ? [{ name: `${rootName}Parser.dart`, content: codegenDart.generateFullDart(root, { package: o.namespace, includeProfiler: o.profiler }) }]
        : codegenDart.generateModularDart(root, { package: o.namespace, includeProfiler: o.profiler });
    case 'rust':
      return o.bundle
        ? [{ name: `${rootName}Parser.rs`, content: codegenRust.generateFullRust(root, { includeProfiler: o.profiler }) }]
        : codegenRust.generateModularRust(root, { includeProfiler: o.profiler });
    case 'swift':
      return o.bundle
        ? [{ name: `${rootName}Parser.swift`, content: codegenSwift.generateFullSwift(root, { module: o.namespace, includeProfiler: o.profiler }) }]
        : codegenSwift.generateModularSwift(root, { module: o.namespace, includeProfiler: o.profiler });
    default:
      return [];
  }
}

interface CodegenExportModalProps {
  open: boolean;
  onClose: () => void;
  rootElement: SyntaxElement | null;
}

export const CodegenExportModal = React.memo<CodegenExportModalProps>(({ open, onClose, rootElement }) => {
  const rootName = rootElement?.name ? String(rootElement.name).replace(/[^a-zA-Z0-9]/g, '') : 'Parser';
  const [target, setTarget] = useState<CodegenTargetId>('cs');
  const [namespace, setNamespace] = useState(() => defaultNamespace('cs', rootName));
  const [debouncedNamespace, setDebouncedNamespace] = useState(namespace);
  const [bundle, setBundle] = useState(true);
  const [engine, setEngine] = useState<CodegenEngineMode>('peg');
  const [includeCore, setIncludeCore] = useState(true);
  const [includePegCore, setIncludePegCore] = useState(true);
  const [includeGlrCore, setIncludeGlrCore] = useState(false);
  const [profiler, setProfiler] = useState(false);
  const [selectedFileIndex, setSelectedFileIndex] = useState(0);
  const [copiedFileIndex, setCopiedFileIndex] = useState<number | null>(null);
  const [jsFiles, setJsFiles] = useState<GeneratedFile[]>([]);
  const [jsBusy, setJsBusy] = useState(false);

  const targetInfo = TARGETS.find(t => t.id === target)!;

  // Every target starts from its own default namespace; `RootName` is stable
  // while the modal is open, so switching targets resets the field.
  const selectTarget = (id: CodegenTargetId) => {
    setTarget(id);
    setNamespace(defaultNamespace(id, rootName));
    setSelectedFileIndex(0);
    setCopiedFileIndex(null);
    if (id === 'java') setBundle(false);
    if (!TARGETS.find(t => t.id === id)?.hasGlr) setEngine('peg');
  };

  useEffect(() => {
    const handler = setTimeout(() => setDebouncedNamespace(namespace), 400);
    return () => clearTimeout(handler);
  }, [namespace]);

  // JavaScript is transpiled by the TypeScript compiler, which is large:
  // load that emitter only when the JS target is actually selected.
  useEffect(() => {
    if (!open || target !== 'js' || !rootElement) return;
    let cancelled = false;
    setJsBusy(true);
    import('../lib/codegen-js')
      .then(codegenJs => {
        if (cancelled) return;
        const files = bundle
          ? [{ name: `${rootName}Parser.js`, content: codegenJs.generateFullJS(rootElement, { namespace: debouncedNamespace, includeProfiler: profiler }) }]
          : codegenJs.generateModularJS(rootElement, { namespace: debouncedNamespace, includeProfiler: profiler });
        setJsFiles(files);
      })
      .catch(e => console.error('JavaScript generation failed', e))
      .finally(() => { if (!cancelled) setJsBusy(false); });
    return () => { cancelled = true; };
  }, [open, target, rootElement, debouncedNamespace, bundle, profiler]);

  const generatedFiles = useMemo<GeneratedFile[]>(() => {
    if (!open || !rootName || !rootElement || target === 'js') return [];
    try {
      return generateFiles(target, rootElement, {
        namespace: debouncedNamespace,
        profiler,
        bundle: bundle && targetInfo.hasBundle,
        engine: targetInfo.hasGlr ? engine : 'peg',
        includeCore,
        includePegCore,
        includeGlrCore,
      }, rootName);
    } catch (e) {
      console.error('Code generation failed', e);
      return [{ name: 'error.txt', content: String((e as Error)?.message ?? e) }];
    }
  }, [open, rootElement, target, debouncedNamespace, profiler, bundle, engine, includeCore, includePegCore, includeGlrCore, targetInfo.hasBundle, targetInfo.hasGlr]);

  const files = target === 'js' ? jsFiles : generatedFiles;
  const selectedFile = files[Math.min(selectedFileIndex, files.length - 1)];

  const downloadSingleFile = (name: string, content: string) => {
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    a.click();
    URL.revokeObjectURL(url);
  };

  const downloadAllFiles = () => {
    files.forEach((file, index) => {
      setTimeout(() => downloadSingleFile(file.name, file.content), index * 100);
    });
  };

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
            className="w-full max-w-6xl bg-slate-900 border border-white/10 rounded-3xl shadow-2xl overflow-hidden flex flex-col h-[85vh]"
            onClick={(e) => e.stopPropagation()}
          >
            {/* Header */}
            <div className="p-6 border-b border-white/5 flex items-center justify-between bg-white/[0.02]">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-xl bg-indigo-500/20 flex items-center justify-center border border-indigo-500/30">
                  <Code2 className="text-indigo-400 w-5 h-5" />
                </div>
                <div>
                  <h2 className="text-xl font-bold text-white tracking-tight leading-none mb-1">Engine Export</h2>
                  <p className="text-xs text-slate-500 font-medium uppercase tracking-widest font-mono">Compiler Codegen & Export Options</p>
                </div>
              </div>
              <button
                onClick={onClose}
                className="w-8 h-8 rounded-full hover:bg-white/5 flex items-center justify-center text-slate-400 hover:text-white transition-colors"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Main Split Layout */}
            <div className="flex-1 flex overflow-hidden">
              {/* Left Drawer: Configuration Panel */}
              <div className="w-80 border-r border-white/5 bg-black/10 overflow-y-auto p-6 space-y-6 shrink-0">
                <div>
                  <span className="block text-[10px] font-extrabold uppercase tracking-widest text-slate-400 mb-2 font-mono">Target Language</span>
                  <div className="grid grid-cols-2 gap-2">
                    {TARGETS.map(t => (
                      <button
                        key={t.id}
                        onClick={() => selectTarget(t.id)}
                        className={cn(
                          "px-3 py-2 rounded-lg border text-[11px] font-bold transition-all cursor-pointer text-left",
                          target === t.id
                            ? "bg-indigo-500/10 border-indigo-500 text-white ring-1 ring-indigo-500/30"
                            : "bg-slate-950 border-white/5 text-slate-400 hover:border-white/10 hover:text-slate-200"
                        )}
                      >
                        {t.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div>
                  <label className="block text-[10px] font-extrabold uppercase tracking-widest text-slate-400 mb-2 font-mono">Namespace</label>
                  <input
                    type="text"
                    value={namespace}
                    onChange={(e) => setNamespace(e.target.value.replace(/[^a-zA-Z0-9_.:]/g, ''))}
                    className="w-full bg-slate-950 border border-white/10 rounded-xl px-4 py-2 text-sm text-slate-200 focus:outline-none focus:border-indigo-500/50 focus:ring-1 focus:ring-indigo-500/50 transition-colors font-mono"
                    placeholder={defaultNamespace(target, rootName)}
                  />
                  {target === 'rust' && (
                    <p className="mt-2 text-[10px] text-slate-500 leading-relaxed">Rust output is a module tree; the namespace only labels the header comment.</p>
                  )}
                </div>

                {targetInfo.hasGlr && (
                  <div>
                    <span className="block text-[10px] font-extrabold uppercase tracking-widest text-slate-400 mb-2 font-mono">Parser Engine</span>
                    <div className="grid grid-cols-2 gap-2">
                      {(['peg', 'glr'] as CodegenEngineMode[]).map((mode) => (
                        <button
                          key={mode}
                          onClick={() => {
                            setEngine(mode);
                            if (mode === 'peg') setIncludePegCore(true);
                            else setIncludeGlrCore(true);
                            setSelectedFileIndex(0);
                            setCopiedFileIndex(null);
                          }}
                          className={cn(
                            "px-3 py-2 rounded-xl border text-xs font-bold uppercase tracking-wider transition-all cursor-pointer",
                            engine === mode
                              ? "bg-indigo-500/15 border-indigo-500 text-white ring-1 ring-indigo-500/30"
                              : "bg-slate-950 border-white/5 text-slate-400 hover:border-white/10 hover:text-slate-200"
                          )}
                        >
                          {mode}
                        </button>
                      ))}
                    </div>
                    <p className="mt-2 text-[10px] text-slate-500 leading-relaxed">
                      Exports <code className="text-slate-300">{rootName}Parser.cs</code> using the {engine.toUpperCase()} engine.
                    </p>
                  </div>
                )}

                {targetInfo.hasGlr && !bundle && (
                  <div className="pt-4 border-t border-white/5 space-y-2.5">
                    <span className="block text-[10px] font-extrabold uppercase tracking-widest text-slate-400 font-mono">Core Runtime</span>
                    <button
                      onClick={() => { setIncludeCore(v => !v); setSelectedFileIndex(0); }}
                      className={cn(
                        "w-full flex items-center gap-2.5 p-2.5 rounded-xl border text-[11px] font-sans transition-all cursor-pointer text-left",
                        includeCore
                          ? "bg-indigo-500/10 border-indigo-500/40 text-slate-200"
                          : "bg-slate-950/50 border-white/5 text-slate-400"
                      )}
                    >
                      <span className={cn("w-4 h-4 rounded border flex items-center justify-center shrink-0", includeCore ? "bg-indigo-500 border-indigo-400" : "border-white/20")}>
                        {includeCore && <Check className="w-3 h-3 text-white" />}
                      </span>
                      <span><strong>Include Core</strong> (skip if already exported)</span>
                    </button>
                    {includeCore && (
                      <div className="grid grid-cols-2 gap-2">
                        <button
                          onClick={() => { setIncludePegCore(v => !v); setSelectedFileIndex(0); }}
                          className={cn(
                            "flex items-center gap-2 px-3 py-2 rounded-xl border text-[11px] font-bold transition-all cursor-pointer",
                            includePegCore
                              ? "bg-teal-500/10 border-teal-500/40 text-teal-200"
                              : "bg-slate-950/50 border-white/5 text-slate-500"
                          )}
                        >
                          <span className={cn("w-3.5 h-3.5 rounded border flex items-center justify-center shrink-0", includePegCore ? "bg-teal-500 border-teal-400" : "border-white/20")}>
                            {includePegCore && <Check className="w-2.5 h-2.5 text-slate-950" />}
                          </span>
                          PEG Core
                        </button>
                        <button
                          onClick={() => { setIncludeGlrCore(v => !v); setSelectedFileIndex(0); }}
                          className={cn(
                            "flex items-center gap-2 px-3 py-2 rounded-xl border text-[11px] font-bold transition-all cursor-pointer",
                            includeGlrCore
                              ? "bg-purple-500/10 border-purple-500/40 text-purple-200"
                              : "bg-slate-950/50 border-white/5 text-slate-500"
                          )}
                        >
                          <span className={cn("w-3.5 h-3.5 rounded border flex items-center justify-center shrink-0", includeGlrCore ? "bg-purple-500 border-purple-400" : "border-white/20")}>
                            {includeGlrCore && <Check className="w-2.5 h-2.5 text-slate-950" />}
                          </span>
                          GLR Core
                        </button>
                      </div>
                    )}
                  </div>
                )}

                <div>
                  <span className="block text-[10px] font-extrabold uppercase tracking-widest text-slate-400 mb-2 font-mono">Export Mode</span>
                  <div className="grid grid-cols-1 gap-2">
                    <button
                      onClick={() => { setBundle(true); setSelectedFileIndex(0); }}
                      disabled={!targetInfo.hasBundle}
                      className={cn(
                        "p-3 rounded-xl border text-left transition-all",
                        !targetInfo.hasBundle
                          ? "opacity-40 cursor-not-allowed bg-slate-950 border-white/5 text-slate-500"
                          : bundle
                            ? "bg-indigo-500/10 border-indigo-500 text-white font-bold ring-1 ring-indigo-500/30 cursor-pointer"
                            : "bg-slate-950 border-white/5 text-slate-400 hover:border-white/10 hover:text-slate-200 cursor-pointer"
                      )}
                    >
                      <div className="text-xs mb-1 font-bold">Single File Bundle</div>
                      <div className="text-[10px] text-slate-400 font-normal leading-relaxed">
                        {targetInfo.hasBundle
                          ? `Everything consolidated in a single ${targetInfo.label} file. Ready for drag-and-drop.`
                          : `${targetInfo.label} cannot hold the whole program in one file.`}
                      </div>
                    </button>

                    <button
                      onClick={() => { setBundle(false); setSelectedFileIndex(0); }}
                      className={cn(
                        "p-3 rounded-xl border text-left transition-all cursor-pointer",
                        !bundle
                          ? "bg-indigo-500/10 border-indigo-500 text-white font-bold ring-1 ring-indigo-500/30"
                          : "bg-slate-950 border-white/5 text-slate-400 hover:border-white/10 hover:text-slate-200"
                      )}
                    >
                      <div className="text-xs mb-1 font-bold">Modular Core & Engine</div>
                      <div className="text-[10px] text-slate-400 font-normal leading-relaxed">Splits code into Core structures and separate Parser + Nodes files. Ideal for multi-parser projects.</div>
                    </button>
                  </div>
                </div>

                <div className="pt-4 border-t border-white/5 space-y-3">
                  <span className="block text-[10px] font-extrabold uppercase tracking-widest text-slate-400 font-mono">Export Options</span>
                  <button
                    onClick={() => setProfiler(v => !v)}
                    className={cn(
                      "w-full flex items-center gap-2.5 p-3 rounded-xl border text-[11px] leading-relaxed font-sans transition-all cursor-pointer text-left",
                      profiler
                        ? "bg-emerald-500/10 border-emerald-500/40 text-slate-200"
                        : "bg-slate-950/50 border-white/5 text-slate-400"
                    )}
                  >
                    <span className={cn("w-4 h-4 rounded border flex items-center justify-center shrink-0", profiler ? "bg-emerald-500 border-emerald-400" : "border-white/20")}>
                      {profiler && <Check className="w-3 h-3 text-slate-950" />}
                    </span>
                    <span><strong>Include Profiler</strong>: Per-element timing hooks, for debugging. Adds overhead to the parse.</span>
                  </button>
                </div>
              </div>

              {/* Right Area: Code Tabs & Content Preview */}
              <div className="flex-1 flex flex-col overflow-hidden bg-slate-950/40">
                {/* File Tabs Bar */}
                <div className="flex items-center justify-between border-b border-white/5 px-6 py-2 shrink-0 bg-black/15">
                  <div className="flex items-center gap-2 overflow-x-auto max-w-[65%] pb-1 pt-1.5 scrollbar-thin scrollbar-track-transparent scrollbar-thumb-white/10">
                    {files.map((file, idx) => (
                      <button
                        key={file.name}
                        onClick={() => setSelectedFileIndex(idx)}
                        className={cn(
                          "px-3 py-1.5 rounded-lg text-[11px] font-mono font-medium transition-all flex items-center gap-1.5 shrink-0 border cursor-pointer",
                          selectedFileIndex === idx
                            ? "bg-white/10 border-white/10 text-white shadow-md font-bold"
                            : "bg-transparent border-transparent text-slate-500 hover:text-slate-300"
                        )}
                      >
                        <FileCode className="w-3.5 h-3.5 text-slate-400" />
                        {file.name}
                      </button>
                    ))}
                    {target === 'js' && jsBusy && (
                      <span className="px-3 py-1.5 text-[11px] text-slate-500 flex items-center gap-1.5"><Loader2 className="w-3.5 h-3.5 animate-spin" /> Loading generator...</span>
                    )}
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    {files.length > 1 && (
                      <button
                        onClick={downloadAllFiles}
                        className="px-3 py-1.5 bg-indigo-600 hover:bg-indigo-500 hover:shadow-lg hover:shadow-indigo-500/20 text-white text-[10px] font-bold uppercase tracking-wider rounded-lg transition-all flex items-center gap-1.5 cursor-pointer"
                      >
                        <Rocket className="w-3.5 h-3.5" /> Download All
                      </button>
                    )}
                    <button
                      onClick={() => {
                        if (selectedFile) {
                          navigator.clipboard.writeText(selectedFile.content);
                          setCopiedFileIndex(selectedFileIndex);
                          setTimeout(() => setCopiedFileIndex(null), 1500);
                        }
                      }}
                      className="px-3 py-1.5 bg-white/5 border border-white/15 hover:bg-white/10 text-slate-200 hover:text-white text-[10px] font-bold uppercase tracking-wider rounded-lg transition-all flex items-center gap-1.5 cursor-pointer"
                    >
                      {copiedFileIndex === selectedFileIndex ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                      {copiedFileIndex === selectedFileIndex ? 'Copied' : 'Copy'}
                    </button>
                    <button
                      onClick={() => { if (selectedFile) downloadSingleFile(selectedFile.name, selectedFile.content); }}
                      className="px-3 py-1.5 bg-white/5 border border-white/15 hover:bg-white/10 text-slate-200 hover:text-white text-[10px] font-bold uppercase tracking-wider rounded-lg transition-all flex items-center gap-1.5 cursor-pointer"
                    >
                      <FileCode className="w-3.5 h-3.5 text-indigo-400" /> Download
                    </button>
                  </div>
                </div>

                {/* Code Viewer Viewport */}
                <div className="flex-1 bg-slate-950/80 relative overflow-hidden">
                  {selectedFile ? (
                    <div className="w-full h-full text-[13px] font-mono leading-relaxed overflow-hidden">
                      <CodeMirror
                        value={selectedFile.content}
                        height="100%"
                        theme="none"
                        extensions={csExtensions}
                        editable={false}
                        readOnly={true}
                        basicSetup={{
                          lineNumbers: true,
                          foldGutter: true,
                          dropCursor: false,
                          allowMultipleSelections: false,
                          indentOnInput: false,
                          syntaxHighlighting: true,
                          bracketMatching: true,
                          closeBrackets: false,
                          autocompletion: false,
                          highlightActiveLineGutter: true,
                          highlightActiveLine: true,
                        }}
                        className="h-full"
                      />
                    </div>
                  ) : (
                    <div className="flex items-center justify-center h-full text-slate-600">
                      {rootElement ? (target === 'js' && jsBusy ? 'Generating...' : 'No content available') : 'Define a valid grammar first'}
                    </div>
                  )}
                </div>
              </div>
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
});
