import React, { useEffect, useMemo, useRef, useState } from "react";
import { Bot, User, Send, Square, Settings, Wrench, CheckCircle2, AlertCircle, ChevronDown } from "lucide-react";
import { cn } from "../lib/utils";
import { SyntaxElement } from "../lib/syntax-element";
import { createAssistantTools } from "../lib/assistantTools";
import { AssistantConfig, AssistantMessage, runAssistantTurn } from "../lib/assistant";

interface AssistantPanelProps {
  grammarCode: string;
  testInput: string;
  rootElement: SyntaxElement | null;
}

/** One rendered chat entry (tool calls are flattened for display). */
type DisplayItem =
  | { kind: 'user'; text: string }
  | { kind: 'assistant'; text: string }
  | { kind: 'tool'; name: string; args: string; result: string; ok: boolean }
  | { kind: 'error'; text: string };

const SYSTEM_PROMPT = `You are the grammar-authoring assistant inside the SyntaxEngine workbench.
You help the user design parsers with the fluent DSL of src/lib/syntax-element.ts.
Use your tools to ground every answer: get_grammar_source and get_test_input show what the user has,
get_grammar_diagnostics reports static problems, parse_test_input and get_error_diagnostics try the
grammar on the input, and read_skill returns the API guide (call it before explaining or using an API
you are not sure about). Cite concrete diagnostics and offsets. Keep answers short and actionable.`;

const DEFAULT_CONFIG: AssistantConfig = {
  baseUrl: 'http://localhost:11434/v1',
  apiKey: '',
  model: '',
};

export const AssistantPanel: React.FC<AssistantPanelProps> = ({ grammarCode, testInput, rootElement }) => {
  const [config, setConfig] = useState<AssistantConfig>(DEFAULT_CONFIG);
  const [showSettings, setShowSettings] = useState(true);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [display, setDisplay] = useState<DisplayItem[]>([]);
  const historyRef = useRef<AssistantMessage[]>([{ role: 'system', content: SYSTEM_PROMPT }]);
  const abortRef = useRef<AbortController | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);

  const tools = useMemo(() => createAssistantTools({
    getRoot: () => rootElement,
    getGrammarCode: () => grammarCode,
    getTestInput: () => testInput,
  }), [rootElement, grammarCode, testInput]);

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight });
  }, [display, busy]);

  const send = async () => {
    const text = input.trim();
    if (!text || busy) return;
    setInput('');
    setBusy(true);
    setDisplay(prev => [...prev, { kind: 'user', text }]);
    const history = [...historyRef.current, { role: 'user' as const, content: text }];
    historyRef.current = history;
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      const result = await runAssistantTurn(config, history, tools, controller.signal);
      historyRef.current = [...history, ...result.messages];
      let toolIndex = 0;
      const items: DisplayItem[] = [];
      for (const m of result.messages) {
        if (m.role === 'assistant' && m.content) {
          items.push({ kind: 'assistant', text: m.content });
        } else if (m.role === 'tool') {
          const exec = result.toolExecutions[toolIndex++];
          if (exec) items.push({ kind: 'tool', name: exec.name, args: JSON.stringify(exec.args), result: exec.result, ok: exec.ok });
        }
      }
      setDisplay(prev => [...prev, ...items]);
    } catch (e: any) {
      const aborted = controller.signal.aborted;
      setDisplay(prev => [...prev, { kind: 'error', text: aborted ? 'Stopped.' : String(e?.message ?? e) }]);
      // Drop the user turn that never got an answer, so the next send is clean.
      historyRef.current = historyRef.current.slice(0, -1);
    } finally {
      setBusy(false);
      abortRef.current = null;
    }
  };

  const stop = () => abortRef.current?.abort();

  const clear = () => {
    historyRef.current = [{ role: 'system', content: SYSTEM_PROMPT }];
    setDisplay([]);
  };

  const configField = (label: string, value: string, onChange: (v: string) => void, placeholder: string, secret = false) => (
    <label className="flex flex-col gap-1">
      <span className="text-[9px] font-extrabold uppercase tracking-widest text-slate-500 font-mono">{label}</span>
      <input
        type={secret ? 'password' : 'text'}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        className="bg-slate-950 border border-white/10 rounded-lg px-3 py-1.5 text-xs text-slate-200 font-mono focus:outline-none focus:border-indigo-500/50"
      />
    </label>
  );

  return (
    <div className="flex-1 flex flex-col overflow-hidden">
      {/* Settings */}
      <div className="border-b border-white/5 bg-black/10 px-6 py-3 shrink-0">
        <button
          onClick={() => setShowSettings(v => !v)}
          className="flex items-center gap-2 text-[10px] font-extrabold uppercase tracking-widest text-slate-400 hover:text-white transition-colors font-mono"
        >
          <Settings className="w-3.5 h-3.5" /> Assistant settings
          <ChevronDown className={cn("w-3.5 h-3.5 transition-transform", showSettings && "rotate-180")} />
        </button>
        {showSettings && (
          <div className="mt-3 grid grid-cols-1 md:grid-cols-3 gap-3 max-w-4xl">
            {configField('Endpoint (OpenAI-compatible)', config.baseUrl, v => setConfig(c => ({ ...c, baseUrl: v })), 'http://localhost:11434/v1')}
            {configField('API key', config.apiKey, v => setConfig(c => ({ ...c, apiKey: v })), 'not needed for local servers', true)}
            {configField('Model', config.model, v => setConfig(c => ({ ...c, model: v })), 'e.g. qwen2.5-coder')}
            <p className="md:col-span-3 text-[10px] text-slate-500 leading-relaxed">
              Any OpenAI-compatible <code className="text-indigo-300">/chat/completions</code> endpoint works (Ollama, LM Studio, vLLM, OpenAI...).
              The endpoint must allow browser requests (CORS). Settings are kept for this session only.
            </p>
          </div>
        )}
      </div>

      {/* Conversation */}
      <div ref={scrollRef} className="flex-1 overflow-y-auto px-6 py-5 custom-scrollbar">
        <div className="max-w-3xl mx-auto flex flex-col gap-3">
          {display.length === 0 && (
            <div className="flex flex-col items-center justify-center py-24 text-slate-600 gap-4 opacity-60">
              <Bot className="w-12 h-12" />
              <p className="text-sm font-medium">Ask about your grammar - the assistant can read it, run diagnostics and try your input.</p>
              <div className="flex flex-wrap justify-center gap-2 text-[11px]">
                {['Why does my grammar report errors?', 'Parse my input and explain the error', 'How do I write a separated list?'].map(s => (
                  <button key={s} onClick={() => setInput(s)} className="px-3 py-1 rounded-full border border-white/10 bg-white/5 hover:bg-white/10 text-slate-400 hover:text-slate-200 transition-colors">
                    {s}
                  </button>
                ))}
              </div>
            </div>
          )}
          {display.map((item, i) => {
            if (item.kind === 'user') {
              return (
                <div key={i} className="flex justify-end">
                  <div className="flex items-start gap-2 max-w-[85%]">
                    <div className="bg-indigo-500/15 border border-indigo-500/25 text-slate-100 text-xs leading-relaxed rounded-2xl rounded-tr-sm px-4 py-2.5 whitespace-pre-wrap">{item.text}</div>
                    <div className="w-6 h-6 rounded-full bg-indigo-500/20 border border-indigo-500/30 flex items-center justify-center shrink-0 mt-0.5"><User className="w-3.5 h-3.5 text-indigo-300" /></div>
                  </div>
                </div>
              );
            }
            if (item.kind === 'assistant') {
              return (
                <div key={i} className="flex items-start gap-2">
                  <div className="w-6 h-6 rounded-full bg-white/5 border border-white/10 flex items-center justify-center shrink-0 mt-0.5"><Bot className="w-3.5 h-3.5 text-emerald-400" /></div>
                  <div className="text-xs text-slate-200 leading-relaxed whitespace-pre-wrap max-w-[85%]">{item.text}</div>
                </div>
              );
            }
            if (item.kind === 'tool') {
              return (
                <div key={i} className="ml-8 max-w-[85%] rounded-xl border border-white/10 bg-white/[0.03] overflow-hidden">
                  <div className="flex items-center gap-2 px-3 py-1.5 border-b border-white/5 bg-white/[0.02]">
                    <Wrench className="w-3 h-3 text-indigo-400" />
                    <span className="text-[10px] font-mono font-bold text-slate-300">{item.name}</span>
                    <span className="text-[10px] font-mono text-slate-500 truncate">{item.args !== '{}' ? item.args : ''}</span>
                    {item.ok
                      ? <CheckCircle2 className="w-3 h-3 text-emerald-400 ml-auto shrink-0" />
                      : <AlertCircle className="w-3 h-3 text-rose-400 ml-auto shrink-0" />}
                  </div>
                  <pre className="px-3 py-2 text-[10px] leading-relaxed text-slate-400 max-h-48 overflow-y-auto custom-scrollbar whitespace-pre-wrap font-mono">{item.result}</pre>
                </div>
              );
            }
            return (
              <div key={i} className="ml-8 flex items-start gap-2 text-xs text-rose-300 bg-rose-500/5 border border-rose-500/20 rounded-xl px-3 py-2 whitespace-pre-wrap">
                <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" /> {item.text}
              </div>
            );
          })}
          {busy && (
            <div className="flex items-center gap-2 text-xs text-slate-500 ml-8">
              <span className="w-1.5 h-1.5 rounded-full bg-indigo-400 animate-pulse" />
              Thinking...
            </div>
          )}
        </div>
      </div>

      {/* Composer */}
      <div className="border-t border-white/5 px-6 py-4 shrink-0 bg-white/[0.02]">
        <div className="max-w-3xl mx-auto flex items-end gap-2">
          <textarea
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                send();
              }
            }}
            rows={2}
            placeholder="Ask about your grammar... (Enter to send, Shift+Enter for a newline)"
            className="flex-1 resize-none bg-slate-950 border border-white/10 rounded-xl px-4 py-2.5 text-xs text-slate-200 focus:outline-none focus:border-indigo-500/50 placeholder:text-slate-600"
          />
          {busy ? (
            <button onClick={stop} className="px-4 py-2.5 rounded-xl bg-rose-500/15 border border-rose-500/30 text-rose-300 hover:bg-rose-500/25 transition-colors flex items-center gap-1.5 text-xs font-bold">
              <Square className="w-3.5 h-3.5" /> Stop
            </button>
          ) : (
            <button
              onClick={send}
              disabled={!input.trim()}
              className="px-4 py-2.5 rounded-xl bg-indigo-500 hover:bg-indigo-400 disabled:bg-white/5 disabled:text-slate-600 text-white transition-colors flex items-center gap-1.5 text-xs font-bold"
            >
              <Send className="w-3.5 h-3.5" /> Send
            </button>
          )}
          <button
            onClick={clear}
            title="Clear the conversation"
            className="px-3 py-2.5 rounded-xl border border-white/10 text-slate-400 hover:text-white hover:bg-white/5 transition-colors text-xs"
          >
            Clear
          </button>
        </div>
      </div>
    </div>
  );
};
