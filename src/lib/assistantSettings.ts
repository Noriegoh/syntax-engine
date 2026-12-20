/**
 * Assistant persistence: model profiles and saved chats.
 *
 * In the Tauri desktop app everything is stored as JSON files in the app data
 * directory; in a plain browser it falls back to localStorage.
 *
 * Note: the API keys are stored in plain text either way (a local settings
 * file or the browser's localStorage) - they never leave the machine except in
 * the Authorization header sent to the configured endpoint.
 */
import { AssistantMessage } from './assistant';
import { readStored, writeStored } from './storage';

// ---------------------------------------------------------------------------
// Model profiles
// ---------------------------------------------------------------------------

/** One saved model configuration. */
export interface AssistantProfile {
  id: string;
  name: string;
  /** OpenAI-compatible base URL, e.g. http://localhost:11434/v1 */
  baseUrl: string;
  /** Bearer token; empty for local servers that do not need one. */
  apiKey: string;
  model: string;
}

export interface AssistantSettings {
  activeId: string;
  profiles: AssistantProfile[];
}

// ---------------------------------------------------------------------------
// Chats
// ---------------------------------------------------------------------------

/** One saved conversation (system prompt excluded). */
export interface SavedChat {
  id: string;
  name: string;
  messages: AssistantMessage[];
  updatedAt: number;
}

export interface AssistantChats {
  activeId: string;
  chats: SavedChat[];
}

const SETTINGS_KEY = 'syntax_engine_assistant_settings';
// The first version stored a single config under this key.
const LEGACY_SETTINGS_KEY = 'syntax_engine_assistant_config';
const CHATS_KEY = 'syntax_engine_assistant_chats';
// The previous version stored one conversation (an array of messages).
const LEGACY_CHAT_KEY = 'syntax_engine_assistant_chat';
const SETTINGS_FILE = 'assistant-config.json';
const CHATS_FILE = 'assistant-chat.json';

// ---------------------------------------------------------------------------
// Profiles
// ---------------------------------------------------------------------------

export function newProfile(name: string = 'New profile'): AssistantProfile {
  return {
    id: Math.random().toString(36).slice(2, 10),
    name,
    baseUrl: 'http://localhost:11434/v1',
    apiKey: '',
    model: '',
  };
}

export function defaultSettings(): AssistantSettings {
  const profile = newProfile('Default');
  return { activeId: profile.id, profiles: [profile] };
}

export function activeProfile(settings: AssistantSettings): AssistantProfile {
  return settings.profiles.find(p => p.id === settings.activeId) ?? settings.profiles[0];
}

/** Accepts the current shape, the legacy single config, or nothing. */
function normalizeSettings(raw: any): AssistantSettings {
  if (raw && Array.isArray(raw.profiles) && raw.profiles.length > 0) {
    const profiles: AssistantProfile[] = raw.profiles.map((p: any) => ({
      id: typeof p?.id === 'string' ? p.id : newProfile().id,
      name: typeof p?.name === 'string' && p.name ? p.name : 'Profile',
      baseUrl: typeof p?.baseUrl === 'string' ? p.baseUrl : 'http://localhost:11434/v1',
      apiKey: typeof p?.apiKey === 'string' ? p.apiKey : '',
      model: typeof p?.model === 'string' ? p.model : '',
    }));
    const activeId = profiles.some(p => p.id === raw.activeId) ? raw.activeId : profiles[0].id;
    return { activeId, profiles };
  }
  if (raw && typeof raw === 'object' && typeof raw.baseUrl === 'string') {
    // Legacy single config: keep it as the only profile.
    const profile: AssistantProfile = {
      ...newProfile('Default'),
      baseUrl: raw.baseUrl,
      apiKey: typeof raw.apiKey === 'string' ? raw.apiKey : '',
      model: typeof raw.model === 'string' ? raw.model : '',
    };
    return { activeId: profile.id, profiles: [profile] };
  }
  return defaultSettings();
}

/** Loads the saved profiles (migrating older shapes), or the defaults. */
export async function loadAssistantSettings(): Promise<AssistantSettings> {
  try {
    const raw = await readStored(SETTINGS_FILE, SETTINGS_KEY);
    if (raw) return normalizeSettings(raw);
    const legacy = typeof localStorage !== 'undefined' ? localStorage.getItem(LEGACY_SETTINGS_KEY) : null;
    return legacy ? normalizeSettings(JSON.parse(legacy)) : defaultSettings();
  } catch (e) {
    console.error('Could not load the assistant settings', e);
    return defaultSettings();
  }
}

/** Persists the profiles. */
export async function saveAssistantSettings(settings: AssistantSettings): Promise<void> {
  try {
    await writeStored(SETTINGS_FILE, SETTINGS_KEY, settings);
    if (typeof localStorage !== 'undefined') localStorage.removeItem(LEGACY_SETTINGS_KEY);
  } catch (e) {
    console.error('Could not save the assistant settings', e);
  }
}

// ---------------------------------------------------------------------------
// Chats
// ---------------------------------------------------------------------------

export function newChat(name: string = 'New chat'): SavedChat {
  return { id: Math.random().toString(36).slice(2, 10), name, messages: [], updatedAt: Date.now() };
}

export function defaultChats(): AssistantChats {
  const chat = newChat();
  return { activeId: chat.id, chats: [chat] };
}

export function activeChat(chats: AssistantChats): SavedChat {
  return chats.chats.find(c => c.id === chats.activeId) ?? chats.chats[0];
}

/** A readable chat name from the first user message. */
export function chatTitle(messages: AssistantMessage[]): string {
  const first = messages.find(m => m.role === 'user' && m.content);
  if (!first?.content) return 'New chat';
  const line = first.content.split('\n')[0].trim();
  return line.length > 42 ? `${line.slice(0, 42)}...` : line;
}

/** Accepts the current shape, the legacy single conversation, or nothing. */
function normalizeChats(raw: any): AssistantChats {
  if (Array.isArray(raw)) {
    const messages = raw.filter((m: any) => m && typeof m.role === 'string' && m.role !== 'system');
    const chat = { ...newChat(), name: chatTitle(messages), messages };
    return { activeId: chat.id, chats: [chat] };
  }
  if (raw && Array.isArray(raw.chats) && raw.chats.length > 0) {
    const chats: SavedChat[] = raw.chats.map((c: any) => {
      const messages: AssistantMessage[] = Array.isArray(c?.messages)
        ? c.messages.filter((m: any) => m && typeof m.role === 'string' && m.role !== 'system')
        : [];
      return {
        id: typeof c?.id === 'string' ? c.id : newChat().id,
        name: typeof c?.name === 'string' && c.name ? c.name : chatTitle(messages),
        messages,
        updatedAt: typeof c?.updatedAt === 'number' ? c.updatedAt : Date.now(),
      };
    });
    const activeId = chats.some(c => c.id === raw.activeId) ? raw.activeId : chats[0].id;
    return { activeId, chats };
  }
  return defaultChats();
}

/** Loads the saved conversations (migrating older shapes), or one empty chat. */
export async function loadAssistantChats(): Promise<AssistantChats> {
  try {
    const raw = await readStored(CHATS_FILE, CHATS_KEY);
    if (raw) return normalizeChats(raw);
    const legacy = typeof localStorage !== 'undefined' ? localStorage.getItem(LEGACY_CHAT_KEY) : null;
    return legacy ? normalizeChats(JSON.parse(legacy)) : defaultChats();
  } catch (e) {
    console.error('Could not load the assistant chats', e);
    return defaultChats();
  }
}

/** Persists the conversations. */
export async function saveAssistantChats(chats: AssistantChats): Promise<void> {
  try {
    await writeStored(CHATS_FILE, CHATS_KEY, chats);
    if (typeof localStorage !== 'undefined') localStorage.removeItem(LEGACY_CHAT_KEY);
  } catch (e) {
    console.error('Could not save the assistant chats', e);
  }
}
