/**
 * Grammar checkpoints: snapshots of the grammar (and test input) that can be
 * diffed against the current state and restored.
 *
 * Persisted like the rest of the workbench state: a JSON file in the app data
 * directory under Tauri, localStorage in a browser.
 */
import { readStored, writeStored } from './storage';

export interface Checkpoint {
  id: string;
  label: string;
  grammar: string;
  input: string;
  createdAt: number;
}

const FILE_NAME = 'grammar-checkpoints.json';
const STORAGE_KEY = 'syntax_engine_checkpoints';
/** Oldest checkpoints are dropped beyond this. */
export const CHECKPOINT_LIMIT = 30;

export function newCheckpoint(label: string, grammar: string, input: string): Checkpoint {
  return {
    id: Math.random().toString(36).slice(2, 10),
    label,
    grammar,
    input,
    createdAt: Date.now(),
  };
}

/** Prepends a checkpoint and trims the list to the limit. */
export function withCheckpoint(list: Checkpoint[], label: string, grammar: string, input: string): Checkpoint[] {
  const checkpoint = newCheckpoint(label, grammar, input);
  // A checkpoint equal to the newest one adds nothing.
  if (list.length > 0 && list[0].grammar === grammar && list[0].input === input) return list;
  return [checkpoint, ...list].slice(0, CHECKPOINT_LIMIT);
}

export async function loadCheckpoints(): Promise<Checkpoint[]> {
  try {
    const raw = await readStored(FILE_NAME, STORAGE_KEY);
    if (!Array.isArray(raw)) return [];
    return raw.filter((c: any) => c && typeof c.grammar === 'string' && typeof c.id === 'string');
  } catch (e) {
    console.error('Could not load the checkpoints', e);
    return [];
  }
}

export async function saveCheckpoints(checkpoints: Checkpoint[]): Promise<void> {
  try {
    await writeStored(FILE_NAME, STORAGE_KEY, checkpoints);
  } catch (e) {
    console.error('Could not save the checkpoints', e);
  }
}

// ---------------------------------------------------------------------------
// Line diff
// ---------------------------------------------------------------------------

export interface DiffLine {
  kind: 'same' | 'add' | 'remove';
  text: string;
  /** 1-based line in the checkpoint (null for added lines). */
  oldLine: number | null;
  /** 1-based line in the current text (null for removed lines). */
  newLine: number | null;
}

/**
 * Line-based diff through a longest-common-subsequence table. Fine for
 * grammars (hundreds of lines); the table is O(a * b) cells.
 */
export function lineDiff(before: string, after: string): DiffLine[] {
  const a = before.split('\n');
  const b = after.split('\n');
  const rows = a.length;
  const cols = b.length;
  // lcs[i][j] = LCS length of a[i:] and b[j:]
  const lcs: Uint32Array[] = Array.from({ length: rows + 1 }, () => new Uint32Array(cols + 1));
  for (let i = rows - 1; i >= 0; i--) {
    for (let j = cols - 1; j >= 0; j--) {
      lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
    }
  }
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < rows && j < cols) {
    if (a[i] === b[j]) {
      out.push({ kind: 'same', text: a[i], oldLine: i + 1, newLine: j + 1 });
      i++;
      j++;
    } else if (lcs[i + 1][j] >= lcs[i][j + 1]) {
      out.push({ kind: 'remove', text: a[i], oldLine: i + 1, newLine: null });
      i++;
    } else {
      out.push({ kind: 'add', text: b[j], oldLine: null, newLine: j + 1 });
      j++;
    }
  }
  for (; i < rows; i++) out.push({ kind: 'remove', text: a[i], oldLine: i + 1, newLine: null });
  for (; j < cols; j++) out.push({ kind: 'add', text: b[j], oldLine: null, newLine: j + 1 });
  return out;
}
