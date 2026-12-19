/**
 * Assistant settings persistence.
 *
 * Several named model configurations ("profiles") are kept, one active. In
 * the Tauri desktop app they are stored as a JSON file in the app data
 * directory; in a plain browser it falls back to localStorage.
 *
 * Note: the API keys are stored in plain text either way (a local settings
 * file or the browser's localStorage) - they never leave the machine except in
 * the Authorization header sent to the configured endpoint.
 */
import { AssistantMessage } from './assistant';
import { isTauri } from './fileSystem';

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

const STORAGE_KEY = 'syntax_engine_assistant_settings';
// The first version stored a single config under this key.
const LEGACY_STORAGE_KEY = 'syntax_engine_assistant_config';
const FILE_NAME = 'assistant-config.json';
const CHAT_STORAGE_KEY = 'syntax_engine_assistant_chat';
const CHAT_FILE_NAME = 'assistant-chat.json';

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

async function settingsFilePath(): Promise<string> {
  const { appDataDir } = await import('@tauri-apps/api/path');
  const dir = (await appDataDir()).replace(/[\\/]$/, '');
  return `${dir}${dir.includes('\\') ? '\\' : '/'}${FILE_NAME}`;
}

async function chatFilePath(): Promise<string> {
  const { appDataDir } = await import('@tauri-apps/api/path');
  const dir = (await appDataDir()).replace(/[\\/]$/, '');
  return `${dir}${dir.includes('\\') ? '\\' : '/'}${CHAT_FILE_NAME}`;
}

/**
 * Loads the saved conversation (without the system prompt, which is
 * regenerated so prompt updates always apply).
 */
export async function loadAssistantChat(): Promise<AssistantMessage[]> {
  try {
    let raw: string | null = null;
    if (isTauri()) {
      const { exists, readTextFile } = await import('@tauri-apps/plugin-fs');
      const file = await chatFilePath();
      if (await exists(file)) raw = await readTextFile(file);
    } else {
      raw = localStorage.getItem(CHAT_STORAGE_KEY);
    }
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((m: any) => m && typeof m.role === 'string' && m.role !== 'system');
  } catch (e) {
    console.error('Could not load the assistant chat', e);
    return [];
  }
}

/** Persists the conversation (system prompt excluded). */
export async function saveAssistantChat(messages: AssistantMessage[]): Promise<void> {
  const json = JSON.stringify(messages.filter(m => m.role !== 'system'));
  try {
    if (isTauri()) {
      const { exists, mkdir, writeTextFile } = await import('@tauri-apps/plugin-fs');
      const { appDataDir } = await import('@tauri-apps/api/path');
      const dir = await appDataDir();
      if (!(await exists(dir))) await mkdir(dir, { recursive: true });
      await writeTextFile(await chatFilePath(), json);
    } else {
      localStorage.setItem(CHAT_STORAGE_KEY, json);
    }
  } catch (e) {
    console.error('Could not save the assistant chat', e);
  }
}

/** Loads the saved settings (migrating older shapes), or the defaults. */
export async function loadAssistantSettings(): Promise<AssistantSettings> {
  try {
    if (isTauri()) {
      const { exists, readTextFile } = await import('@tauri-apps/plugin-fs');
      const file = await settingsFilePath();
      if (await exists(file)) return normalizeSettings(JSON.parse(await readTextFile(file)));
      return defaultSettings();
    }
    const saved = localStorage.getItem(STORAGE_KEY) ?? localStorage.getItem(LEGACY_STORAGE_KEY);
    return saved ? normalizeSettings(JSON.parse(saved)) : defaultSettings();
  } catch (e) {
    console.error('Could not load the assistant settings', e);
    return defaultSettings();
  }
}

/** Persists the settings (settings file in Tauri, localStorage otherwise). */
export async function saveAssistantSettings(settings: AssistantSettings): Promise<void> {
  const json = JSON.stringify(settings, null, 2);
  try {
    if (isTauri()) {
      const { exists, mkdir, writeTextFile } = await import('@tauri-apps/plugin-fs');
      const { appDataDir } = await import('@tauri-apps/api/path');
      const dir = await appDataDir();
      if (!(await exists(dir))) await mkdir(dir, { recursive: true });
      await writeTextFile(await settingsFilePath(), json);
    } else {
      localStorage.setItem(STORAGE_KEY, json);
      localStorage.removeItem(LEGACY_STORAGE_KEY);
    }
  } catch (e) {
    console.error('Could not save the assistant settings', e);
  }
}
