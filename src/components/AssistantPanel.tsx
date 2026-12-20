import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Bot, User, Send, Square, Settings, Wrench, CheckCircle2, AlertCircle, ChevronDown, ChevronRight,
  Save, Plus, Trash2, MessageSquare, Brain,
} from "lucide-react";
import { cn } from "../lib/utils";
import { SyntaxElement } from "../lib/syntax-element";
import { createAssistantTools } from "../lib/assistantTools";
import { AssistantMessage, runAssistantTurn } from "../lib/assistant";
import {
  AssistantChats, AssistantProfile, AssistantSettings, activeChat, activeProfile, chatTitle,
  defaultChats, defaultSettings, loadAssistantChats, loadAssistantSettings, newChat, newProfile,
  saveAssistantChats, saveAssistantSettings,
} from "../lib/assistantSettings";
import { MarkdownText } from "./MarkdownText";

interface AssistantPanelProps {
  grammarCode: string;
  testInput: string;
  rootElement: SyntaxElement | null;
  /** Writes new grammar code into the editor (the caller snapshots a checkpoint). */
  onApplyGrammar: (source: string) => void;
}

/** One rendered chat entry; tool calls are flattened for display. */
type DisplayItem =
  | { id: number; kind: 'user'; text: string }
  | { id: number; kind: 'assistant'; text: string; reasoning?: string; streaming?: boolean }
  | { id: number; kind: 'tool'; name: string; args: string; result: string; ok: boolean }
  | { id: number; kind: 'error'; text: string };

const SYSTEM_PROMPT = `You are the grammar-authoring assistant inside the SyntaxEngine workbench.
You help the user design parsers with the fluent DSL of src/lib/syntax-element.ts.
Use your tools to ground every answer: get_grammar_source and get_test_input show what the user has,
get_grammar_diagnostics reports static problems, parse_test_input and get_error_diagnostics try the
grammar on the input, set_grammar_source edits the grammar for the user, and read_skill returns the
API guide (call it before explaining or using an API you are not sure about). Cite concrete
diagnostics and offsets. Keep answers short and actionable. Format code in fenced blocks with a
language tag.`;

/** Rebuilds the visible conversation from saved messages. */
function deriveDisplay(messages: AssistantMessage[]): DisplayItem[] {
  const items: DisplayItem[] = [];
  let id = 1;
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m.role === 'user') {
      items.push({ id: id++, kind: 'user', text: m.content ?? '' });
    } else if (m.role === 'assistant') {
      if (m.content || m.reasoning) items.push({ id: id++, kind: 'assistant', text: m.content ?? '', reasoning: m.reasoning });
      for (const call of m.tool_calls ?? []) {
        const toolMessage = messages.slice(i + 1).find(t => t.role === 'tool' && t.tool_call_id === call.id);
        const result = toolMessage?.content ?? '';
        let args: Record<string, unknown> = {};
        try { args = call.function.arguments ? JSON.parse(call.function.arguments) : {}; } catch { /* keep empty */ }
        items.push({
          id: id++,
          kind: 'tool',
          name: call.function.name,
          args: JSON.stringify(args),
          result,
          ok: !/^(Tool error:|Unknown tool )/.test(result),
        });
      }
    }
  }
  return items;
}

/** A tool call card: the header is always visible, the result collapses. */
const ToolCallCard: React.FC<{ name: string; args: string; result: string; ok: boolean }> = ({ name, args, result, ok }) => {
  const [open, setOpen] = useState(false);
  return (
    <div className="ml-8 max-w-[85%] rounded-xl border border-white/10 bg-white/[0.03] overflow-hidden">
      <button
        onClick={() => setOpen(v => !v)}
        className="w-full flex items-center gap-2 px-3 py-1.5 bg-white/[0.02] hover:bg-white/[0.05] transition-colors text-left"
      >
        {open ? <ChevronDown className="w-3 h-3 text-slate-500 shrink-0" /> : <ChevronRight className="w-3 h-3 text-slate-500 shrink-0" />}
        <Wrench className="w-3 h-3 text-indigo-400 shrink-0" />
        <span className="text-[10px] font-mono font-bold text-slate-300">{name}</span>
        <span className="text-[10px] font-mono text-slate-500 truncate">{args !== '{}' ? args : ''}</span>
        {ok
          ? <CheckCircle2 className="w-3 h-3 text-emerald-400 ml-auto shrink-0" />
          : <AlertCircle className="w-3 h-3 text-rose-400 ml-auto shrink-0" />}
      </button>
      {open && (
        <pre className="px-3 py-2 text-[10px] leading-relaxed text-slate-400 max-h-60 overflow-y-auto custom-scrollbar whitespace-pre-wrap font-mono border-t border-white/5">{result}</pre>
      )}
    </div>
  );
};

/** The model's reasoning: streams open, collapses once the answer starts. */
const ReasoningBlock: React.FC<{ text: string; live: boolean }> = ({ text, live }) => {
  const [open, setOpen] = useState(live);
  const wasLive = useRef(live);
  useEffect(() => {
    if (wasLive.current !== live) setOpen(live);
    wasLive.current = live;
  }, [live]);
  return (
    <div className="mb-2 rounded-xl border border-white/10 bg-white/[0.02] overflow-hidden">
      <button
        onClick={() => setOpen(v => !v)}
        className="w-full flex items-center gap-2 px-3 py-1.5 hover:bg-white/[0.04] transition-colors text-left"
      >
        {open ? <ChevronDown className="w-3 h-3 text-slate-500 shrink-0" /> : <ChevronRight className="w-3 h-3 text-slate-500 shrink-0" />}
        <Brain className="w-3 h-3 text-slate-500 shrink-0" />
        <span className="text-[10px] font-mono text-slate-400">{live ? 'Thinking...' : 'Thought process'}</span>
        {live && <span className="w-1.5 h-1.5 rounded-full bg-indigo-400 animate-pulse" />}
      </button>
      {open && (
        <div className="px-3 py-2 text-[11px] leading-relaxed text-slate-500 whitespace-pre-wrap max-h-60 overflow-y-auto custom-scrollbar border-t border-white/5">{text}</div>
      )}
    </div>
  );
};

export const AssistantPanel: React.FC<AssistantPanelProps> = ({ grammarCode, testInput, rootElement, onApplyGrammar }) => {
  const [settings, setSettings] = useState<AssistantSettings>(defaultSettings);
  const [chats, setChats] = useState<AssistantChats>(defaultChats);
  const [stateLoaded, setStateLoaded] = useState(false);
  const [savedAt, setSavedAt] = useState<number | null>(null);
  const [showSettings, setShowSettings] = useState(true);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [display, setDisplay] = useState<DisplayItem[]>([]);
  const historyRef = useRef<AssistantMessage[]>([{ role: 'system', content: SYSTEM_PROMPT }]);
  const abortRef = useRef<AbortController | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const nextId = useRef(1);

  const profile: AssistantProfile = activeProfile(settings);
  const chat = activeChat(chats);

  const tools = useMemo(() => createAssistantTools({
    getRoot: () => rootElement,
    getGrammarCode: () => grammarCode,
    getTestInput: () => testInput,
    applyGrammar: onApplyGrammar,
  }), [rootElement, grammarCode, testInput, onApplyGrammar]);

  /** Loads a saved conversation into the editor state. */
  const showChat = (messages: AssistantMessage[]) => {
    historyRef.current = [{ role: 'system', content: SYSTEM_PROMPT }, ...messages];
    const items = deriveDisplay(messages);
    nextId.current = items.length + 2;
    setDisplay(items);
  };

  // Restore profiles and chats once.
  useEffect(() => {
    loadAssistantSettings().then(saved => {
      setSettings(saved);
      if (!activeProfile(saved).model) setShowSettings(true);
    });
    loadAssistantChats().then(saved => {
      setChats(saved);
      showChat(activeChat(saved).messages);
      setStateLoaded(true);
    });
  }, []);

  // Persist both (debounced).
  useEffect(() => {
    if (!stateLoaded) return;
    const handler = setTimeout(() => {
      saveAssistantSettings(settings).then(() => setSavedAt(Date.now()));
    }, 400);
    return () => clearTimeout(handler);
  }, [settings, stateLoaded]);
  useEffect(() => {
    if (!stateLoaded) return;
    const handler = setTimeout(() => saveAssistantChats(chats), 300);
    return () => clearTimeout(handler);
  }, [chats, stateLoaded]);

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight });
  }, [display, busy]);

  /** Stores the in-memory history in the active chat. */
  const commitChat = () => {
    const messages = historyRef.current.filter(m => m.role !== 'system');
    setChats(prev => ({
      ...prev,
      chats: prev.chats.map(c => c.id === prev.activeId
        ? { ...c, messages, name: c.messages.length === 0 && messages.length > 0 ? chatTitle(messages) : c.name, updatedAt: Date.now() }
        : c),
    }));
  };

  const selectChat = (id: string) => {
    const target = chats.chats.find(c => c.id === id);
    if (!target) return;
    setChats(prev => ({ ...prev, activeId: id }));
    showChat(target.messages);
  };

  const addChat = () => {
    const chat = newChat();
    setChats(prev => ({ activeId: chat.id, chats: [chat, ...prev.chats] }));
    showChat([]);
  };

  const removeChat = () => {
    if (chats.chats.length <= 1) return;
    const remaining = chats.chats.filter(c => c.id !== chats.activeId);
    const next = { activeId: remaining[0].id, chats: remaining };
    setChats(next);
    showChat(remaining[0].messages);
  };

  const updateProfile = (patch: Partial<AssistantProfile>) => {
    setSettings(s => ({
      ...s,
      profiles: s.profiles.map(p => p.id === s.activeId ? { ...p, ...patch } : p),
    }));
  };

  const addProfile = () => {
    const profile = newProfile(`Profile ${settings.profiles.length + 1}`);
    setSettings(s => ({ activeId: profile.id, profiles: [...s.profiles, profile] }));
    setShowSettings(true);
  };

  const deleteProfile = () => {
    setSettings(s => {
      if (s.profiles.length <= 1) return s;
      const profiles = s.profiles.filter(p => p.id !== s.activeId);
      return { activeId: profiles[0].id, profiles };
    });
  };

  const send = async () => {
    const text = input.trim();
    if (!text || busy) return;
    setInput('');
    setBusy(true);
    const userId = nextId.current++;
    setDisplay(prev => [...prev, { id: userId, kind: 'user', text }]);

    const history = [...historyRef.current, { role: 'user' as const, content: text }];
    historyRef.current = history;
    const controller = new AbortController();
    abortRef.current = controller;

    // The streaming assistant bubble: one item whose text grows in place.
    const streamId = nextId.current++;

    try {
      const result = await runAssistantTurn(profile, history, tools, controller.signal, {
        onReasoning: (reasoningSoFar) => {
          setDisplay(prev => {
            const idx = prev.findIndex(item => item.id === streamId);
            const existing = idx === -1 ? undefined : prev[idx] as Extract<DisplayItem, { kind: 'assistant' }>;
            const item: DisplayItem = { id: streamId, kind: 'assistant', text: existing?.text ?? '', reasoning: reasoningSoFar, streaming: true };
            if (idx === -1) return [...prev, item];
            const next = prev.slice();
            next[idx] = item;
            return next;
          });
        },
        onText: (textSoFar) => {
          setDisplay(prev => {
            const idx = prev.findIndex(item => item.id === streamId);
            const existing = idx === -1 ? undefined : prev[idx] as Extract<DisplayItem, { kind: 'assistant' }>;
            const item: DisplayItem = { id: streamId, kind: 'assistant', text: textSoFar, reasoning: existing?.reasoning, streaming: true };
            if (idx === -1) return [...prev, item];
            const next = prev.slice();
            next[idx] = item;
            return next;
          });
        },
        onToolResult: (exec) => {
          const toolId = nextId.current++;
          setDisplay(prev => [...prev, { id: toolId, kind: 'tool', name: exec.name, args: JSON.stringify(exec.args), result: exec.result, ok: exec.ok }]);
        },
      });
      historyRef.current = [...history, ...result.messages];
      // Settle the streaming bubble.
      setDisplay(prev => {
        const idx = prev.findIndex(item => item.id === streamId);
        if (idx === -1) return prev;
        const item = prev[idx] as Extract<DisplayItem, { kind: 'assistant' }>;
        const next = prev.slice();
        next[idx] = { ...item, streaming: false };
        return next;
      });
    } catch (e: any) {
      const aborted = controller.signal.aborted;
      const errorId = nextId.current++;
      setDisplay(prev => [...prev, { id: errorId, kind: 'error', text: aborted ? 'Stopped.' : String(e?.message ?? e) }]);
      // Drop the user turn that never got an answer, so the next send is clean.
      historyRef.current = historyRef.current.slice(0, -1);
    } finally {
      setBusy(false);
      abortRef.current = null;
      commitChat();
    }
  };

  const stop = () => abortRef.current?.abort();

  const clear = () => {
    historyRef.current = [{ role: 'system', content: SYSTEM_PROMPT }];
    setDisplay([]);
    setChats(prev => ({
      ...prev,
      chats: prev.chats.map(c => c.id === prev.activeId ? { ...c, messages: [], name: 'New chat', updatedAt: Date.now() } : c),
    }));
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
        {/* Chats */}
        <div className="flex items-center gap-2 mb-2">
          <MessageSquare className="w-3.5 h-3.5 text-slate-500" />
          <select
            value={chats.activeId}
            onChange={(e) => selectChat(e.target.value)}
            className="bg-slate-950 border border-white/10 rounded-lg px-3 py-1.5 text-xs text-slate-200 font-mono max-w-xs focus:outline-none focus:border-indigo-500/50"
          >
            {chats.chats.map(c => <option key={c.id} value={c.id}>{c.name}{c.messages.length === 0 ? '' : ` (${c.messages.length})`}</option>)}
          </select>
          <button onClick={addChat} title="New chat" className="p-1.5 rounded-lg border border-white/10 text-slate-400 hover:text-white hover:bg-white/5 transition-colors">
            <Plus className="w-3.5 h-3.5" />
          </button>
          <button onClick={removeChat} disabled={chats.chats.length <= 1} title="Delete this chat" className="p-1.5 rounded-lg border border-white/10 text-slate-400 hover:text-rose-300 hover:bg-rose-500/10 disabled:opacity-40 disabled:cursor-not-allowed transition-colors">
            <Trash2 className="w-3.5 h-3.5" />
          </button>
        </div>

        <div className="flex items-center gap-3">
          <button
            onClick={() => setShowSettings(v => !v)}
            className="flex items-center gap-2 text-[10px] font-extrabold uppercase tracking-widest text-slate-400 hover:text-white transition-colors font-mono"
          >
            <Settings className="w-3.5 h-3.5" /> Assistant settings
            <span className="text-indigo-300 normal-case tracking-normal">{profile.name}</span>
            <ChevronDown className={cn("w-3.5 h-3.5 transition-transform", showSettings && "rotate-180")} />
          </button>
          {savedAt !== null && (
            <span className="flex items-center gap-1 text-[9px] font-mono uppercase tracking-widest text-emerald-400/80">
              <Save className="w-3 h-3" /> saved
            </span>
          )}
        </div>
        {showSettings && (
          <div className="mt-3 max-w-4xl flex flex-col gap-3">
            <div className="flex items-center gap-2">
              <select
                value={settings.activeId}
                onChange={(e) => setSettings(s => ({ ...s, activeId: e.target.value }))}
                className="bg-slate-950 border border-white/10 rounded-lg px-3 py-1.5 text-xs text-slate-200 font-mono focus:outline-none focus:border-indigo-500/50"
              >
                {settings.profiles.map(p => <option key={p.id} value={p.id}>{p.name}{p.model ? ` (${p.model})` : ''}</option>)}
              </select>
              <button onClick={addProfile} title="New profile" className="p-1.5 rounded-lg border border-white/10 text-slate-400 hover:text-white hover:bg-white/5 transition-colors">
                <Plus className="w-3.5 h-3.5" />
              </button>
              <button onClick={deleteProfile} disabled={settings.profiles.length <= 1} title="Delete this profile" className="p-1.5 rounded-lg border border-white/10 text-slate-400 hover:text-rose-300 hover:bg-rose-500/10 disabled:opacity-40 disabled:cursor-not-allowed transition-colors">
                <Trash2 className="w-3.5 h-3.5" />
              </button>
            </div>
            <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
              {configField('Profile name', profile.name, v => updateProfile({ name: v }), 'e.g. Ollama local')}
              {configField('Endpoint (OpenAI-compatible)', profile.baseUrl, v => updateProfile({ baseUrl: v }), 'http://localhost:11434/v1')}
              {configField('API key', profile.apiKey, v => updateProfile({ apiKey: v }), 'not needed for local servers', true)}
              {configField('Model', profile.model, v => updateProfile({ model: v }), 'e.g. qwen2.5-coder')}
            </div>
            <p className="text-[10px] text-slate-500 leading-relaxed">
              Any OpenAI-compatible <code className="text-indigo-300">/chat/completions</code> endpoint works (Ollama, LM Studio, vLLM, OpenAI...).
              The endpoint must allow browser requests (CORS). Profiles and chats are saved in the app data folder (desktop) or localStorage (browser);
              API keys are stored in plain text.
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
              <p className="text-sm font-medium">Ask about your grammar - the assistant can read it, run diagnostics, try your input and edit the grammar.</p>
              <div className="flex flex-wrap justify-center gap-2 text-[11px]">
                {['Why does my grammar report errors?', 'Parse my input and explain the error', 'Fix the grammar for me'].map(s => (
                  <button key={s} onClick={() => setInput(s)} className="px-3 py-1 rounded-full border border-white/10 bg-white/5 hover:bg-white/10 text-slate-400 hover:text-slate-200 transition-colors">
                    {s}
                  </button>
                ))}
              </div>
            </div>
          )}
          {display.map((item) => {
            if (item.kind === 'user') {
              return (
                <div key={item.id} className="flex justify-end">
                  <div className="flex items-start gap-2 max-w-[85%]">
                    <div className="bg-indigo-500/15 border border-indigo-500/25 text-slate-100 text-xs leading-relaxed rounded-2xl rounded-tr-sm px-4 py-2.5 whitespace-pre-wrap">{item.text}</div>
                    <div className="w-6 h-6 rounded-full bg-indigo-500/20 border border-indigo-500/30 flex items-center justify-center shrink-0 mt-0.5"><User className="w-3.5 h-3.5 text-indigo-300" /></div>
                  </div>
                </div>
              );
            }
            if (item.kind === 'assistant') {
              return (
                <div key={item.id} className="flex items-start gap-2">
                  <div className="w-6 h-6 rounded-full bg-white/5 border border-white/10 flex items-center justify-center shrink-0 mt-0.5"><Bot className="w-3.5 h-3.5 text-emerald-400" /></div>
                  <div className="text-xs text-slate-200 leading-relaxed max-w-[85%] min-w-0">
                    {item.reasoning && <ReasoningBlock text={item.reasoning} live={!!item.streaming && !item.text} />}
                    {item.text && <MarkdownText text={item.text} />}
                    {item.streaming && <span className="inline-block w-1.5 h-3.5 ml-0.5 align-middle bg-emerald-400/80 animate-pulse" />}
                  </div>
                </div>
              );
            }
            if (item.kind === 'tool') {
              return <ToolCallCard key={item.id} name={item.name} args={item.args} result={item.result} ok={item.ok} />;
            }
            return (
              <div key={item.id} className="ml-8 flex items-start gap-2 text-xs text-rose-300 bg-rose-500/5 border border-rose-500/20 rounded-xl px-3 py-2 whitespace-pre-wrap">
                <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" /> {item.text}
              </div>
            );
          })}
          {busy && display[display.length - 1]?.kind !== 'assistant' && (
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
            title="Clear this chat"
            className="px-3 py-2.5 rounded-xl border border-white/10 text-slate-400 hover:text-white hover:bg-white/5 transition-colors text-xs"
          >
            Clear
          </button>
        </div>
      </div>
    </div>
  );
};
