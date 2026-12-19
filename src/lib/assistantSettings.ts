/**
 * Assistant settings persistence.
 *
 * In the Tauri desktop app the configuration is stored as a JSON file in the
 * app data directory; in a plain browser it falls back to localStorage.
 *
 * Note: the API key is stored in plain text either way (a local settings file
 * or the browser's localStorage) - it never leaves the machine except in the
 * Authorization header sent to the configured endpoint.
 */
import { AssistantConfig } from './assistant';
import { isTauri } from './fileSystem';

const STORAGE_KEY = 'syntax_engine_assistant_config';
const FILE_NAME = 'assistant-config.json';

export const DEFAULT_ASSISTANT_CONFIG: AssistantConfig = {
  baseUrl: 'http://localhost:11434/v1',
  apiKey: '',
  model: '',
};

function normalizeConfig(raw: any): AssistantConfig {
  return {
    baseUrl: typeof raw?.baseUrl === 'string' ? raw.baseUrl : DEFAULT_ASSISTANT_CONFIG.baseUrl,
    apiKey: typeof raw?.apiKey === 'string' ? raw.apiKey : '',
    model: typeof raw?.model === 'string' ? raw.model : '',
  };
}

async function settingsFilePath(): Promise<string> {
  const { appDataDir } = await import('@tauri-apps/api/path');
  const dir = (await appDataDir()).replace(/[\\/]$/, '');
  return `${dir}${dir.includes('\\') ? '\\' : '/'}${FILE_NAME}`;
}

/** Loads the saved configuration, or the defaults when nothing is saved. */
export async function loadAssistantConfig(): Promise<AssistantConfig> {
  try {
    if (isTauri()) {
      const { exists, readTextFile } = await import('@tauri-apps/plugin-fs');
      const file = await settingsFilePath();
      if (await exists(file)) return normalizeConfig(JSON.parse(await readTextFile(file)));
      return DEFAULT_ASSISTANT_CONFIG;
    }
    const saved = localStorage.getItem(STORAGE_KEY);
    return saved ? normalizeConfig(JSON.parse(saved)) : DEFAULT_ASSISTANT_CONFIG;
  } catch (e) {
    console.error('Could not load the assistant settings', e);
    return DEFAULT_ASSISTANT_CONFIG;
  }
}

/** Persists the configuration (settings file in Tauri, localStorage otherwise). */
export async function saveAssistantConfig(config: AssistantConfig): Promise<void> {
  const json = JSON.stringify(config, null, 2);
  try {
    if (isTauri()) {
      const { exists, mkdir, writeTextFile } = await import('@tauri-apps/plugin-fs');
      const { appDataDir } = await import('@tauri-apps/api/path');
      const dir = await appDataDir();
      if (!(await exists(dir))) await mkdir(dir, { recursive: true });
      await writeTextFile(await settingsFilePath(), json);
    } else {
      localStorage.setItem(STORAGE_KEY, json);
    }
  } catch (e) {
    console.error('Could not save the assistant settings', e);
  }
}
