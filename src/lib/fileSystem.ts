/**
 * File access for the workbench.
 *
 * In the Tauri desktop app this uses the native dialog and filesystem plugins:
 * real Open / Save / Save As dialogs and a persistent recent-files list.
 *
 * In a plain browser (`npm run dev`) it falls back to the browser equivalents:
 * a file input for Open and the File System Access API (Chromium) for Save,
 * with a plain download when that API is unavailable. Browsers have no file
 * paths, so there is no recent-files list there.
 */

/** The file a project was opened from or last saved to. */
export interface FileTarget {
  /** Absolute path (Tauri only). */
  path?: string;
  /** Browser file handle (File System Access API only). */
  handle?: FileSystemFileHandle;
  /** Display name. */
  name: string;
}

export interface OpenedFile extends FileTarget {
  content: string;
}

const PROJECT_FILTER = [{ name: 'Syntax Project', extensions: ['json'] }];
const RECENT_FILES_LIMIT = 8;
const RECENT_FILE_NAME = 'recent-files.json';

export function isTauri(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

function baseName(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

/** Opens a project file, or null when the user cancels. */
export async function openProjectFile(): Promise<OpenedFile | null> {
  if (isTauri()) {
    const { open } = await import('@tauri-apps/plugin-dialog');
    const { readTextFile } = await import('@tauri-apps/plugin-fs');
    const selected = await open({ multiple: false, directory: false, filters: PROJECT_FILTER });
    if (!selected || Array.isArray(selected)) return null;
    const content = await readTextFile(selected);
    return { path: selected, name: baseName(selected), content };
  }
  return new Promise<OpenedFile | null>((resolve, reject) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.json,application/json';
    input.onchange = async () => {
      const file = input.files?.[0];
      if (!file) return resolve(null);
      try {
        resolve({ name: file.name, content: await file.text() });
      } catch (e) {
        reject(e);
      }
    };
    input.addEventListener('cancel', () => resolve(null));
    input.click();
  });
}

/** Reads a project file back from a recent-files path (Tauri only). */
export async function readProjectFile(path: string): Promise<OpenedFile | null> {
  const { readTextFile } = await import('@tauri-apps/plugin-fs');
  try {
    const content = await readTextFile(path);
    return { path, name: baseName(path), content };
  } catch (e) {
    console.error(`Could not read ${path}`, e);
    return null;
  }
}

/**
 * Saves the content to `target` (Save), or asks for a location when it is
 * null (Save As). Returns the file written, or null when the user cancels.
 */
export async function saveProjectFile(target: FileTarget | null, suggestedName: string, content: string): Promise<FileTarget | null> {
  if (isTauri()) {
    const { save } = await import('@tauri-apps/plugin-dialog');
    const { writeTextFile } = await import('@tauri-apps/plugin-fs');
    let path = target?.path ?? null;
    if (!path) {
      path = await save({ defaultPath: suggestedName, filters: PROJECT_FILTER });
      if (!path) return null;
    }
    await writeTextFile(path, content);
    return { path, name: baseName(path) };
  }

  // Browser: reuse the handle from an earlier save, else ask for a location.
  if (target?.handle) {
    const writable = await target.handle.createWritable();
    await writable.write(content);
    await writable.close();
    return target;
  }
  const picker = (window as any).showSaveFilePicker as undefined | ((options: any) => Promise<FileSystemFileHandle>);
  if (picker) {
    try {
      const handle = await picker({
        suggestedName,
        types: [{ description: 'Syntax Project', accept: { 'application/json': ['.json'] } }],
      });
      const writable = await handle.createWritable();
      await writable.write(content);
      await writable.close();
      return { handle, name: handle.name };
    } catch (e) {
      if ((e as DOMException)?.name === 'AbortError') return null;
      throw e;
    }
  }
  // No file system access: fall back to a download.
  const blob = new Blob([content], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = suggestedName;
  anchor.click();
  URL.revokeObjectURL(url);
  return { name: suggestedName };
}

function recentFilesPath(appDataDir: string): string {
  return `${appDataDir.replace(/[\\/]$/, '')}${appDataDir.includes('\\') ? '\\' : '/'}${RECENT_FILE_NAME}`;
}

/** Recently opened/saved project paths, newest first (Tauri only). */
export async function loadRecentFiles(): Promise<string[]> {
  if (!isTauri()) return [];
  try {
    const { appDataDir } = await import('@tauri-apps/api/path');
    const { exists, readTextFile } = await import('@tauri-apps/plugin-fs');
    const file = recentFilesPath(await appDataDir());
    if (!(await exists(file))) return [];
    const parsed = JSON.parse(await readTextFile(file));
    return Array.isArray(parsed) ? parsed.filter((p): p is string => typeof p === 'string') : [];
  } catch (e) {
    console.error('Could not load the recent files list', e);
    return [];
  }
}

/** Records a project path as most recent and returns the new list (Tauri only). */
export async function pushRecentFile(path: string): Promise<string[]> {
  const current = (await loadRecentFiles()).filter(p => p !== path);
  const next = [path, ...current].slice(0, RECENT_FILES_LIMIT);
  if (!isTauri()) return next;
  try {
    const { appDataDir } = await import('@tauri-apps/api/path');
    const { exists, mkdir, writeTextFile } = await import('@tauri-apps/plugin-fs');
    const dir = await appDataDir();
    if (!(await exists(dir))) await mkdir(dir, { recursive: true });
    await writeTextFile(recentFilesPath(dir), JSON.stringify(next, null, 2));
  } catch (e) {
    console.error('Could not save the recent files list', e);
  }
  return next;
}
