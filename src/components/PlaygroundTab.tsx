import React, { useState, useRef, useMemo } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import { 
  PanelLeftOpen, PanelLeftClose, Zap, CheckCircle2, AlertCircle, 
  ChevronDown, ChevronUp, PanelRightOpen, PanelRightClose, 
  FileCode, Copy, ZoomIn, ZoomOut, Maximize, X, Terminal 
} from 'lucide-react';
import { TransformWrapper, TransformComponent } from 'react-zoom-pan-pinch';
import ReactJson from 'react-json-view';

import { cn } from '../lib/utils';
import { IncrementalMode } from '../lib/engine';
import { TestCodeMirror } from './TestCodeMirror';
import { CstVisualizer, collectVisiblePaths } from './CstVisualizer';
import { CstQueryTab } from './CstQueryTab';
import { CstInvestigatorTab } from './CstInvestigatorTab';
import { ParserProfiler } from './ParserProfiler';

interface PlaygroundTabProps {
  // Input section
  testInput: string;
  setTestInput: (val: string) => void;
  debouncedTestInput: string;
  lastConverged: boolean;
  incrementalMode: IncrementalMode;
  setIncrementalMode: (mode: IncrementalMode) => void;
  parserEngine: 'peg' | 'glr';
  setParserEngine: (engine: 'peg' | 'glr') => void;
  errorRecoveryEnabled: boolean;
  setErrorRecoveryEnabled: (enabled: boolean) => void;
  parseDuration: number;
  cacheStats: any;
  parseError: any;
  recoveredErrors: any[];
  
  // Editor references and syncs
  testEditorRef: React.RefObject<any>;
  editorScrollContainerRef: React.RefObject<HTMLDivElement>;
  pendingEditsRef: React.MutableRefObject<any[]>;
  shiftAstAndStateOffsets: (editOffset: number, removedLength: number, delta: number) => void;
  setCursorPosition: (pos: { line: number; col: number; offset: number }) => void;
  cursorPosition: { line: number; col: number; offset: number };
  getLineAndCol: (text: string, offset: number) => { line: number; col: number };

  expectedRules?: any[];
  expectedRulesByOffset?: Record<number, any[]>;
  terminalLiterals?: string[];
  onInspectExpectedRule?: (elementName: string) => void;

  // CST View Settings & Tab State
  cstViewMode: 'json' | 'visual' | 'query' | 'performance' | 'investigate';
  setCstViewMode: (mode: 'json' | 'visual' | 'query' | 'performance' | 'investigate') => void;
  parseResult: any;
  
  // Navigation & selection states
  selectedCstNode: any;
  setSelectedCstNode: (node: any) => void;
  hoveredCstNode: any;
  setHoveredCstNode: (node: any) => void;
  scrollToNode: (node: any) => void;

  // S-expression queries
  queryText: string;
  setQueryText: (val: string) => void;
  copiedMap: Record<string, boolean>;
  doCopy: (key: string, val: string) => void;
  
  // Performance spec
  profileRoot: any;
}

export const PlaygroundTab: React.FC<PlaygroundTabProps> = ({
  testInput,
  setTestInput,
  debouncedTestInput,
  lastConverged,
  incrementalMode,
  setIncrementalMode,
  parserEngine,
  setParserEngine,
  errorRecoveryEnabled,
  setErrorRecoveryEnabled,
  parseDuration,
  cacheStats,
  parseError,
  recoveredErrors,
  
  testEditorRef,
  editorScrollContainerRef,
  pendingEditsRef,
  shiftAstAndStateOffsets,
  setCursorPosition,
  cursorPosition,
  getLineAndCol,
  
  expectedRules = [],
  expectedRulesByOffset = {},
  terminalLiterals = [],
  onInspectExpectedRule,
  
  cstViewMode,
  setCstViewMode,
  parseResult,
  
  selectedCstNode,
  setSelectedCstNode,
  hoveredCstNode,
  setHoveredCstNode,
  scrollToNode,
  
  queryText,
  setQueryText,
  copiedMap,
  doCopy,
  
  profileRoot,
}) => {
  // Playground Local Layout State
  const [playgroundCstWidth, setPlaygroundCstWidth] = useState(500);
  const [playgroundCstCollapsed, setPlaygroundCstCollapsed] = useState(false);
  const [playgroundInputCollapsed, setPlaygroundInputCollapsed] = useState(false);
  const [isFatalErrorExpanded, setIsFatalErrorExpanded] = useState(false);
  const [isRecoveredErrorsExpanded, setIsRecoveredErrorsExpanded] = useState(false);
  const transformComponentRef = useRef<any>(null);

  // Cap the visual tree: rendering an unbounded CST freezes the panel.
  const [cstNodeLimit, setCstNodeLimit] = useState(1200);
  const { paths: visibleCstPaths, truncated: cstTruncated } = useMemo(
    () => collectVisiblePaths(parseResult, cstNodeLimit),
    [parseResult, cstNodeLimit]
  );

  // react-json-view walks the whole CST on every render; hover/selection state
  // changes must not rebuild it.
  const cstJsonView = useMemo(() => (
    <ReactJson
      src={parseResult}
      theme="ocean"
      style={{ background: 'transparent', fontSize: '11px' }}
      displayDataTypes={false}
      displayObjectSize={true}
      enableClipboard={false}
      name={false}
      collapsed={2}
      iconStyle="square"
      indentWidth={4}
    />
  ), [parseResult]);

  const startPlaygroundResize = (e: React.MouseEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const startWidth = playgroundCstWidth;
    
    const onMouseMove = (moveEvent: MouseEvent) => {
      const deltaX = moveEvent.clientX - startX;
      setPlaygroundCstWidth(Math.max(250, Math.min(1000, startWidth - deltaX)));
    };
    
    const onMouseUp = () => {
      document.removeEventListener('mousemove', onMouseMove);
      document.removeEventListener('mouseup', onMouseUp);
    };
    
    document.addEventListener('mousemove', onMouseMove);
    document.addEventListener('mouseup', onMouseUp);
  };

  return (
    <motion.div 
      key="playground"
      initial={{ opacity: 0, x: 20 }}
      animate={{ opacity: 1, x: 0 }}
      exit={{ opacity: 0, x: 20 }}
      className="flex-1 flex overflow-hidden"
    >
      {/* Optional Collapsed Test Input Selector Bar */}
      {playgroundInputCollapsed ? (
        <div className="w-[42px] border-r border-white/10 bg-[#121214]/60 backdrop-blur-lg flex flex-col items-center py-4 gap-6 shrink-0 relative z-30 select-none">
          <button
            onClick={() => setPlaygroundInputCollapsed(false)}
            className="w-8 h-8 rounded-lg hover:bg-white/10 flex items-center justify-center text-slate-400 hover:text-white transition-colors cursor-pointer shadow-lg"
            title="Expand Test Input"
          >
            <PanelLeftOpen className="w-4 h-4 text-indigo-400" />
          </button>
          <div className="flex-1 flex items-center justify-center flex-col gap-1">
            <span className="rotate-90 text-[8.5px] font-black tracking-[0.25em] text-slate-500 uppercase whitespace-nowrap">
              TEST INPUT
            </span>
          </div>
        </div>
      ) : (
        /* Playground Left: Large Input */
        <section className="flex-1 border-r border-white/10 bg-black/20 flex flex-col overflow-hidden">
          <div className="p-4 border-b border-white/5 bg-white/[0.02] flex items-center justify-between shrink-0">
            <div className="flex items-center gap-4">
              <button
                onClick={() => setPlaygroundInputCollapsed(true)}
                className="p-1 hover:bg-white/10 rounded-md text-slate-400 hover:text-white transition-colors cursor-pointer mr-1"
                title="Collapse Test Input"
              >
                <PanelLeftClose className="w-4 h-4 text-indigo-400" />
              </button>
              <h3 className="text-[10px] font-bold text-slate-500 uppercase tracking-widest">Test Input</h3>
              
              {/* Parser engine: PEG (default) or the GLR experiment */}
              <div className="flex items-center gap-1 bg-white/5 border border-white/10 p-0.5 rounded-md">
                  <span className="px-1.5 text-[7px] font-bold text-slate-500 uppercase tracking-wider select-none">Parser:</span>
                  <button
                    onClick={() => setParserEngine('peg')}
                    className={cn(
                      "px-2 py-0.5 text-[8px] font-bold uppercase tracking-tight rounded transition-all duration-150 border",
                      parserEngine === 'peg'
                        ? "bg-emerald-500/10 border-emerald-500/20 text-emerald-400"
                        : "border-transparent text-slate-500 hover:text-slate-300"
                    )}
                    title="PEG: the shipped engine (recursive descent, packrat, convergence)"
                  >
                    PEG
                  </button>
                  <button
                    onClick={() => { setParserEngine('glr'); setCstViewMode('json'); }}
                    className={cn(
                      "px-2 py-0.5 text-[8px] font-bold uppercase tracking-tight rounded transition-all duration-150 border",
                      parserEngine === 'glr'
                        ? "bg-violet-500/10 border-violet-500/20 text-violet-400"
                        : "border-transparent text-slate-500 hover:text-slate-300"
                    )}
                    title="GLR: LALR(1) tables with generalized parsing and error recovery (experiment)"
                  >
                    GLR
                  </button>
                </div>

              {/* Incremental Parser Options Mode Selector (None = full parse) */}
              <div className="flex items-center gap-1 bg-white/5 border border-white/10 p-0.5 rounded-md">
                  <span className="px-1.5 text-[7px] font-bold text-slate-500 uppercase tracking-wider select-none">Mode:</span>
                  <button
                    onClick={() => setIncrementalMode(IncrementalMode.PackratMemo)}
                    className={cn(
                      "px-2 py-0.5 text-[8px] font-bold uppercase tracking-tight rounded transition-all duration-150 border",
                      incrementalMode === IncrementalMode.PackratMemo
                        ? "bg-indigo-500/10 border-indigo-500/20 text-indigo-400"
                        : "border-transparent text-slate-500 hover:text-slate-300"
                    )}
                    title="PackratMemo: Persistent memo cache, no convergence check (Fast Option)"
                  >
                    Packrat
                  </button>
                  <button
                    onClick={() => setIncrementalMode(IncrementalMode.Convergence)}
                    className={cn(
                      "px-2 py-0.5 text-[8px] font-bold uppercase tracking-tight rounded transition-all duration-150 border",
                      incrementalMode === IncrementalMode.Convergence
                        ? "bg-amber-500/10 border-amber-500/20 text-amber-400"
                        : "border-transparent text-slate-500 hover:text-slate-300"
                    )}
                    title="Convergence: Memo cleared after done parsing (Memory Friendly Option)"
                  >
                    Convergence
                  </button>
                  <button
                    onClick={() => setIncrementalMode(IncrementalMode.Both)}
                    className={cn(
                      "px-2 py-0.5 text-[8px] font-bold uppercase tracking-tight rounded transition-all duration-150 border",
                      incrementalMode === IncrementalMode.Both
                        ? "bg-teal-500/10 border-teal-500/20 text-teal-400"
                        : "border-transparent text-slate-500 hover:text-slate-300"
                    )}
                    title="Both: Persistent memo + Convergence check (Ultimate Option)"
                  >
                    Both
                  </button>
                  <button
                    onClick={() => setIncrementalMode(IncrementalMode.None)}
                    className={cn(
                      "px-2 py-0.5 text-[8px] font-bold uppercase tracking-tight rounded transition-all duration-150 border",
                      incrementalMode === IncrementalMode.None
                        ? "bg-rose-500/10 border-rose-500/20 text-rose-400"
                        : "border-transparent text-slate-500 hover:text-slate-300"
                    )}
                    title="None: No memoization or convergence checks (Baseline)"
                  >
                    None
                  </button>
                </div>

                <button
                  type="button"
                  aria-pressed={errorRecoveryEnabled}
                  onClick={() => setErrorRecoveryEnabled(!errorRecoveryEnabled)}
                  className={cn(
                    "flex items-center gap-1 px-2 py-0.5 text-[8px] font-bold uppercase tracking-tight rounded-md transition-colors border",
                    errorRecoveryEnabled
                      ? "bg-emerald-500/10 border-emerald-500/20 text-emerald-400"
                      : "bg-rose-500/10 border-rose-500/20 text-rose-400"
                  )}
                  title={errorRecoveryEnabled
                    ? "Error recovery is enabled. Click to stop parsing at the first error."
                    : "Error recovery is disabled. Click to resume parsing past errors."}
                >
                  {errorRecoveryEnabled
                    ? <CheckCircle2 className="w-3 h-3" />
                    : <AlertCircle className="w-3 h-3" />}
                  Recovery {errorRecoveryEnabled ? 'On' : 'Off'}
                </button>

              {/* Benchmarks & Performance Metrics */}
              {cacheStats && (
                <div className="hidden lg:flex items-center gap-3 text-[9px] font-mono text-slate-400 select-none border-l border-white/10 pl-4 leading-none">
                  <span className="flex items-center gap-1">
                    <CheckCircle2 className="w-3 h-3 text-emerald-500" />
                    <span>Time:</span>
                    <span className={cn(
                      "font-bold",
                      parseDuration < 0.5 ? "text-emerald-400" : parseDuration < 2 ? "text-[#ecc94b]" : "text-rose-400"
                    )}>
                      {parseDuration.toFixed(2)}ms
                    </span>
                  </span>

                  <span className="text-slate-600">|</span>
                  <span
                    className={cn(
                      "px-1.5 py-0.5 rounded border text-[8px] font-extrabold uppercase tracking-tight",
                      lastConverged
                        ? "bg-emerald-500/10 border-emerald-500/25 text-emerald-400"
                        : "bg-white/5 border-white/10 text-slate-500"
                    )}
                    title={lastConverged
                      ? (parserEngine === 'glr'
                          ? "Untouched subtrees from the previous parse were reused via entry LR state matching"
                          : "The edit was resolved by re-parsing one invalidated node and splicing it into the previous tree")
                      : "The document was parsed without a successful convergence patch"}
                  >
                    {lastConverged ? (parserEngine === 'glr' ? "⚡ Reused" : "⚡ Converged") : "Full Parse"}
                  </span>
                  <span className="text-slate-600">|</span>
                  <span>{parserEngine === 'glr' ? "Reused Subtrees" : "Reused Nodes (Hits)"}: <strong className="text-emerald-400">{cacheStats.hits}</strong></span>
                  <span className="text-slate-600">|</span>
                  <span>{parserEngine === 'glr' ? "Forks" : "Evaluated (Misses)"}: <strong className="text-amber-400">{cacheStats.misses}</strong></span>
                  <span className="text-slate-600">|</span>
                  <span>{parserEngine === 'glr' ? "States" : "Cache Size"}: <strong className="text-indigo-400">{cacheStats.size}</strong></span>
                </div>
              )}
            </div>

            <div className="flex items-center gap-1.5 px-2 py-0.5 bg-white/5 rounded-full border border-white/10">
              <div className={cn(
                "w-1.5 h-1.5 rounded-full shadow-[0_0_8px]",
                parseError ? "bg-red-500 shadow-red-500" : "bg-emerald-500 shadow-emerald-500"
              )}></div>
              <span className="text-[8px] text-white font-bold uppercase tracking-tighter">
                {parseError ? 'Failed' : 'Valid'}
              </span>
            </div>
          </div>
          
          <div ref={editorScrollContainerRef} className="flex-1 overflow-auto custom-scrollbar bg-[#161618] relative flex flex-row">
            <TestCodeMirror
              editorRef={testEditorRef}
              value={testInput}
              onChange={(code, edit) => {
                if (edit) {
                  pendingEditsRef.current.push(edit);
                  const delta = edit.insertedText.length - edit.removedLength;
                  if (delta !== 0 || edit.removedLength > 0) {
                    shiftAstAndStateOffsets(edit.editOffset, edit.removedLength, delta);
                  }
                }
                setTestInput(code);
              }}
              setCursorPosition={setCursorPosition}
              parserState={{
                debouncedTestInput,
                parseResult,
                parseError,
                recoveredErrors,
                expectedRules,
                expectedRulesByOffset,
                terminalLiterals
              }}
              className="h-full"
            />
          </div>
          
          {/* Editor Status Bar */}
          <div className="shrink-0 bg-black/40 border-t border-white/5 py-1.5 px-4 text-[11px] font-mono text-slate-500 flex items-center justify-between select-none">
            {/* Left Side: Stats */}
            <div className="flex items-center gap-4">
              <span className="flex items-center gap-1.5">
                <span className="font-bold text-slate-400">{testInput.split('\n').length}</span> lines
              </span>
              <span className="text-slate-700">|</span>
              <span className="flex items-center gap-1.5">
                <span className="font-bold text-slate-400">{testInput.length}</span> chars
              </span>
            </div>

            {/* Right Side: cursor location */}
            <div className="flex items-center gap-4">
              <div className="px-2 py-0.5 bg-white/5 border border-white/10 rounded-md text-emerald-400 font-bold flex items-center gap-1.5 shadow-[0_1px_5px_rgba(0,0,0,0.2)]">
                <span>Ln {cursorPosition.line}</span>
                <span className="text-slate-600 font-normal">,</span>
                <span>Col {cursorPosition.col}</span>
              </div>
              <span className="text-slate-700">|</span>
              <span className="text-slate-400">Spaces: 4</span>
              <span className="text-slate-700">|</span>
              <span className="text-slate-400">UTF-8</span>
            </div>
          </div>
          
          {parseError && (
            <div className="bg-rose-500/10 border-t border-rose-500/20 text-rose-300 text-xs font-mono shrink-0">
              <button
                type="button"
                aria-expanded={isFatalErrorExpanded}
                onClick={() => setIsFatalErrorExpanded(!isFatalErrorExpanded)}
                className="w-full flex items-center justify-between p-4 hover:bg-rose-500/5 transition-colors"
              >
                <div className="flex items-center gap-3 min-w-0">
                  <AlertCircle className="w-5 h-5 flex-shrink-0 text-rose-500" />
                  <span className="font-bold text-rose-400 tracking-tighter uppercase">
                    Fatal Parsing Failure
                  </span>
                  {parseError.offset !== undefined && (
                    <span className="text-rose-300/70 text-[10px] truncate">
                      Line {getLineAndCol(debouncedTestInput, parseError.offset).line}, Col {getLineAndCol(debouncedTestInput, parseError.offset).col}
                    </span>
                  )}
                </div>
                {isFatalErrorExpanded ? (
                  <ChevronDown className="w-4 h-4 text-rose-500/70" />
                ) : (
                  <ChevronUp className="w-4 h-4 text-rose-500/70" />
                )}
              </button>
              <AnimatePresence>
                {isFatalErrorExpanded && (
                  <motion.div
                    initial={{ height: 0, opacity: 0 }}
                    animate={{ height: 'auto', opacity: 1 }}
                    exit={{ height: 0, opacity: 0 }}
                    className="overflow-hidden"
                  >
                    <div className="p-4 pt-0 max-h-64 overflow-y-auto custom-scrollbar">
                      <p className="opacity-90 leading-relaxed max-w-2xl">{parseError.message}</p>
                      {parseError.offset !== undefined && (
                        <div className="mt-3 flex items-center gap-4">
                          <span className="text-indigo-400 font-bold px-2 py-0.5 bg-indigo-500/10 rounded border border-indigo-500/20">
                            Line {getLineAndCol(debouncedTestInput, parseError.offset).line}, Col {getLineAndCol(debouncedTestInput, parseError.offset).col}
                          </span>
                          <span className="text-slate-500 text-[10px]">RULE: {parseError.ruleId}</span>
                        </div>
                      )}

                      {expectedRules && expectedRules.length > 0 && (
                        <div className="mt-6 pt-5 border-t border-white/5">
                          <h4 className="text-[11px] font-extrabold text-slate-400 uppercase tracking-widest mb-3 flex items-center gap-2 font-sans">
                            <span>Expected Rule Continuations</span>
                            <span className="px-1.5 py-0.5 text-[9px] bg-slate-800 text-slate-300 rounded font-normal font-sans">
                              {expectedRules.length} possible
                            </span>
                          </h4>
                          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-2.5">
                            {expectedRules.map((item, idx) => {
                              const isLiteral = item.ruleType === 'literal' || item.ruleType === 'caseInsensitiveLiteral' || item.description.startsWith('"');
                              const isRegex = item.ruleType === 'regex' || item.description.startsWith('/');
                              const isSubrule = item.ruleType === 'element';

                              let badgeBg = 'bg-slate-500/10 text-slate-400 border-slate-500/20';
                              let badgeText = 'PATTERN';
                              if (isLiteral) {
                                badgeBg = 'bg-sky-500/10 text-sky-300 border-sky-500/20';
                                badgeText = 'LITERAL';
                              } else if (isRegex) {
                                badgeBg = 'bg-emerald-500/10 text-emerald-300 border-emerald-500/20';
                                badgeText = 'REGEX';
                              } else if (isSubrule) {
                                badgeBg = 'bg-indigo-500/10 text-indigo-300 border-indigo-500/20';
                                badgeText = 'SUBRULE';
                              }

                              return (
                                <div
                                  key={idx}
                                  onClick={() => onInspectExpectedRule?.(item.elementName)}
                                  className="p-3 bg-white/[0.03] hover:bg-white/[0.07] border border-white/10 hover:border-indigo-500/30 rounded-xl transition-all cursor-pointer flex flex-col justify-between gap-2.5 group shadow-[0_2px_8px_rgba(0,0,0,0.15)] hover:shadow-indigo-500/5"
                                >
                                  <div className="flex items-center justify-between gap-2">
                                    <span className={`px-2 py-0.5 text-[8.5px] font-bold tracking-wider rounded border ${badgeBg}`}>
                                      {badgeText}
                                    </span>
                                    <span className="text-[9.5px] text-slate-500 group-hover:text-indigo-300 transition-colors font-sans">
                                      in <strong className="font-semibold text-slate-400 group-hover:text-indigo-200">{item.elementName}</strong>
                                    </span>
                                  </div>
                                  <div className="font-mono text-xs text-slate-200 bg-black/20 px-2.5 py-1.5 rounded-lg border border-white/5 break-all select-all font-semibold">
                                    {item.description}
                                  </div>
                                  <div className="text-[9px] text-slate-500 group-hover:text-indigo-300 transition-colors flex items-center gap-1 font-sans justify-end font-medium">
                                    <span>Inspect Rule</span>
                                    <span className="transition-transform group-hover:translate-x-0.5">→</span>
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      )}
                    </div>
                  </motion.div>
                )}
              </AnimatePresence>
            </div>
          )}
          {recoveredErrors.length > 0 && (
            <div className="bg-amber-500/10 border-t border-amber-500/20 text-amber-200 text-xs font-mono shrink-0">
              <button 
                onClick={() => setIsRecoveredErrorsExpanded(!isRecoveredErrorsExpanded)}
                className="w-full flex items-center justify-between p-4 hover:bg-amber-500/5 transition-colors"
              >
                <div className="flex items-center gap-3">
                  <Zap className="w-5 h-5 flex-shrink-0 text-amber-500" />
                  <span className="font-bold text-amber-400 tracking-tighter uppercase">
                    Recovered Errors ({recoveredErrors.length})
                  </span>
                </div>
                {isRecoveredErrorsExpanded ? (
                  <ChevronDown className="w-4 h-4 text-amber-500/70" />
                ) : (
                  <ChevronUp className="w-4 h-4 text-amber-500/70" />
                )}
              </button>
              <AnimatePresence>
                {isRecoveredErrorsExpanded && (
                  <motion.div 
                    initial={{ height: 0, opacity: 0 }}
                    animate={{ height: 'auto', opacity: 1 }}
                    exit={{ height: 0, opacity: 0 }}
                    className="overflow-hidden"
                  >
                    <div className="p-4 pt-0 max-h-64 overflow-y-auto custom-scrollbar">
                      <div className="space-y-3">
                        {recoveredErrors.map((err, i) => (
                          <div key={i} className="p-3 bg-black/30 rounded-xl border border-white/5 flex flex-col gap-2.5 shadow-[0_4px_12px_rgba(0,0,0,0.2)]">
                            <div className="flex items-start justify-between gap-3">
                              <span className="opacity-90 break-words whitespace-pre-wrap flex-1 leading-relaxed text-slate-200" title={err.message}>{err.message}</span>
                              <span className="px-2 py-0.5 bg-amber-500/15 text-amber-300 border border-amber-500/20 rounded text-[10px] font-semibold font-sans whitespace-nowrap">
                                L{getLineAndCol(debouncedTestInput, err.offset).line}:C{getLineAndCol(debouncedTestInput, err.offset).col}
                              </span>
                            </div>
                            
                            {err.expectedRules && err.expectedRules.length > 0 && (
                              <div className="pt-2.5 border-t border-white/[0.04]">
                                <span className="text-[10px] text-slate-500 font-sans block mb-2 font-bold uppercase tracking-wider">
                                  Expected Rules At This Position ({err.expectedRules.length})
                                </span>
                                <div className="flex flex-wrap gap-1.5">
                                  {err.expectedRules.map((item: any, idx: number) => {
                                    const isLiteral = item.ruleType === 'literal' || item.ruleType === 'caseInsensitiveLiteral' || item.description.startsWith('"');
                                    const isRegex = item.ruleType === 'regex' || item.description.startsWith('/');
                                    const isSubrule = item.ruleType === 'element';

                                    let badgeBg = 'bg-slate-500/10 text-slate-400 border-slate-500/15';
                                    if (isLiteral) badgeBg = 'bg-sky-500/10 text-sky-300 border-sky-500/15 hover:border-sky-500/30';
                                    else if (isRegex) badgeBg = 'bg-emerald-500/10 text-emerald-300 border-emerald-500/15 hover:border-emerald-500/30';
                                    else if (isSubrule) badgeBg = 'bg-indigo-500/10 text-indigo-300 border-indigo-500/15 hover:border-indigo-500/30';

                                    return (
                                      <button
                                        key={idx}
                                        onClick={() => onInspectExpectedRule?.(item.elementName)}
                                        className={`px-2 py-1 text-[10.5px] font-mono rounded-lg border ${badgeBg} hover:brightness-110 active:scale-95 transition-all flex items-center gap-1.5 group/pill shadow-[0_1px_3px_rgba(0,0,0,0.1)]`}
                                        title={`Inspect rule in ${item.elementName}`}
                                      >
                                        <span className="font-semibold text-slate-100">{item.description}</span>
                                        <span className="text-[9px] text-slate-500 group-hover/pill:text-slate-400">in <strong className="font-semibold text-slate-400 group-hover/pill:text-slate-300">{item.elementName}</strong></span>
                                      </button>
                                    );
                                  })}
                                </div>
                              </div>
                            )}
                          </div>
                        ))}
                      </div>
                    </div>
                  </motion.div>
                )}
              </AnimatePresence>
            </div>
          )}
        </section>
      )}

      {/* Adjust Width Handle for Playground CST */}
      {!playgroundCstCollapsed && !playgroundInputCollapsed && (
        <div
          onMouseDown={startPlaygroundResize}
          onDoubleClick={() => setPlaygroundCstWidth(500)}
          className="w-1.5 hover:w-2 bg-white/5 hover:bg-indigo-500/50 active:bg-indigo-500 cursor-col-resize select-none relative z-30 transition-all flex items-center justify-center group shrink-0"
          title="Drag to resize, Double click to reset"
        >
          <div className="absolute top-1/2 -translate-y-1/2 w-4 h-[32px] rounded-md bg-slate-900 border border-white/10 flex flex-col items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity pointer-events-none gap-0.5">
            <span className="w-0.5 h-1.5 bg-white/40 rounded-full" />
            <span className="w-0.5 h-1.5 bg-white/40 rounded-full" />
          </div>
        </div>
      )}

      {/* Playground Right: Huge CST Inspector */}
      {!playgroundCstCollapsed ? (
        <aside 
          style={playgroundInputCollapsed ? undefined : { width: `${playgroundCstWidth}px` }}
          className={cn(
            "bg-black/40 backdrop-blur-xl flex flex-col overflow-hidden",
            playgroundInputCollapsed ? "flex-1" : "shrink-0"
          )}
        >
          <div className="px-4 py-4 border-b border-white/5 flex items-center justify-between bg-white/[0.02]">
            <div className="flex items-center gap-4">
              <button
                onClick={() => setPlaygroundCstCollapsed(true)}
                className="p-1 hover:bg-white/10 rounded-md text-slate-400 hover:text-white transition-colors cursor-pointer mr-1"
                title="Collapse CST Panel"
              >
                <PanelRightClose className="w-4 h-4 text-indigo-400" />
              </button>
              <span className="text-[10px] font-extrabold uppercase tracking-widest text-[#a5b4fc] bg-[#4f46e5]/10 px-2.5 py-1 rounded-md border border-[#4f46e5]/20 flex items-center gap-1.5 shadow-sm">
                <FileCode className="w-3.5 h-3.5" /> CST Parser Tree
              </span>
            </div>
            
            <div className="flex items-center gap-3">
              <div className="flex bg-white/5 rounded-md border border-white/10 p-0.5 font-mono">
                {['json', 'visual', 'query', 'investigate', 'performance'].map((mode: any) => (
                  <button 
                    key={mode}
                    onClick={() => setCstViewMode(mode)}
                    className={cn(
                      "px-1.5 py-0.5 text-[8px] font-bold transition-all rounded uppercase",
                      cstViewMode === mode 
                        ? mode === 'investigate' ? "bg-emerald-500/20 text-emerald-300 border border-emerald-500/35 font-black shadow-sm" :
                          mode === 'performance' ? "bg-orange-600/20 text-orange-400 border border-orange-500/25 font-black shadow-sm" :
                          mode === 'scopes' ? "bg-indigo-500 text-white" : "bg-white/10 text-white" 
                        : "text-slate-500 hover:text-slate-300"
                    )}
                  >
                    {mode === 'investigate' ? '🔍 Investigate' : mode === 'performance' ? '⚡ Perf' : mode}
                  </button>
                ))}
              </div>

              <button 
                onClick={() => {
                  const targetData = parseResult;
                  navigator.clipboard.writeText(JSON.stringify(targetData, null, 2));
                  alert(`CST JSON copied!`);
                }}
                className="text-[9px] font-bold p-1.5 hover:bg-white/5 rounded border border-white/10 text-indigo-400 hover:text-white transition-all uppercase tracking-widest flex items-center gap-1.5 shadow-sm"
              >
                <Copy className="w-3 h-3" /> Copy JSON
              </button>
            </div>
          </div>
          <div className="flex-1 overflow-hidden p-0 custom-scrollbar relative bg-[#0a0a0a] bg-[radial-gradient(#ffffff05_1px,transparent_1px)] [background-size:20px_20px]">
            {parseResult ? (
              cstViewMode === 'json' ? (
                <div className="ast-view-container font-mono text-[12px] h-full overflow-auto p-6 custom-scrollbar">
                  {cstJsonView}
                </div>
              ) : cstViewMode === 'visual' ? (
                <div className="h-full flex flex-col overflow-hidden relative group/canvas">
                  <TransformWrapper
                    ref={transformComponentRef}
                    initialScale={0.8}
                    initialPositionX={50}
                    initialPositionY={50}
                    centerOnInit={false}
                    minScale={0.1}
                    maxScale={4}
                    limitToBounds={false}
                    doubleClick={{ disabled: false, mode: "reset" }}
                  >
                    {({ zoomIn, zoomOut, resetTransform }: any) => (
                      <>
                        <div className="absolute top-4 right-4 z-50 flex items-center gap-2">
                          <div className="flex bg-black/60 backdrop-blur-md rounded-lg border border-white/10 p-1 shadow-2xl">
                            <button 
                              onClick={() => zoomIn()}
                              className="p-1.5 hover:bg-white/10 rounded text-slate-400 hover:text-white transition-colors"
                              title="Zoom In"
                            >
                              <ZoomIn className="w-3.5 h-3.5" />
                            </button>
                            <button 
                              onClick={() => zoomOut()}
                              className="p-1.5 hover:bg-white/10 rounded text-slate-400 hover:text-white transition-colors"
                              title="Zoom Out"
                            >
                              <ZoomOut className="w-3.5 h-3.5" />
                            </button>
                            <div className="w-px h-4 bg-white/10 mx-1 self-center" />
                            <button 
                              onClick={() => resetTransform()}
                              className="p-1.5 hover:bg-white/10 rounded text-slate-400 hover:text-white transition-colors"
                              title="Reset View"
                            >
                              <Maximize className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        </div>
                        
                        <div className="absolute bottom-4 right-4 z-50 text-[10px] font-bold text-slate-600 uppercase tracking-widest pointer-events-none opacity-0 group-hover/canvas:opacity-100 transition-opacity">
                          drag to pan • scroll to zoom
                        </div>

                        <TransformComponent
                          wrapperStyle={{ width: '100%', height: '100%' }}
                          contentStyle={{ width: '100%', height: '100%' }}
                        >
                          <div className="p-16 min-h-full min-w-full flex items-center justify-center bg-transparent">
                            <CstVisualizer node={parseResult} selectedCstNode={selectedCstNode} setSelectedCstNode={setSelectedCstNode} hoveredCstNode={hoveredCstNode} setHoveredCstNode={setHoveredCstNode} visiblePaths={visibleCstPaths} />
                          </div>
                        </TransformComponent>
                      </>
                    )}
                  </TransformWrapper>

                  {cstTruncated && (
                    <div className="absolute bottom-4 left-4 z-50 flex items-center gap-2 bg-black/70 backdrop-blur-md border border-amber-500/30 rounded-lg px-3 py-1.5 text-[10px] text-amber-300 shadow-xl">
                      <span>Tree limited to {cstNodeLimit} nodes</span>
                      <button
                        onClick={() => setCstNodeLimit(limit => limit * 2)}
                        className="px-2 py-0.5 rounded bg-amber-500/20 hover:bg-amber-500/30 text-amber-200 font-bold transition-colors cursor-pointer"
                      >
                        Show 2× more
                      </button>
                      <button
                        onClick={() => setCstNodeLimit(Infinity)}
                        className="px-2 py-0.5 rounded bg-white/10 hover:bg-white/20 text-slate-200 font-bold transition-colors cursor-pointer"
                      >
                        Show all
                      </button>
                    </div>
                  )}

                  {/* Floating Node Details Panel */}
                  {(() => {
                    const activeNode = hoveredCstNode || selectedCstNode;
                    if (!activeNode) return null;
                    
                    const getNodeRange = (node: any): { start: number; end: number } | null => {
                      if (!node || typeof node !== 'object') return null;
                      const s = typeof node.start === 'number' ? node.start : (typeof node.offset === 'number' ? node.offset : undefined);
                      const e = typeof node.end === 'number' ? node.end : (typeof node.offset === 'number' && typeof node.width === 'number' ? node.offset + node.width : undefined);
                      if (typeof s === 'number' && typeof e === 'number') {
                        return { start: s, end: e };
                      }
                      let minStart = Infinity;
                      let maxEnd = -Infinity;
                      const visited = new Set<any>();
                      const visit = (n: any) => {
                        if (!n || typeof n !== 'object' || visited.has(n)) return;
                        visited.add(n);
                        const ns = typeof n.start === 'number' ? n.start : (typeof n.offset === 'number' ? n.offset : undefined);
                        const ne = typeof n.end === 'number' ? n.end : (typeof n.offset === 'number' && typeof n.width === 'number' ? n.offset + n.width : undefined);
                        if (typeof ns === 'number' && typeof ne === 'number') {
                          if (ns < minStart) minStart = ns;
                          if (ne > maxEnd) maxEnd = ne;
                          return;
                        }
                        if (Array.isArray(n)) {
                          n.forEach(visit);
                        } else {
                          if (n.value !== undefined) visit(n.value);
                          if (n.children !== undefined) visit(n.children);
                          if (n.data !== undefined) visit(n.data);
                          if (n._fields) Object.values(n._fields).forEach(visit);
                        }
                      };
                      visit(node);
                      if (minStart !== Infinity && maxEnd !== -Infinity && minStart <= maxEnd) {
                        return { start: minStart, end: maxEnd };
                      }
                      return null;
                    };

                    const range = getNodeRange(activeNode);
                    const startRaw = range?.start;
                    const endRaw = range?.end;

                    let nodeText = "";
                    if (typeof activeNode === 'object' && activeNode !== null) {
                      if (typeof startRaw === 'number' && typeof endRaw === 'number') {
                        nodeText = debouncedTestInput.substring(Math.max(0, startRaw), Math.min(debouncedTestInput.length, endRaw));
                      } else if (typeof activeNode.text === 'string') {
                        nodeText = activeNode.text;
                      } else if (typeof activeNode.value === 'string') {
                        nodeText = activeNode.value;
                      } else if (activeNode.value !== undefined && typeof activeNode.value !== 'object') {
                        nodeText = String(activeNode.value);
                      } else {
                        nodeText = "<No source location available>";
                      }
                    } else {
                      nodeText = String(activeNode);
                    }
                    const isPinned = !!selectedCstNode;

                    return (
                      <div className="absolute bottom-4 left-4 z-50 w-80 bg-slate-900/95 backdrop-blur-xl border border-white/10 rounded-2xl p-4 shadow-2xl flex flex-col gap-3 max-h-[75%] overflow-y-auto custom-scrollbar transition-all">
                        <div className="flex items-center justify-between border-b border-white/5 pb-2">
                          <span className="text-[10px] font-bold text-slate-400 uppercase tracking-widest flex items-center gap-1.5">
                            <FileCode className="w-3.5 h-3.5 text-indigo-400" /> Node Inspector
                          </span>
                          <div className="flex items-center gap-2">
                            {isPinned && hoveredCstNode && hoveredCstNode !== selectedCstNode && (
                              <span className="text-[8px] bg-indigo-500/20 text-indigo-300 px-1 border border-indigo-500/30 rounded font-bold uppercase tracking-widest">
                                Hover Preview
                              </span>
                            )}
                            <button
                              onClick={() => {
                                setSelectedCstNode(null);
                                setHoveredCstNode(null);
                              }}
                              className="p-1 text-slate-400 hover:text-white hover:bg-white/5 rounded transition-all cursor-pointer"
                              title="Clear Selection"
                            >
                              <X className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        </div>

                        <div className="space-y-3.5 text-xs">
                          <div className="flex flex-col gap-1">
                            <span className="text-[8.5px] font-black uppercase tracking-[0.2em] text-indigo-400 leading-none">Rule Name / Type</span>
                            <span className="text-sm font-black text-rose-300 font-mono tracking-tight bg-white/5 px-2 py-0.5 rounded border border-white/10 inline-block align-middle self-start">
                              {activeNode.type || activeNode.ruleId || 'Token'}
                            </span>
                          </div>

                          {typeof startRaw === 'number' && typeof endRaw === 'number' && (
                            <div className="grid grid-cols-2 gap-2 text-slate-400 font-mono text-[10px]">
                              <div className="bg-white/[0.02] p-1.5 rounded border border-white/5">
                                <span className="block text-[8px] text-slate-600 font-black uppercase tracking-widest mb-0.5">Offset Range</span>
                                <span className="text-white font-bold">{startRaw} &ndash; {endRaw}</span>
                              </div>
                              <div className="bg-white/[0.02] p-1.5 rounded border border-white/5">
                                <span className="block text-[8px] text-slate-600 font-black uppercase tracking-widest mb-0.5">Length (chars)</span>
                                <span className="text-indigo-300 font-bold">{endRaw - startRaw}</span>
                              </div>
                              <div className="bg-white/[0.02] p-1.5 rounded border border-white/5 col-span-2">
                                <span className="block text-[8px] text-slate-600 font-black uppercase tracking-widest mb-0.5">Match Location</span>
                                <span className="text-emerald-400 font-bold">
                                  Line {getLineAndCol(debouncedTestInput, startRaw).line}, Col {getLineAndCol(debouncedTestInput, startRaw).col}
                                </span>
                              </div>
                            </div>
                          )}

                          <div className="flex flex-col gap-1.5">
                            <span className="text-[8.5px] font-black uppercase tracking-[0.2em] text-indigo-400 leading-none">Matched Source Code</span>
                            <div className="bg-black/50 p-2.5 rounded-lg border border-white/5 max-h-36 overflow-y-auto font-mono text-[11px] whitespace-pre-wrap text-emerald-300 break-all leading-normal custom-scrollbar bg-[#161618]">
                              {nodeText || <span className="text-slate-500 italic">Empty match</span>}
                            </div>
                          </div>
                        </div>
                      </div>
                    );
                  })()}
                </div>
              ) : cstViewMode === 'query' ? (
                <CstQueryTab
                  queryText={queryText}
                  setQueryText={setQueryText}
                  parseResult={parseResult}
                  debouncedTestInput={debouncedTestInput}
                  copiedMap={copiedMap}
                  doCopy={doCopy}
                  hoveredQueryNode={null}
                  setHoveredQueryNode={() => {}}
                  setHoveredCstNode={setHoveredCstNode}
                  setSelectedCstNode={setSelectedCstNode}
                  scrollToNode={scrollToNode}
                  getLineAndCol={getLineAndCol}
                />
              ) : cstViewMode === 'investigate' ? (
                <CstInvestigatorTab
                  debouncedTestInput={debouncedTestInput}
                  parseResult={parseResult}
                  setSelectedCstNode={setSelectedCstNode}
                />
              ) : (
                <ParserProfiler 
                  profileRoot={profileRoot} 
                  testInput={testInput} 
                  parseDuration={parseDuration} 
                  cacheStats={cacheStats} 
                />
              )
            ) : (
              <div className="flex flex-col items-center justify-center h-full text-slate-600 gap-4 italic text-sm opacity-40 text-center px-8">
                <div className="w-16 h-16 rounded-full bg-white/5 flex items-center justify-center border border-white/10 mb-2">
                  <Terminal className="w-8 h-8" />
                </div>
                <p>CST will appear here once the input matches your grammar rules perfectly.</p>
              </div>
            )}
          </div>
        </aside>
      ) : (
        <div className="w-[42px] border-l border-white/10 bg-[#121214]/60 backdrop-blur-lg flex flex-col items-center py-4 gap-6 shrink-0 relative z-30 select-none">
          <button
            onClick={() => setPlaygroundCstCollapsed(false)}
            className="w-8 h-8 rounded-lg hover:bg-white/10 flex items-center justify-center text-slate-400 hover:text-white transition-colors cursor-pointer shadow-lg animate-pulse"
            title="Expand CST Panel"
          >
            <PanelRightOpen className="w-4 h-4 text-indigo-400" />
          </button>
          <div className="flex-1 flex items-center justify-center">
            <span className="-rotate-90 text-[8.5px] font-black tracking-[0.25em] text-slate-500 uppercase whitespace-nowrap">
              CST INSPECTOR
            </span>
          </div>
        </div>
      )}
    </motion.div>
  );
};
