import React, { useState, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import * as acorn from 'acorn';
import { 
  FolderOpen,
  Plus,
  Code2, 
  FileCode,
  AlertCircle,
  CheckCircle2,
  Terminal,
  GitBranch,
  PanelLeftClose,
  PanelLeftOpen,
  Save,
  SaveAll,
  History,
  BookOpen
} from 'lucide-react';


import Prism from 'prismjs';
if (typeof window !== 'undefined') {
  (window as any).Prism = Prism;
}
import('prismjs/components/prism-clike');
import('prismjs/components/prism-javascript');
import 'prismjs/themes/prism-tomorrow.css';
import { SyntaxElement, Sort, ParseResult, IncrementalParser, ParserOptions, IncrementalMode, CSTQuery, QueryMatch, findDiff, Token, DefaultLeadingTrivia, DefaultTrailingTrivia, LiteralMatch, Element, InlinedElement, Regex } from './lib/engine';
import { cn } from './lib/utils';
import { runGrammarDiagnostics, Diagnostic } from './lib/diagnostics';
import { EXAMPLE_GRAMMARS, ExampleGrammar } from './lib/exampleGrammars';
import { FileTarget, loadRecentFiles, openProjectFile, pushRecentFile, readProjectFile, saveProjectFile } from './lib/fileSystem';
import { CheckpointsModal } from './components/CheckpointsModal';
import {
  Checkpoint, loadCheckpoints, saveCheckpoints, withCheckpoint,
} from './lib/checkpoints';

// The codegen modal pulls in every emitter and runtime template (~1.5 MB of
// raw text), so it is loaded on demand instead of with the workbench.
const CodegenExportModal = React.lazy(() =>
  import('./components/CodegenExportModal').then(m => ({ default: m.CodegenExportModal })));
import { DEFAULT_CODE } from './lib/defaultTemplates';
import { VisualRulesInspector } from './components/VisualRulesInspector';
import { PlaygroundTab } from './components/PlaygroundTab';
import { AssistantPanel } from './components/AssistantPanel';
import { LrGrammar, LrTable, ProtoNode, IncrementalLrParser, buildLrTable, protoToGreenNode } from './lib/lr-parser';
import { GrammarCodeMirror } from './components/GrammarCodeMirror';
import { SkillGuide } from './components/SkillGuide';


const workbenchLogo = new URL('./assets/images/workbench_logo_1780160579859.png', import.meta.url).href;

const SyntaxEngineLogo = ({ className }: { className?: string }) => (
  <svg viewBox="0 0 24 24" fill="none" className={className} xmlns="http://www.w3.org/2000/svg">
    <path d="M8 6C8 6 5 8 5 12C5 16 8 18 8 18" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"/>
    <path d="M9 12H11C12.5 12 13 8 15 8" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/>
    <path d="M9 12H11C12.5 12 13 16 15 16" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/>
    <circle cx="17" cy="8" r="2" stroke="currentColor" strokeWidth="2.5"/>
    <circle cx="17" cy="16" r="2.5" fill="currentColor"/>
  </svg>
);

const STYLE_ID_TO_NAME = [
  "",
  "comment",
  "string",
  "number",
  "keyword",
  "active-symbol-declaration",
  "active-symbol-reference",
  "active-reference-direct"
];

const styleNameToIdMap = new Map<string, number>();
for (let i = 0; i < STYLE_ID_TO_NAME.length; i++) {
  styleNameToIdMap.set(STYLE_ID_TO_NAME[i], i);
}

/** Last path segment of a file path, for display. */
function fileLabel(path: string): string {
  return path.split(/[\\/]/).pop() || path;
}

/**
 * Keeps a tab's content mounted while it is inactive, so editor state
 * (selection, undo history, component state) survives tab switches.
 *
 * Inactive panels are `display: none` - `visibility: hidden` is not enough
 * because any descendant that sets `visibility: visible` would still paint.
 * What `display: none` loses is layout-dependent state like scroll positions,
 * so those are saved when a panel hides and restored when it shows again.
 */
const KeepAlive: React.FC<{ active: boolean; children: React.ReactNode }> = ({ active, children }) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const savedScrolls = useRef(new Map<Element, { top: number; left: number }>());

  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    if (!active) {
      // Save every scrolled descendant (the CodeMirror scroller included).
      savedScrolls.current.clear();
      const nodes: Element[] = [container, ...Array.from(container.querySelectorAll('*'))];
      for (const node of nodes) {
        if (node.scrollTop !== 0 || node.scrollLeft !== 0) {
          savedScrolls.current.set(node, { top: node.scrollTop, left: node.scrollLeft });
        }
      }
    } else {
      // Restore after the browser has laid the panel out again.
      requestAnimationFrame(() => {
        for (const [node, position] of savedScrolls.current) {
          if (!node.isConnected) continue;
          node.scrollTop = position.top;
          node.scrollLeft = position.left;
        }
      });
    }
  }, [active]);

  return (
    <div
      ref={containerRef}
      className={`absolute inset-0 overflow-hidden panel-switch${active ? ' is-active' : ''}`}
      style={{ display: active ? 'flex' : 'none' }}
      aria-hidden={!active}
      inert={!active ? true : undefined}
    >
      {children}
    </div>
  );
};

export default function App() {
  const [grammarCode, setGrammarCode] = useState(DEFAULT_CODE);
 

  const [testInput, setTestInput] = useState<string>(() => {
    return [
      "Shader \"Custom/MyAwesomeShader\" {",
      "    Properties {",
      "        _Color (\"Main Color\", Color) = (1,1,1,1)",
      "        _MainTex (\"Texture\", 2D) = \"white\" {}",
      "        [HDR] _Emission (\"Emission\", Color) = (0,0,0,1)",
      "    }",
      "    SubShader {",
      "        Tags { \"RenderType\"=\"Opaque\" \"Queue\"=\"Geometry\" }",
      "        LOD 100",
      "        ",
      "        Pass {",
      "            ZWrite On",
      "            Blend SrcAlpha OneMinusSrcAlpha",
      "            Cull Back",
      "",
      "            CGPROGRAM",
      "            #pragma vertex vert",
      "            #pragma fragment frag",
      "            #include \"UnityCG.cginc\"",
      "",
      "            struct appdata {",
      "                float4 vertex : POSITION;",
      "                float2 uv : TEXCOORD0;",
      "            };",
      "",
      "            struct v2f {",
      "                float2 uv : TEXCOORD0;",
      "                float4 vertex : SV_POSITION;",
      "            };",
      "",
      "            sampler2D _MainTex;",
      "            float4 _Color;",
      "",
      "            v2f vert (appdata v) {",
      "                v2f o;",
      "                o.vertex = UnityObjectToClipPos(v.vertex);",
      "                o.uv = v.uv;",
      "                return o;",
      "            }",
      "",
      "            fixed4 frag (v2f i) : SV_Target {",
      "                fixed4 col = tex2D(_MainTex, i.uv) * _Color;",
      "                return col;",
      "            }",
      "            ENDCG",
      "        }",
      "    }",
      "}"
    ].join("\n");
  });

  // Debounced input states to reduce keystroke latency
  const [debouncedTestInput, setDebouncedTestInput] = useState<string>(testInput);

  useEffect(() => {
    const handler = setTimeout(() => {
      setDebouncedTestInput(testInput);
    }, 200); // 200ms debounce for high performance
    return () => clearTimeout(handler);
  }, [testInput]);

  const [rootElement, setRootElement] = useState<SyntaxElement | null>(null);
  const grammarDiagnostics = useMemo(() => {
    return runGrammarDiagnostics(rootElement);
  }, [rootElement]);

  const errorsCount = useMemo(() => {
    return grammarDiagnostics.filter(d => d.type === 'error').length;
  }, [grammarDiagnostics]);

  const warningsCount = useMemo(() => {
    return grammarDiagnostics.filter(d => d.type === 'warning').length;
  }, [grammarDiagnostics]);

  const infosCount = useMemo(() => {
    return grammarDiagnostics.filter(d => d.type === 'info').length;
  }, [grammarDiagnostics]);
  const [hierarchy, setHierarchy] = useState<any>(null);
  const [codeError, setCodeError] = useState<string | null>(null);
  const [parseResult, setParseResult] = useState<any>(null);
  const [profileRoot, setProfileRoot] = useState<any>(null);
  const [parseError, setParseError] = useState<{ message: string; ruleId?: number | string; offset?: number } | null>(null);
  const [expectedRules, setExpectedRules] = useState<any[]>([]);
  const [expectedRulesByOffset, setExpectedRulesByOffset] = useState<Record<number, any[]>>({});
  const [terminalLiterals, setTerminalLiterals] = useState<string[]>([]);
  const [recoveredErrors, setRecoveredErrors] = useState<{ message: string; offset: number }[]>([]);
  
  const [projectName, setProjectName] = useState("HLSL Subset");

  // Code generation modal (all targets).
  const [showCodegenModal, setShowCodegenModal] = useState(false);

  // Grammar checkpoints (diff + restore), persisted like the rest.
  const [checkpoints, setCheckpoints] = useState<Checkpoint[]>([]);
  const [showCheckpoints, setShowCheckpoints] = useState(false);

  useEffect(() => {
    loadCheckpoints().then(setCheckpoints);
  }, []);

  /** Prepends a checkpoint of the current grammar and persists the list. */
  const pushCheckpoint = (label: string) => {
    setCheckpoints(prev => {
      const next = withCheckpoint(prev, label, grammarCode, testInput);
      if (next !== prev) saveCheckpoints(next);
      return next;
    });
  };

  const restoreCheckpoint = (checkpoint: Checkpoint) => {
    // Keep the current state so a restore can itself be undone.
    pushCheckpoint('Before restore');
    setGrammarCode(checkpoint.grammar);
    setTestInput(checkpoint.input);
    setShowCheckpoints(false);
  };

  const deleteCheckpoint = (id: string) => {
    setCheckpoints(prev => {
      const next = prev.filter(c => c.id !== id);
      saveCheckpoints(next);
      return next;
    });
  };

  // The assistant may edit the grammar; every edit is preceded by a checkpoint.
  const applyGrammarFromAssistant = (source: string) => {
    pushCheckpoint('Before assistant edit');
    setGrammarCode(source);
  };
  const [activeTab, setActiveTab] = useState<'designer' | 'playground' | 'assistant'>('designer');
  const [cstViewMode, setCstViewMode] = useState<'json' | 'visual' | 'query' | 'performance' | 'investigate'>('json');
  const [ruleViewMode, setRuleViewMode] = useState<'list' | 'graph'>('list');
  const [designerEditorTab, setDesignerEditorTab] = useState<'grammar' | 'console' | 'guide'>('grammar');

  const [queryText, setQueryText] = useState<string>('(struct_decl (identifier) @struct_name)');
  const [copiedMap, setCopiedMap] = useState<Record<string, boolean>>({});
  const [cursorPosition, setCursorPosition] = useState({ line: 1, col: 1, offset: 0 });
  const editorScrollContainerRef = useRef<HTMLDivElement>(null);
  const testEditorRef = useRef<any>(null);
  const grammarEditorRef = useRef<any>(null);

  const handleHighlightInCode = (name: string) => {
    setDesignerEditorTab('grammar');
    setTimeout(() => {
      const view = grammarEditorRef.current?.view;
      if (view) {
        const text = view.state.doc.toString();
        // Look for definition: const Name = or function Name(...) etc.
        const regex = new RegExp(`(?:const|let|var|function|class)\\s+${name}\\b`);
        const match = text.match(regex);
        if (match && typeof match.index === 'number') {
          const from = match.index;
          const to = match.index + match[0].length;
          view.dispatch({
            selection: { anchor: from, head: to },
            scrollIntoView: true,
          });
          view.focus();
        } else {
          // Fallback: search for first occurrence of the name
          const fallbackRegex = new RegExp(`\\b${name}\\b`);
          const fallbackMatch = text.match(fallbackRegex);
          if (fallbackMatch && typeof fallbackMatch.index === 'number') {
            const from = fallbackMatch.index;
            const to = fallbackMatch.index + fallbackMatch[0].length;
            view.dispatch({
              selection: { anchor: from, head: to },
              scrollIntoView: true,
            });
            view.focus();
          }
        }
      }
    }, 80);
  };

  const handleInspectExpectedRule = (elementName: string) => {
    setActiveTab('designer');
    setDesignerEditorTab('grammar');
    
    // Find the element in allElements
    const elem = allElements.find((e: any) => e.name === elementName);
    if (elem) {
      selectElementWithHistory(elem.id);
    }
    
    // Highlight in code
    handleHighlightInCode(elementName);
  };

  const doCopy = (key: string, text: string) => {
    navigator.clipboard.writeText(text);
    setCopiedMap(prev => ({ ...prev, [key]: true }));
    setTimeout(() => {
      setCopiedMap(prev => ({ ...prev, [key]: false }));
    }, 1500);
  };

  const scrollToNode = (node: any) => {
    if (!node || typeof node.start !== 'number' || typeof node.end !== 'number') return;
    
    // Focus and select/scroll in CodeMirror if available
    if (testEditorRef.current?.view) {
      testEditorRef.current.view.focus();
      testEditorRef.current.view.dispatch({
        selection: { anchor: node.start, head: node.end },
        scrollIntoView: true
      });
    } else {
      // Legacy textarea fallback
      const textarea = editorScrollContainerRef.current?.querySelector('textarea');
      if (textarea) {
        textarea.focus();
        textarea.setSelectionRange(node.start, node.end);
      }
    }
    
    // Scroll and position calculation reports
    const textBefore = debouncedTestInput.substring(0, node.start);
    const linesBefore = textBefore.split('\n');
    const line = linesBefore.length;
    const col = linesBefore[linesBefore.length - 1].length + 1;
    
    setCursorPosition({ line, col, offset: node.start });

    if (editorScrollContainerRef.current) {
      const container = editorScrollContainerRef.current;
      const targetScrollTop = (line - 1) * 20 - container.clientHeight / 3;
      container.scrollTo({
        top: Math.max(0, targetScrollTop),
        behavior: 'smooth'
      });
    }

    setSelectedCstNode(node);
  };

  const [incrementalMode, setIncrementalMode] = useState<IncrementalMode>(IncrementalMode.Both);
  // Which parsing engine the playground uses. PEG is the shipped engine; GLR
  // is the experiment on this branch (LALR tables + error recovery).
  const [parserEngine, setParserEngine] = useState<'peg' | 'glr'>('peg');
  // LALR tables are expensive to build, so they are cached per compiled grammar.
  const glrCacheRef = useRef<{ root: SyntaxElement; grammar: LrGrammar; table: LrTable; incremental: IncrementalLrParser } | null>(null);
  const [errorRecoveryEnabled, setErrorRecoveryEnabled] = useState(true);
  const [lastConverged, setLastConverged] = useState<boolean>(false);
  const [cacheStats, setCacheStats] = useState<{ hits: number; misses: number; size: number } | null>(null);
  const [parseDuration, setParseDuration] = useState<number>(0);
  const incrementalParserRef = useRef<IncrementalParser | null>(null);
  const pendingEditsRef = useRef<{ editOffset: number; removedLength: number; insertedText: string }[]>([]);
  const latestCSTRef = useRef<any>(null);

  const shiftAstAndStateOffsets = (editOffset: number, removedLength: number, delta: number) => {
    const shiftRedNode = (node: any) => {
      if (!node || typeof node !== 'object') return;
      
      if (typeof node.offset === 'number') {
        if (node.offset >= editOffset + removedLength) {
          node.offset += delta;
        } else if (node.offset >= editOffset) {
          node.offset += delta;
        }
      }

      if (node._valueCache !== undefined && Array.isArray(node._valueCache)) {
        const len = node._valueCache.length;
        for (let i = 0; i < len; i++) {
          shiftRedNode(node._valueCache[i]);
        }
      }
    };

    // Shift AST / Parse Results
    if (parseResult) shiftRedNode(parseResult);
    if (latestCSTRef.current) shiftRedNode(latestCSTRef.current);
  };

  // Debounced input states to reduce keystroke latency
  const [debouncedGrammarCode, setDebouncedGrammarCode] = useState<string>(grammarCode);



  useEffect(() => {
    const handler = setTimeout(() => {
      setDebouncedGrammarCode(grammarCode);
    }, 250); // 250ms debounce for grammar definition
    return () => clearTimeout(handler);
  }, [grammarCode]);

  // Layout states for adjustable and collapsible panels
  const [designerEditorWidth, setDesignerEditorWidth] = useState(500);
  const [designerEditorCollapsed, setDesignerEditorCollapsed] = useState(false);
  
  
  
  
  // Visual logic flow layout and selection states
  const [selectedElementId, setSelectedElementId] = useState<string | null>(null);
  const [explorationHistory, setExplorationHistory] = useState<string[]>([]);
  const [visualFlowCollapsed, setVisualFlowCollapsed] = useState(false);
  const [ruleSearch, setRuleSearch] = useState("");

  const selectElementWithHistory = (id: string | null) => {
    if (id === selectedElementId) return;
    if (selectedElementId) {
      setExplorationHistory(prev => [...prev, selectedElementId]);
    }
    setSelectedElementId(id);
  };

  const goBackHistory = () => {
    if (explorationHistory.length === 0) return;
    const previous = explorationHistory[explorationHistory.length - 1];
    setExplorationHistory(prev => prev.slice(0, -1));
    setSelectedElementId(previous);
  };

  useEffect(() => {
    setExplorationHistory([]);
  }, [debouncedGrammarCode]);

  // Visual CST node hover and click selection states
  const [selectedCstNode, setSelectedCstNode] = useState<any | null>(null);
  const [hoveredCstNode, setHoveredCstNode] = useState<any | null>(null);

  // Resize handler for Designer panel
  const startDesignerResize = (e: React.MouseEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const startWidth = designerEditorWidth;

    const doDrag = (moveEvent: MouseEvent) => {
      const deltaX = moveEvent.clientX - startX;
      const newWidth = startWidth + deltaX;
      
      if (newWidth < 180) {
        setDesignerEditorCollapsed(true);
        setDesignerEditorWidth(250); // Reset size for clean re-expansion
      } else {
        const constrainedWidth = Math.min(window.innerWidth * 0.75, newWidth);
        setDesignerEditorCollapsed(false);
        setDesignerEditorWidth(constrainedWidth);
      }
    };

    const stopDrag = () => {
      document.removeEventListener('mousemove', doDrag);
      document.removeEventListener('mouseup', stopDrag);
    };

    document.addEventListener('mousemove', doDrag);
    document.addEventListener('mouseup', stopDrag);
  };

  // File-based project state: the file this project came from (if any), the
  // recent files list (Tauri only) and whether there are unsaved changes.
  const [fileTarget, setFileTarget] = useState<FileTarget | null>(null);
  const [recentFiles, setRecentFiles] = useState<string[]>([]);
  const [showOpenMenu, setShowOpenMenu] = useState(false);
  const [dirty, setDirty] = useState(false);
  // Signature of the last opened/saved state; null means "adopt the next one".
  const savedSignature = useRef<string | null>(null);

  useEffect(() => {
    loadRecentFiles().then(setRecentFiles);
  }, []);

  const projectSignature = `${projectName}\u0000${grammarCode}\u0000${testInput}`;

  useEffect(() => {
    if (savedSignature.current === null) {
      savedSignature.current = projectSignature;
      return;
    }
    setDirty(projectSignature !== savedSignature.current);
  }, [projectSignature]);

  const confirmDiscard = () => !dirty || confirm("You have unsaved changes. Discard them?");

  const applyProjectContent = (content: string, target: FileTarget | null) => {
    try {
      const project = JSON.parse(content);
      if (typeof project.grammar !== 'string') {
        throw new Error("Invalid project file: missing 'grammar' text.");
      }
      setGrammarCode(project.grammar);
      setTestInput(typeof project.input === 'string' ? project.input : "");
      setProjectName(
        typeof project.name === 'string' && project.name
          ? project.name
          : (target?.name ?? "Untitled Project").replace(/\.(syntax\.)?json$/i, '')
      );
      setFileTarget(target);
      savedSignature.current = null;
      setDirty(false);
    } catch (err) {
      console.error("Failed to parse project file.", err);
      alert("Failed to load project: " + (err as Error).message);
    }
  };

  const openProject = async () => {
    if (!confirmDiscard()) return;
    setShowOpenMenu(false);
    try {
      const opened = await openProjectFile();
      if (!opened) return;
      applyProjectContent(opened.content, opened);
      if (opened.path) setRecentFiles(await pushRecentFile(opened.path));
    } catch (e) {
      console.error("Open failed", e);
      alert("Failed to open project: " + (e as Error).message);
    }
  };

  const openRecentProject = async (path: string) => {
    if (!confirmDiscard()) return;
    setShowOpenMenu(false);
    const opened = await readProjectFile(path);
    if (!opened) {
      alert(`Could not read ${path}. It may have been moved or deleted.`);
      return;
    }
    applyProjectContent(opened.content, opened);
    setRecentFiles(await pushRecentFile(path));
  };

  const saveProject = async (saveAs: boolean = false) => {
    try {
      const content = JSON.stringify({ name: projectName, grammar: grammarCode, input: testInput, updatedAt: Date.now() }, null, 2);
      const target = await saveProjectFile(saveAs ? null : fileTarget, `${projectName.replace(/[^a-zA-Z0-9_-]+/g, '_')}.syntax.json`, content);
      if (!target) return;
      setFileTarget(target);
      savedSignature.current = projectSignature;
      setDirty(false);
      if (target.path) setRecentFiles(await pushRecentFile(target.path));
    } catch (e) {
      console.error("Save failed", e);
      alert("Failed to save project: " + (e as Error).message);
    }
  };

  const loadExample = (example: ExampleGrammar) => {
    if (!confirmDiscard()) return;
    setShowOpenMenu(false);
    setGrammarCode(example.grammar);
    setTestInput(example.input);
    setProjectName(example.name);
    setFileTarget(null);
    savedSignature.current = null;
    setDirty(false);
  };

  const newProject = () => {
    if (!confirmDiscard()) return;
    setGrammarCode("");
    setTestInput("");
    setProjectName("Untitled Project");
    setFileTarget(null);
    savedSignature.current = null;
    setDirty(false);
  };

  // Conventional editor shortcuts: Ctrl+S, Ctrl+Shift+S (Save As), Ctrl+O, Ctrl+N.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey)) return;
      const key = e.key.toLowerCase();
      if (key === 's') { e.preventDefault(); saveProject(e.shiftKey); }
      else if (key === 'o') { e.preventDefault(); openProject(); }
      else if (key === 'n') { e.preventDefault(); newProject(); }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  });

  // Sync Code -> Engine
  useEffect(() => {
    try {
      // Clear previous error
      setCodeError(null);
      
      // Syntactically validate code before execution with acorn to pinpoint the exact line & column
      try {
        acorn.parse(debouncedGrammarCode, { ecmaVersion: 'latest', sourceType: 'module' });
      } catch (acornErr: any) {
        if (acornErr.loc) {
          // Remove raw (1:12) trailing parenthesis from acorn error message, if present
          const cleanMsg = acornErr.message ? acornErr.message.replace(/\s*\(\d+:\d+\)\s*$/, '') : "Syntax Error";
          throw new SyntaxError(`${cleanMsg} (Line ${acornErr.loc.line}, Col ${acornErr.loc.column + 1})`);
        }
        throw acornErr;
      }

      // Reset SyntaxElement static states to avoid leaking previous grammar definitions or default trivias
      SyntaxElement.Reset();
      // Execute the grammar code
      // We provide SyntaxElement and the Sort helper to the execution context
      const codeToRun = `(function(SyntaxElement, Sort, Token, DefaultLeadingTrivia, DefaultTrailingTrivia, LiteralMatch, Element, InlinedElement, Regex) {
        ${debouncedGrammarCode}
        return typeof root !== 'undefined' ? root : null;
      })\n//# sourceURL=grammar-code.js`;
      
      const executionFunc = eval(codeToRun);
      // Not named `root`: the grammar's own `root` binding would shadow it,
      // but an empty grammar would leave the eval looking at this variable in
      // its temporal dead zone (typeof throws before initialization).
      const parsedRoot = executionFunc(SyntaxElement, Sort, Token, DefaultLeadingTrivia, DefaultTrailingTrivia, LiteralMatch, Element, InlinedElement, Regex);
      if (parsedRoot instanceof SyntaxElement) {
        parsedRoot.autoInjectLoopBoundaries();
        setRootElement(parsedRoot);
        setHierarchy(parsedRoot.getHierarchy());
      } else {
        setCodeError("Variable 'root' (SyntaxElement) not found in code.");
      }
    } catch (err: any) {
      console.error("Syntax/Runtime error inside grammar:", err);
      
      let errorMsg = err.message || String(err);
      const stack = err.stack || "";
      
      // Try to find "grammar-code.js:LINE:COL" or similar inside the stack trace
      const match = stack.match(/grammar-code\.js:(\d+)(?::(\d+))?/);
      if (match) {
        const rawLine = parseInt(match[1], 10);
        const col = match[2] ? parseInt(match[2], 10) : null;
        
        // We have 1 wrapper line in codeToRun before user's code, so subtract 1
        const userLine = rawLine - 1;
        if (userLine >= 1) {
          if (col !== null) {
            errorMsg = `${errorMsg} (Line ${userLine}, Col ${col})`;
          } else {
            errorMsg = `${errorMsg} (Line ${userLine})`;
          }
        }
      } else if (err.lineNumber !== undefined) {
        const userLine = err.lineNumber - 1;
        if (userLine >= 1) {
          if (err.columnNumber !== undefined) {
            errorMsg = `${errorMsg} (Line ${userLine}, Col ${err.columnNumber})`;
          } else {
            errorMsg = `${errorMsg} (Line ${userLine})`;
          }
        }
      }

      setCodeError(errorMsg);
      setRootElement(null);
      setHierarchy(null);
    }
  }, [debouncedGrammarCode]);

  // Recursively extract all unique defined elements from the grammar hierarchy
  const allElements = useMemo(() => {
    if (!hierarchy) return [];
    const elementsMap = new Map<string, any>();
    
    const visit = (node: any) => {
      if (!node || typeof node !== 'object') return;

      // Handle arrays
      if (Array.isArray(node)) {
        node.forEach(item => visit(item));
        return;
      }

      // Handle TokenMarkers
      if (node.__isTokenMarker && node.pattern) {
        visit(node.pattern);
        return;
      }

      // Handle separatedBy structures
      if (node.item !== undefined || node.separator !== undefined) {
        visit(node.item);
        visit(node.separator);
        return;
      }

      if (node.id && node.name && !node.isLoop && !node.isInlineElement) {
        if (!elementsMap.has(node.id)) {
          elementsMap.set(node.id, node);
          node.rules?.forEach((rule: any) => {
            visit(rule.value);
          });
        }
      } else if (node.isInlineElement || node.isLoop) {
        node.rules?.forEach((rule: any) => {
          visit(rule.value);
        });
      }
    };
    
    visit(hierarchy);
    return Array.from(elementsMap.values());
  }, [hierarchy]);

  const activeGrammarElement = useMemo(() => {
    if (!hierarchy) return null;
    const targetId = selectedElementId || hierarchy.id;
    return allElements.find((e: any) => e.id === targetId) || hierarchy;
  }, [allElements, hierarchy, selectedElementId]);

  const activeElementRelations = useMemo(() => {
    if (!activeGrammarElement || allElements.length === 0) return { references: [], referencedBy: [] };
    
    const elementId = activeGrammarElement.id;
    const referencesMap = new Map<string, any>();
    const referencedByMap = new Map<string, any>();
    
    // Find references of the active element
    activeGrammarElement.rules?.forEach((r: any) => {
      const checkVal = (v: any) => {
        if (!v) return;
        if (v.id && v.name && v.id !== elementId) {
          referencesMap.set(v.id, v);
        }
      };
      
      if (r.type === 'choice' && Array.isArray(r.value)) {
        r.value.forEach(checkVal);
      } else {
        checkVal(r.value);
      }
    });

    // Find who references the active element
    allElements.forEach((el: any) => {
      if (el.id === elementId) return;
      el.rules?.forEach((r: any) => {
        const checkVal = (v: any) => {
          if (!v) return;
          if (v.id === elementId) {
            referencedByMap.set(el.id, el);
          }
        };
        
        if (r.type === 'choice' && Array.isArray(r.value)) {
          r.value.forEach(checkVal);
        } else {
          checkVal(r.value);
        }
      });
    });

    return {
      references: Array.from(referencesMap.values()),
      referencedBy: Array.from(referencedByMap.values())
    };
  }, [activeGrammarElement, allElements]);

  // Sync Input -> CST with optional Incremental Parsing telemetry
  useEffect(() => {
    if (!incrementalParserRef.current) {
      incrementalParserRef.current = new IncrementalParser(new ParserOptions(incrementalMode));
    } else {
      incrementalParserRef.current.options.mode = incrementalMode;
      // Memo semantics differ per mode (Convergence clears it, None bypasses
      // it), so a memo carried across a mode switch is out of sync.
      incrementalParserRef.current.clear();
    }
  }, [incrementalMode, errorRecoveryEnabled]);

  useEffect(() => {
    if (incrementalParserRef.current) {
      incrementalParserRef.current.clear();
    }
    pendingEditsRef.current = [];
    setTerminalLiterals(rootElement ? rootElement.getTerminalLiterals() : []);
  }, [rootElement]);

  useEffect(() => {
    // Parsing the test input is only useful when its panel is visible; while the
    // designer tab is open, grammar edits would otherwise trigger a full parse.
    // activeTab stays in the deps, so entering the playground parses then.
    if (activeTab !== 'playground') return;

    if (rootElement && parserEngine === 'glr') {
      // GLR: build (once per grammar) the LALR table and incremental driver.
      const startTime = performance.now();
      let entry = glrCacheRef.current;
      if (!entry || entry.root !== rootElement) {
        const grammar = new LrGrammar(rootElement);
        const table = buildLrTable(grammar);
        entry = { root: rootElement, grammar, table, incremental: new IncrementalLrParser(grammar, table) };
        glrCacheRef.current = entry;
      }
      const res = entry.incremental.parse(debouncedTestInput);
      const durationMs = performance.now() - startTime;
      const stats = entry.incremental.lastStats;
      const reusedSubtrees = stats?.reusedSubtrees ?? res.reusedSubtrees ?? 0;
      setParseDuration(durationMs);
      setLastConverged(!!stats?.reused || reusedSubtrees > 0);
      setRecoveredErrors((res.errors ?? []).map(e => ({
        offset: e.offset, recoveredOffset: e.recoveredOffset, message: e.message, ruleId: 0,
      })) as any);
      setCacheStats({
        hits: reusedSubtrees,
        misses: res.forks ?? 0,
        size: entry.table.stateCount,
      });
      setExpectedRulesByOffset({});
      setExpectedRules([]);
      if (cstViewMode === 'performance' && res.node) {
        const totalWidth = Math.max(1, res.node.width);
        let nextProfId = 1;
        const toProfileNode = (node: ProtoNode, offset: number): any => {
          const childNodes: any[] = [];
          let cursor = offset;
          let childWidthSum = 0;
          for (const ch of node.children) {
            childNodes.push(toProfileNode(ch, cursor));
            cursor += ch.width;
            childWidthSum += ch.width;
          }
          const duration = (node.width / totalWidth) * durationMs;
          const selfTime = (Math.max(0, node.width - childWidthSum) / totalWidth) * durationMs;
          return {
            name: node.type,
            id: node.ntId ?? nextProfId++,
            offset,
            duration,
            selfTime,
            cacheHit: !!stats?.reused,
            children: childNodes,
          };
        };
        setProfileRoot(toProfileNode(res.node, 0));
      } else if (cstViewMode !== 'performance') {
        setProfileRoot(null);
      }
      if (res.ok && res.node) {
        const greenRoot = protoToGreenNode(res.node);
        setParseError(null);
        setParseResult(greenRoot);
        latestCSTRef.current = greenRoot;
      } else {
        setParseError({ message: res.error ?? 'Parsing failed', offset: res.offset });
        setParseResult(null);
        latestCSTRef.current = null;
      }
      return;
    }

    if (rootElement) {
      const startTime = performance.now();
      const isPerformanceActive = cstViewMode === 'performance';
      const context: any = { 
        maxOffset: -1, 
        maxError: null, 
        expectedPaths: [], 
        expectedRules: [],
        recoveredErrors: [],
        cacheHits: 0,
        cacheMisses: 0,
        profile: isPerformanceActive,
        profileStack: isPerformanceActive ? [] : undefined,
        disableErrorRecovery: !errorRecoveryEnabled
      };

      if (!incrementalParserRef.current) {
        incrementalParserRef.current = new IncrementalParser(new ParserOptions(incrementalMode));
      } else {
        incrementalParserRef.current.options.mode = incrementalMode;
      }
      const edits = [...pendingEditsRef.current];
      pendingEditsRef.current = [];
      const result: any = incrementalParserRef.current.parse(rootElement, debouncedTestInput, context, edits);

      const endTime = performance.now();
      setParseDuration(endTime - startTime);
      setLastConverged(incrementalParserRef.current.lastParseConverged);
      setRecoveredErrors(context.recoveredErrors || []);
      setProfileRoot(context.profileRoot || null);

      const memoTable = incrementalParserRef.current?.getMemoTable();
      setCacheStats({
        hits: context.cacheHits || 0,
        misses: context.cacheMisses || 0,
        size: memoTable ? memoTable.size : 0
      });

      setExpectedRulesByOffset(context.expectedRulesByOffset || {});

      if (result && !result.error) {
        setParseError(null);
        setExpectedRules([]);
        setParseResult(result.ast);
        latestCSTRef.current = result.ast;
      } else {
        const error = context.maxError || result;
        if (error) {
          const combinedMsg = context.expectedPaths.length > 0 
            ? Array.from(new Set(context.expectedPaths)).join(" OR ")
            : error.error || "Parsing failed";
          
          setParseError({ 
            message: combinedMsg, 
            ruleId: error.ruleId,
            offset: error.newOffset 
          });
          setExpectedRules(context.expectedRules || []);
          setParseResult(null);
        }
      }
    } else {
      setParseResult(null);
      setParseError(null);
      setExpectedRules([]);
      setExpectedRulesByOffset({});
      setRecoveredErrors([]);
      setCacheStats(null);
    }
  }, [debouncedTestInput, rootElement, incrementalMode, errorRecoveryEnabled, activeTab, cstViewMode, parserEngine]);

  const getLineAndCol = (text: string, offset: number) => {
    const lines = text.slice(0, Math.min(text.length, offset)).split("\n");
    return { line: lines.length, col: lines[lines.length - 1].length + 1 };
  };

  const openCodegen = () => {
    if (!rootElement) return;
    setShowCodegenModal(true);
  };

  return (
    <div className="h-full min-h-0 bg-slate-950 text-slate-200 flex flex-col font-sans overflow-hidden relative">
      {/* Mesh Gradient Background Layers */}
      <div className="absolute inset-0 z-0 opacity-40 pointer-events-none">
        <div className="absolute top-[-10%] left-[-10%] w-[50%] h-[50%] bg-indigo-600 blur-[120px] rounded-full"></div>
        <div className="absolute bottom-[-10%] right-[-10%] w-[50%] h-[50%] bg-sky-600 blur-[120px] rounded-full"></div>
        <div className="absolute top-[20%] right-[10%] w-[30%] h-[30%] bg-emerald-600 blur-[100px] rounded-full"></div>
      </div>

      {/* Header */}
      <header className="relative z-30 h-16 border-b border-white/10 backdrop-blur-md bg-white/5 px-6 flex items-center justify-between shrink-0">
        <div className="flex items-center gap-4">
          <div className="flex items-center gap-3">
            <div className="w-8 h-8 bg-indigo-500 rounded-lg flex items-center justify-center shadow-lg shadow-indigo-500/20">
              <SyntaxEngineLogo className="text-white w-5 h-5" />
            </div>
            <div className="flex flex-col">
              <h1 className="text-lg font-semibold tracking-tight text-white uppercase italic leading-none">
                Syntax<span className="text-indigo-400 font-light">//Engine</span>
              </h1>
              <span className="font-mono text-[9px] text-slate-500/80 leading-none mt-1">
                v1.0.4-LATEST
              </span>
            </div>
          </div>
        </div>
        
        <div className="flex items-center gap-3">
          <div className="flex bg-white/5 rounded-lg border border-white/10 p-1">
            <button 
              onClick={() => setActiveTab('designer')}
              className={cn(
                "px-4 py-1 text-[10px] font-bold transition-all rounded",
                activeTab === 'designer' ? "bg-white/10 text-white shadow-sm" : "text-slate-400 hover:text-white"
              )}
            >
              DESIGNER
            </button>
            <button 
              onClick={() => setActiveTab('playground')}
              className={cn(
                "px-4 py-1 text-[10px] font-bold transition-all rounded",
                activeTab === 'playground' ? "bg-white/10 text-white shadow-sm" : "text-slate-400 hover:text-white"
              )}
            >
              PLAYGROUND
            </button>
            <button 
              onClick={() => setActiveTab('assistant')}
              className={cn(
                "px-4 py-1 text-[10px] font-bold transition-all rounded",
                activeTab === 'assistant' ? "bg-white/10 text-white shadow-sm" : "text-slate-400 hover:text-white"
              )}
            >
              ASSISTANT
            </button>
          </div>

          <div className="flex bg-white/5 rounded-lg border border-white/10 p-1">
            <button 
              onClick={newProject}
              className="px-2 py-1 text-slate-400 hover:text-white transition-colors flex items-center gap-1.5"
              title="New Project (Ctrl+N)"
            >
              <Plus className="w-3.5 h-3.5" />
            </button>
            <div className="relative border-l border-white/10">
              <button 
                onClick={() => setShowOpenMenu(v => !v)}
                className="px-2 py-1 text-slate-400 hover:text-white transition-colors flex items-center gap-1.5"
                title="Open Project (Ctrl+O)"
              >
                <FolderOpen className="w-3.5 h-3.5" />
              </button>
              {showOpenMenu && (
                <>
                  <div className="fixed inset-0 z-40" onClick={() => setShowOpenMenu(false)} />
                  <div className="absolute top-full left-0 mt-2 w-72 bg-slate-900 border border-white/10 rounded-xl shadow-2xl p-2 z-50">
                    <button
                      onClick={openProject}
                      className="w-full text-left px-2 py-1.5 rounded-lg hover:bg-white/5 text-[11px] text-slate-200 font-bold transition-colors flex items-center gap-2"
                    >
                      <FolderOpen className="w-3.5 h-3.5 text-indigo-400" /> Open File...
                    </button>
                    <div className="text-[9px] font-extrabold uppercase tracking-widest text-slate-500 px-2 py-1 mt-1 pt-2 border-t border-white/5 font-mono">Recent Files</div>
                    {recentFiles.length === 0 ? (
                      <div className="px-2 py-1.5 text-[11px] text-slate-600">No recent files</div>
                    ) : (
                      recentFiles.map(p => (
                        <button
                          key={p}
                          onClick={() => openRecentProject(p)}
                          title={p}
                          className="w-full text-left px-2 py-1.5 rounded-lg hover:bg-white/5 text-[11px] text-slate-300 truncate transition-colors"
                        >
                          {fileLabel(p)}
                        </button>
                      ))
                    )}
                    {EXAMPLE_GRAMMARS.length > 0 && (
                      <>
                        <div className="text-[9px] font-extrabold uppercase tracking-widest text-slate-500 px-2 py-1 mt-1 pt-2 border-t border-white/5 font-mono">Example Grammars</div>
                        {EXAMPLE_GRAMMARS.map(example => (
                          <button
                            key={example.id}
                            onClick={() => loadExample(example)}
                            title={example.description}
                            className="w-full text-left px-2 py-1.5 rounded-lg hover:bg-white/5 text-[11px] text-slate-300 truncate transition-colors"
                          >
                            {example.name}
                          </button>
                        ))}
                      </>
                    )}
                  </div>
                </>
              )}
            </div>
            <button 
              onClick={() => saveProject(false)}
              className="px-2 py-1 text-slate-400 hover:text-white transition-colors flex items-center gap-1.5 border-l border-white/10"
              title="Save (Ctrl+S)"
            >
              <Save className="w-3.5 h-3.5" />
            </button>
            <button 
              onClick={() => saveProject(true)}
              className="px-2 py-1 text-slate-400 hover:text-white transition-colors flex items-center gap-1.5 border-l border-white/10"
              title="Save As (Ctrl+Shift+S)"
            >
              <SaveAll className="w-3.5 h-3.5" />
            </button>
            <button 
              onClick={() => setShowCheckpoints(true)}
              className="px-2 py-1 text-slate-400 hover:text-white transition-colors flex items-center gap-1.5 border-l border-white/10"
              title="Checkpoints (diff and restore)"
            >
              <History className="w-3.5 h-3.5" />
            </button>
          </div>

          <button 
            onClick={openCodegen}
            disabled={!rootElement}
            title={rootElement ? "Generate code for any target" : "Define a valid grammar first"}
            className={cn(
              "flex items-center gap-2 px-4 py-1.5 text-sm font-semibold rounded-lg shadow-lg transition-colors",
              rootElement
                ? "bg-indigo-500 hover:bg-indigo-400 text-white shadow-indigo-500/30"
                : "bg-white/5 text-slate-500 border border-white/10 cursor-not-allowed shadow-none"
            )}
          >
            <Code2 className="w-4 h-4" />
            Generate Code
          </button>
        </div>
      </header>

      <main className="relative z-10 flex-1 min-h-0 flex overflow-hidden">
        <KeepAlive active={activeTab === 'designer'}>
              {/* Pillar 1: Code Editor */}
              {!designerEditorCollapsed ? (
                <aside 
                  style={visualFlowCollapsed ? undefined : { width: `${designerEditorWidth}px` }}
                  className={cn(
                    "border-r border-white/10 bg-black/20 backdrop-blur-lg flex flex-col overflow-hidden",
                    visualFlowCollapsed ? "flex-1" : "shrink-0"
                  )}
                >
                  <div className="flex items-center justify-between p-3 border-b border-white/5 shrink-0 bg-[#0e0e11]/85 gap-4">
                    <div className="flex items-center gap-2">
                      <button
                        onClick={() => setDesignerEditorCollapsed(true)}
                        className="p-1 hover:bg-white/10 rounded-md text-slate-400 hover:text-white transition-colors cursor-pointer mr-1"
                        title="Collapse Editor"
                      >
                        <PanelLeftClose className="w-4 h-4 text-indigo-400" />
                      </button>
                      <Terminal className="w-3.5 h-3.5 text-indigo-400" />
                      <span className="text-[10px] font-bold text-slate-200 uppercase tracking-widest">{projectName}</span>
                      {dirty && (
                        <span className="w-1.5 h-1.5 rounded-full bg-amber-400" title="Unsaved changes" />
                      )}
                      
                      {designerEditorTab === 'grammar' && codeError && (
                        <div className="flex items-center gap-1.5 text-rose-400 text-[10px] font-bold animate-pulse ml-2 border border-rose-500/20 bg-rose-500/5 px-2 py-0.5 rounded-full">
                          <AlertCircle className="w-3 h-3" /> Grammar Error
                        </div>
                      )}
                    </div>

                    {/* Sub Tab Selection bar inline */}
                    <div className="flex items-center bg-slate-900/60 p-1 gap-1 rounded-xl border border-white/5 shrink-0">
                      <button
                        onClick={() => setDesignerEditorTab('grammar')}
                        className={cn(
                          "flex items-center gap-1.5 px-3 py-1.5 text-[9px] uppercase tracking-wider font-extrabold rounded-lg border transition-all cursor-pointer shadow-sm",
                          designerEditorTab === 'grammar'
                            ? "bg-indigo-600/15 border-indigo-500/30 text-indigo-300"
                            : "bg-transparent border-transparent text-slate-400 hover:text-slate-300 hover:bg-white/[0.02]"
                        )}
                      >
                        <FileCode className="w-3.5 h-3.5 text-indigo-400" /> Grammar Rules
                      </button>
                      <button
                        id="diag-console-tab-btn"
                        onClick={() => setDesignerEditorTab('console')}
                        className={cn(
                          "flex items-center gap-1.5 px-3 py-1.5 text-[9px] uppercase tracking-wider font-extrabold rounded-lg border transition-all cursor-pointer shadow-sm relative",
                          designerEditorTab === 'console'
                            ? "bg-indigo-600/15 border-indigo-500/30 text-indigo-300"
                            : "bg-transparent border-transparent text-slate-400 hover:text-slate-300 hover:bg-white/[0.02]"
                        )}
                      >
                        <Terminal className="w-3.5 h-3.5 text-indigo-400" /> Console
                        {grammarDiagnostics.length > 0 && (
                          <div className="absolute -top-1 -right-1 flex gap-0.5 pointer-events-none">
                            {errorsCount > 0 && (
                              <span className="flex h-3.5 min-w-[14px] px-1 items-center justify-center rounded-full text-[8px] font-extrabold text-white shadow-md bg-rose-500 border border-slate-900 leading-none">
                                {errorsCount}
                              </span>
                            )}
                            {warningsCount > 0 && (
                              <span className="flex h-3.5 min-w-[14px] px-1 items-center justify-center rounded-full text-[8px] font-extrabold text-white shadow-md bg-amber-500 border border-slate-900 leading-none">
                                {warningsCount}
                              </span>
                            )}
                            {infosCount > 0 && (
                              <span className="flex h-3.5 min-w-[14px] px-1 items-center justify-center rounded-full text-[8px] font-extrabold text-white shadow-md bg-indigo-500 border border-slate-900 leading-none">
                                {infosCount}
                              </span>
                            )}
                          </div>
                        )}
                      </button>
                      <button
                        onClick={() => setDesignerEditorTab('guide')}
                        className={cn(
                          "flex items-center gap-1.5 px-3 py-1.5 text-[9px] uppercase tracking-wider font-extrabold rounded-lg border transition-all cursor-pointer shadow-sm",
                          designerEditorTab === 'guide'
                            ? "bg-indigo-600/15 border-indigo-500/30 text-indigo-300"
                            : "bg-transparent border-transparent text-slate-400 hover:text-slate-300 hover:bg-white/[0.02]"
                        )}
                      >
                        <BookOpen className="w-3.5 h-3.5 text-indigo-400" /> Guide
                      </button>
                    </div>
                  </div>
                  <div className="flex-1 min-h-0 min-w-0 overflow-hidden flex flex-col bg-[#1a1a1a]/55 relative">
                    <KeepAlive active={designerEditorTab === 'guide'}>
                      <SkillGuide />
                    </KeepAlive>
                    <KeepAlive active={designerEditorTab === 'console'}>
                      <div className="p-4 flex flex-col gap-4 h-full w-full overflow-auto custom-scrollbar bg-[#1e1e24] text-slate-200">
                        <div className="flex items-center justify-between border-b border-white/5 pb-3">
                          <div className="flex items-center gap-2">
                            <Terminal className="w-4 h-4 text-indigo-400" />
                            <span className="text-xs font-bold text-slate-200 tracking-wider uppercase font-sans">
                              Grammar Diagnostics Console
                            </span>
                          </div>
                          <div className="flex gap-1.5">
                            {errorsCount > 0 && (
                              <span className="text-[9px] bg-rose-500/10 text-rose-300 px-2 py-0.5 rounded border border-rose-500/20 uppercase tracking-widest font-extrabold">
                                {errorsCount} Error{errorsCount !== 1 ? 's' : ''}
                              </span>
                            )}
                            {warningsCount > 0 && (
                              <span className="text-[9px] bg-amber-500/10 text-amber-300 px-2 py-0.5 rounded border border-amber-500/20 uppercase tracking-widest font-extrabold">
                                {warningsCount} Warning{warningsCount !== 1 ? 's' : ''}
                              </span>
                            )}
                            {infosCount > 0 && (
                              <span className="text-[9px] bg-indigo-500/10 text-indigo-300 px-2 py-0.5 rounded border border-indigo-500/20 uppercase tracking-widest font-extrabold">
                                {infosCount} Info{infosCount !== 1 ? 's' : ''}
                              </span>
                            )}
                            {grammarDiagnostics.length === 0 && (
                              <span className="text-[9px] bg-emerald-500/10 text-emerald-300 px-2 py-0.5 rounded border border-emerald-500/20 uppercase tracking-widest font-extrabold">
                                Pristine
                              </span>
                            )}
                          </div>
                        </div>

                        {grammarDiagnostics.length === 0 ? (
                          <div className="flex flex-col items-center justify-center py-12 px-4 border border-emerald-500/10 bg-emerald-500/5 rounded-xl text-center">
                            <div className="w-12 h-12 bg-emerald-500/10 border border-emerald-500/20 text-emerald-400 rounded-full flex items-center justify-center mb-3 shadow-lg shadow-emerald-500/5">
                              <CheckCircle2 className="w-6 h-6 animate-pulse" />
                            </div>
                            <h4 className="text-sm font-bold text-emerald-300 mb-1">Grammar is Pristine!</h4>
                            <p className="text-xs text-slate-400 max-w-xs leading-relaxed">
                              No shadowing, left recursions, empty elements, or scope mismatched diagnostics were detected. Your compiler blueprint is fully optimized!
                            </p>
                          </div>
                        ) : (
                          <div className="flex flex-col gap-3 pb-8">
                            {grammarDiagnostics.map((diag, index) => {
                              const isError = diag.type === 'error';
                              const isWarning = diag.type === 'warning';
                              return (
                                <div 
                                  key={index} 
                                  className={cn(
                                    "p-4 border rounded-xl flex flex-col gap-2.5 transition-all relative overflow-hidden backdrop-blur-md",
                                    isError 
                                      ? "bg-rose-500/5 border-rose-500/20 hover:border-rose-500/35 shadow-sm" 
                                      : isWarning 
                                      ? "bg-amber-500/5 border-amber-500/20 hover:border-amber-500/35 shadow-sm" 
                                      : "bg-blue-500/5 border-blue-500/20 hover:border-blue-500/35 shadow-sm"
                                  )}
                                >
                                  <div className="flex items-center justify-between gap-2 shrink-0">
                                    <div className="flex items-center gap-2">
                                      <span className={cn(
                                        "px-2 py-0.5 rounded text-[8px] font-extrabold uppercase tracking-widest border",
                                        isError 
                                          ? "bg-rose-500/25 text-rose-300 border-rose-500/40" 
                                          : isWarning 
                                          ? "bg-amber-500/25 text-amber-300 border-amber-500/40" 
                                          : "bg-blue-500/25 text-blue-300 border-blue-500/40"
                                      )}>
                                        {diag.type}
                                      </span>
                                      <span className="font-mono text-[9px] text-indigo-300 bg-indigo-500/10 px-1.5 py-0.5 rounded border border-indigo-500/20 uppercase tracking-wider font-extrabold">
                                        node: {diag.nodeName}
                                      </span>
                                    </div>
                                  </div>

                                  <p className="text-xs text-slate-200 leading-relaxed font-sans">
                                    {diag.message}
                                  </p>

                                  <div className={cn(
                                    "p-3 rounded-lg text-xs leading-relaxed font-sans border flex flex-col gap-1",
                                    isError
                                      ? "bg-rose-500/10 border-rose-500/10 text-rose-200"
                                      : isWarning
                                      ? "bg-amber-500/10 border-amber-500/10 text-amber-200"
                                      : "bg-blue-500/10 border-blue-500/10 text-blue-200"
                                  )}>
                                    <span className="font-extrabold uppercase tracking-wider text-[8px] opacity-80">
                                      Recommendation / Fix:
                                    </span>
                                    <span>
                                      {diag.suggestion}
                                    </span>
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    </KeepAlive>
                    <KeepAlive active={designerEditorTab === 'grammar'}>
                      <div className="flex-1 min-h-0 min-w-0 flex divide-x divide-white/5 relative items-stretch">
                        <div className="flex-1 min-h-0 min-w-0 overflow-auto custom-scrollbar relative flex flex-row grammar-editor-container">
                          <GrammarCodeMirror
                            editorRef={grammarEditorRef}
                            value={grammarCode}
                            onChange={code => setGrammarCode(code)}
                            isGrammarTab={designerEditorTab === 'grammar'}
                            diagnostics={grammarDiagnostics}
                            codeError={codeError}
                            className="h-full min-w-0"
                          />
                        </div>
                      </div>
                    </KeepAlive>
                  </div>

                  {designerEditorTab === 'grammar' && codeError && (
                    <div className="p-4 bg-rose-500/10 border-t border-rose-500/20 text-rose-300 text-xs font-mono">
                      <p className="font-bold opacity-70 mb-1">GRAMMAR_RUNTIME_ERROR:</p>
                      {codeError}
                    </div>
                  )}

                </aside>
              ) : (
                <div className="w-[42px] border-r border-white/10 bg-[#121214]/60 backdrop-blur-lg flex flex-col items-center py-4 gap-6 shrink-0 relative z-30 select-none">
                  <button
                    onClick={() => setDesignerEditorCollapsed(false)}
                    className="w-8 h-8 rounded-lg hover:bg-white/10 flex items-center justify-center text-slate-400 hover:text-white transition-colors cursor-pointer shadow-lg"
                    title="Expand Editor"
                  >
                    <PanelLeftOpen className="w-4 h-4 text-indigo-400" />
                  </button>
                  <div className="flex-1 flex items-center justify-center">
                    <span className="rotate-90 text-[8.5px] font-black tracking-[0.25em] text-slate-500 uppercase whitespace-nowrap">
                      GRAMMAR EDITOR
                    </span>
                  </div>
                </div>
              )}

              {/* Adjust Width Handle for Designer */}
              {!designerEditorCollapsed && !visualFlowCollapsed && (
                <div
                  onMouseDown={startDesignerResize}
                  onDoubleClick={() => setDesignerEditorWidth(500)}
                  className="w-1.5 hover:w-2 bg-white/5 hover:bg-indigo-500/50 active:bg-indigo-500 cursor-col-resize select-none relative z-30 transition-all flex items-center justify-center group shrink-0"
                  title="Drag to resize, Double click to reset"
                >
                  <div className="absolute top-1/2 -translate-y-1/2 w-4 h-[32px] rounded-md bg-slate-900 border border-white/10 flex flex-col items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity pointer-events-none gap-0.5">
                    <span className="w-0.5 h-1.5 bg-white/40 rounded-full" />
                    <span className="w-0.5 h-1.5 bg-white/40 rounded-full" />
                  </div>
                </div>
              )}

              {/* Pillar 2: Rules Visualizer */}
              <VisualRulesInspector
                hierarchy={hierarchy}
                activeGrammarElement={activeGrammarElement}
                ruleViewMode={ruleViewMode}
                setRuleViewMode={setRuleViewMode}
                visualFlowCollapsed={visualFlowCollapsed}
                setVisualFlowCollapsed={setVisualFlowCollapsed}
                parseError={parseError}
                selectElementWithHistory={selectElementWithHistory}
                ruleSearch={ruleSearch}
                setRuleSearch={setRuleSearch}
                allElements={allElements}
                activeElementRelations={activeElementRelations}
                explorationHistory={explorationHistory}
                goBackHistory={goBackHistory}
                onHighlightInCode={handleHighlightInCode}
              />
        </KeepAlive>
        <KeepAlive active={activeTab === 'playground'}>
            <PlaygroundTab
              testInput={testInput}
              setTestInput={setTestInput}
              debouncedTestInput={debouncedTestInput}
              lastConverged={lastConverged}
              incrementalMode={incrementalMode}
              setIncrementalMode={setIncrementalMode}
              parserEngine={parserEngine}
              setParserEngine={setParserEngine}
              errorRecoveryEnabled={errorRecoveryEnabled}
              setErrorRecoveryEnabled={setErrorRecoveryEnabled}
              parseDuration={parseDuration}
              cacheStats={cacheStats}
              parseError={parseError}
              recoveredErrors={recoveredErrors}
              testEditorRef={testEditorRef}
              editorScrollContainerRef={editorScrollContainerRef}
              pendingEditsRef={pendingEditsRef}
              shiftAstAndStateOffsets={shiftAstAndStateOffsets}
              setCursorPosition={setCursorPosition}
              cursorPosition={cursorPosition}
              getLineAndCol={getLineAndCol}
              expectedRules={expectedRules}
              expectedRulesByOffset={expectedRulesByOffset}
              terminalLiterals={terminalLiterals}
              onInspectExpectedRule={handleInspectExpectedRule}
              cstViewMode={cstViewMode}
              setCstViewMode={setCstViewMode}
              parseResult={parseResult}
              selectedCstNode={selectedCstNode}
              setSelectedCstNode={setSelectedCstNode}
              hoveredCstNode={hoveredCstNode}
              setHoveredCstNode={setHoveredCstNode}
              scrollToNode={scrollToNode}
              queryText={queryText}
              setQueryText={setQueryText}
              copiedMap={copiedMap}
              doCopy={doCopy}
              profileRoot={profileRoot}
            />
        </KeepAlive>
        <KeepAlive active={activeTab === 'assistant'}>
              <AssistantPanel
                grammarCode={grammarCode}
                testInput={testInput}
                rootElement={rootElement}
                onApplyGrammar={applyGrammarFromAssistant}
              />
        </KeepAlive>
      </main>

      {/* Footer has been removed and vital stats moved to header */}

      {/* Code Generation Modal (all targets), loaded on demand */}
      {showCodegenModal && (
        <React.Suspense fallback={null}>
          <CodegenExportModal
            open={showCodegenModal}
            onClose={() => setShowCodegenModal(false)}
            rootElement={rootElement}
          />
        </React.Suspense>
      )}

      {/* Grammar checkpoints: diff and restore */}
      <CheckpointsModal
        open={showCheckpoints}
        onClose={() => setShowCheckpoints(false)}
        checkpoints={checkpoints}
        currentGrammar={grammarCode}
        currentInput={testInput}
        onCreate={() => pushCheckpoint('Manual checkpoint')}
        onRestore={restoreCheckpoint}
        onDelete={deleteCheckpoint}
      />
    </div>
  );
}
