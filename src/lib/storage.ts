/**
 * JSON storage for workbench state: files in the app data directory under
 * Tauri, localStorage in a plain browser.
 */
import { isTauri } from './fileSystem';

async function storagePath(fileName: string): Promise<string> {
  const { appDataDir } = await import('@tauri-apps/api/path');
  const dir = (await appDataDir()).replace(/[\\/]$/, '');
  return `${dir}${dir.includes('\\') ? '\\' : '/'}${fileName}`;
}

/** Reads and parses the stored value, or null when nothing is stored. */
export async function readStored(fileName: string, storageKey: string): Promise<any | null> {
  if (isTauri()) {
    const { exists, readTextFile } = await import('@tauri-apps/plugin-fs');
    const file = await storagePath(fileName);
    return (await exists(file)) ? JSON.parse(await readTextFile(file)) : null;
  }
  const raw = localStorage.getItem(storageKey);
  return raw ? JSON.parse(raw) : null;
}

/** Serializes and stores the value. */
export async function writeStored(fileName: string, storageKey: string, value: unknown): Promise<void> {
  const json = JSON.stringify(value, null, 2);
  if (isTauri()) {
    const { exists, mkdir, writeTextFile } = await import('@tauri-apps/plugin-fs');
    const { appDataDir } = await import('@tauri-apps/api/path');
    const dir = await appDataDir();
    if (!(await exists(dir))) await mkdir(dir, { recursive: true });
    await writeTextFile(await storagePath(fileName), json);
  } else {
    localStorage.setItem(storageKey, json);
  }
}
