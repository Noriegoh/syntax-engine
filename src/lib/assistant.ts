/**
 * Grammar-authoring assistant: a minimal client for any OpenAI-compatible
 * chat completions endpoint, with a bounded tool-calling loop and streaming.
 *
 * The tools themselves are local (see assistantTools.ts); this module only
 * talks HTTP. The endpoint, key and model are configured in the panel.
 */
import { AssistantTool } from './assistantTools';

export interface AssistantConfig {
  /** OpenAI-compatible base URL, e.g. http://localhost:11434/v1 */
  baseUrl: string;
  /** Bearer token; empty for local servers that do not need one. */
  apiKey: string;
  model: string;
}

export interface ToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export interface AssistantMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  /** Streamed reasoning text. Kept for display only, never sent back to the API. */
  reasoning?: string;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
}

/** One executed tool call. */
export interface ToolExecution {
  name: string;
  args: Record<string, unknown>;
  result: string;
  ok: boolean;
}

export interface AssistantTurnResult {
  /** Every message produced this turn (assistant text and tool results). */
  messages: AssistantMessage[];
  toolExecutions: ToolExecution[];
}

/** Live callbacks while a turn runs. */
export interface StreamHandlers {
  /** The assistant's text so far (cumulative, re-sent on every chunk). */
  onText?: (textSoFar: string) => void;
  /**
   * The model's reasoning so far (cumulative across the whole turn), when the
   * endpoint streams it (`reasoning_content` or `reasoning` deltas).
   */
  onReasoning?: (reasoningSoFar: string) => void;
  /** A tool call finished executing. */
  onToolResult?: (execution: ToolExecution) => void;
}

/** A tool loop is bounded so a model that keeps calling tools cannot hang the UI. */
const MAX_TOOL_ROUNDS = 8;
/** Tool results are clipped before being sent back to the model. */
const MAX_TOOL_RESULT_CHARS = 20000;

interface WireMessage {
  role: string;
  content: string | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
}

interface WireTool {
  type: 'function';
  function: { name: string; description: string; parameters: unknown };
}

/** Accumulated tool-call deltas of one streamed response, keyed by index. */
interface PartialToolCall {
  id: string;
  name: string;
  arguments: string;
}

function toWireMessage(m: AssistantMessage): WireMessage {
  const wire: WireMessage = { role: m.role, content: m.content };
  if (m.tool_calls) wire.tool_calls = m.tool_calls;
  if (m.tool_call_id) wire.tool_call_id = m.tool_call_id;
  return wire;
}

function toWireTool(t: AssistantTool): WireTool {
  return {
    type: 'function',
    function: { name: t.name, description: t.description, parameters: t.parameters },
  };
}

/**
 * Reads an OpenAI-style SSE stream and yields each `data:` payload as parsed
 * JSON. `[DONE]` ends the stream.
 */
async function* readSse(body: ReadableStream<Uint8Array>): AsyncGenerator<any> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let boundary: number;
      // Events are separated by a blank line.
      while ((boundary = buffer.indexOf('\n\n')) !== -1) {
        const event = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        for (const line of event.split('\n')) {
          const trimmed = line.trim();
          if (!trimmed.startsWith('data:')) continue;
          const data = trimmed.slice(5).trim();
          if (data === '[DONE]') return;
          try {
            yield JSON.parse(data);
          } catch {
            // Ignore keep-alives and malformed chunks.
          }
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
}

/**
 * Runs one assistant turn: sends the history, streams the reply, executes any
 * tool calls the model requests (feeding the results back), and returns when
 * the model answers with text instead of tool calls.
 *
 * Throws on HTTP errors; aborts via `signal`.
 */
export async function runAssistantTurn(
  config: AssistantConfig,
  history: AssistantMessage[],
  tools: AssistantTool[],
  signal?: AbortSignal,
  handlers: StreamHandlers = {},
): Promise<AssistantTurnResult> {
  if (!config.model.trim()) throw new Error('No model is configured (set it in the assistant settings).');
  if (!config.baseUrl.trim()) throw new Error('No endpoint is configured (set it in the assistant settings).');

  const url = `${config.baseUrl.replace(/\/+$/, '')}/chat/completions`;
  const messages: WireMessage[] = history.map(toWireMessage);
  const produced: AssistantMessage[] = [];
  const toolExecutions: ToolExecution[] = [];
  const toolsByName = new Map(tools.map(t => [t.name, t]));
  // Cumulative reasoning across the whole turn, for the live callback.
  let turnReasoning = '';

  for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {}),
      },
      body: JSON.stringify({
        model: config.model,
        messages,
        stream: true,
        ...(tools.length > 0 ? { tools: tools.map(toWireTool), tool_choice: 'auto' } : {}),
      }),
      signal,
    });
    if (!response.ok) {
      const body = (await response.text()).slice(0, 500);
      throw new Error(`Assistant request failed: ${response.status} ${response.statusText}${body ? `\n${body}` : ''}`);
    }
    if (!response.body) throw new Error('The endpoint returned an empty response body.');

    // Accumulate the streamed deltas of this round.
    let text = '';
    let reasoning = '';
    const partialCalls = new Map<number, PartialToolCall>();
    for await (const chunk of readSse(response.body)) {
      const delta = chunk?.choices?.[0]?.delta;
      if (!delta) continue;
      // Reasoning models stream it as `reasoning_content` (DeepSeek-style) or
      // `reasoning` (OpenRouter-style); other endpoints simply omit it.
      const reasoningDelta =
        typeof delta.reasoning_content === 'string' ? delta.reasoning_content
          : typeof delta.reasoning === 'string' ? delta.reasoning
            : '';
      if (reasoningDelta) {
        reasoning += reasoningDelta;
        turnReasoning += reasoningDelta;
        handlers.onReasoning?.(turnReasoning);
      }
      if (typeof delta.content === 'string' && delta.content) {
        text += delta.content;
        handlers.onText?.(text);
      }
      for (const call of delta.tool_calls ?? []) {
        const index = typeof call.index === 'number' ? call.index : 0;
        let partial = partialCalls.get(index);
        if (!partial) {
          partial = { id: '', name: '', arguments: '' };
          partialCalls.set(index, partial);
        }
        if (call.id) partial.id = call.id;
        if (call.function?.name) partial.name += call.function.name;
        if (call.function?.arguments) partial.arguments += call.function.arguments;
      }
    }

    const toolCalls: ToolCall[] = [...partialCalls.entries()]
      .sort(([a], [b]) => a - b)
      .map(([index, p]) => ({
        id: p.id || `call_${round}_${index}`,
        type: 'function' as const,
        function: { name: p.name, arguments: p.arguments },
      }));

    const assistantMessage: AssistantMessage = {
      role: 'assistant',
      content: text || null,
      ...(reasoning ? { reasoning } : {}),
      ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
    };
    produced.push(assistantMessage);
    messages.push(toWireMessage(assistantMessage));

    if (toolCalls.length === 0) {
      return { messages: produced, toolExecutions };
    }

    for (const call of toolCalls) {
      let args: Record<string, unknown> = {};
      let result: string;
      let ok = true;
      const tool = toolsByName.get(call.function.name);
      try {
        const rawArgs = call.function.arguments?.trim();
        if (rawArgs) args = JSON.parse(rawArgs);
      } catch {
        // Keep the empty args; the tool reports the malformed input below.
      }
      if (!tool) {
        ok = false;
        result = `Unknown tool '${call.function.name}'. Available: ${[...toolsByName.keys()].join(', ')}.`;
      } else {
        try {
          result = tool.run(args);
        } catch (e: any) {
          ok = false;
          result = `Tool error: ${e?.message ?? e}`;
        }
      }
      const execution: ToolExecution = { name: call.function.name, args, result, ok };
      toolExecutions.push(execution);
      handlers.onToolResult?.(execution);
      const toolMessage: AssistantMessage = {
        role: 'tool',
        tool_call_id: call.id,
        content: result.length > MAX_TOOL_RESULT_CHARS ? `${result.slice(0, MAX_TOOL_RESULT_CHARS)}\n... (truncated)` : result,
      };
      produced.push(toolMessage);
      messages.push(toWireMessage(toolMessage));
    }
  }

  produced.push({
    role: 'assistant',
    content: `Stopped after ${MAX_TOOL_ROUNDS} tool rounds without a final answer.`,
  });
  return { messages: produced, toolExecutions };
}
