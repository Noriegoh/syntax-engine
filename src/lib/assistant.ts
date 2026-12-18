/**
 * Grammar-authoring assistant: a minimal client for any OpenAI-compatible
 * chat completions endpoint, with a bounded tool-calling loop.
 *
 * The tools themselves are local (see assistantTools.ts); this module only
 * talks HTTP. The endpoint, key and model are configured in the panel -
 * nothing is persisted.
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
  tool_calls?: ToolCall[];
  tool_call_id?: string;
}

/** One executed tool call, for display. */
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
 * Runs one assistant turn: sends the history, executes any tool calls the
 * model requests (feeding the results back), and returns when the model
 * answers with text instead of tool calls.
 *
 * Throws on HTTP errors and aborts (the caller aborts via `signal`).
 */
export async function runAssistantTurn(
  config: AssistantConfig,
  history: AssistantMessage[],
  tools: AssistantTool[],
  signal?: AbortSignal,
): Promise<AssistantTurnResult> {
  if (!config.model.trim()) throw new Error('No model is configured (set it in the assistant settings).');
  if (!config.baseUrl.trim()) throw new Error('No endpoint is configured (set it in the assistant settings).');

  const url = `${config.baseUrl.replace(/\/+$/, '')}/chat/completions`;
  const messages: WireMessage[] = history.map(toWireMessage);
  const produced: AssistantMessage[] = [];
  const toolExecutions: ToolExecution[] = [];
  const toolsByName = new Map(tools.map(t => [t.name, t]));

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
        ...(tools.length > 0 ? { tools: tools.map(toWireTool), tool_choice: 'auto' } : {}),
      }),
      signal,
    });
    if (!response.ok) {
      const body = (await response.text()).slice(0, 500);
      throw new Error(`Assistant request failed: ${response.status} ${response.statusText}${body ? `\n${body}` : ''}`);
    }
    const json: any = await response.json();
    const message = json?.choices?.[0]?.message;
    if (!message) throw new Error('The endpoint returned no choices[0].message.');

    const assistantMessage: AssistantMessage = {
      role: 'assistant',
      content: typeof message.content === 'string' ? message.content : null,
    };
    if (Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
      assistantMessage.tool_calls = message.tool_calls;
    }
    produced.push(assistantMessage);
    messages.push(toWireMessage(assistantMessage));

    if (!assistantMessage.tool_calls) {
      return { messages: produced, toolExecutions };
    }

    for (const call of assistantMessage.tool_calls) {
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
      toolExecutions.push({ name: call.function.name, args, result, ok });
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
