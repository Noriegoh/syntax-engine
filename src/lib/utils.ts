import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

let lastRuleId = 0;
const ruleKeyToId = new Map<string, number>();

function getRuleKey(rule: any): string {
  if (rule === null || rule === undefined) return "null";
  if (rule instanceof RegExp) {
    return `regex:${rule.source}///${rule.flags}`;
  }
  if (typeof rule === 'object' && 'name' in rule && 'rules' in rule) {
    return `element:${rule.name}`;
  }
  if (Array.isArray(rule)) {
    return `[${rule.map(r => getRuleKey(r)).join(",")}]`;
  }
  if (typeof rule === 'object') {
    if ('type' in rule) {
      const parts: string[] = [rule.type];
      if (rule.value !== undefined) {
        parts.push(getRuleKey(rule.value));
      }
      if (rule.isToken) {
        parts.push("isToken:true");
      }
      if (rule.primitiveType) {
        parts.push(`primitiveType:${rule.primitiveType}`);
      }
      if (rule.customErrorMessage) {
        parts.push(`err:${rule.customErrorMessage}`);
      }
      if (rule.requiredIndices) {
        parts.push(`req:[${Array.from(rule.requiredIndices).join(",")}]`);
      }
      return parts.join("|");
    } else {
      const keys = Object.keys(rule).sort();
      return `{${keys.map(k => `${k}:${getRuleKey((rule as any)[k])}`).join(",")}}`;
    }
  }
  return String(rule);
}

function hashString(str: string): number {
  let hash = 2166136261;
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) & 0x3fffffff; // 30-bit positive hash
}

export function getDeterministicRuleId(rule: any): number {
  const key = getRuleKey(rule);
  let id = ruleKeyToId.get(key);
  if (id === undefined) {
    lastRuleId++;
    id = lastRuleId;
    ruleKeyToId.set(key, id);
  }
  return id;
}

export function nextRuleId(rule?: any): number {
  if (rule === undefined) {
    lastRuleId++;
    return lastRuleId;
  }
  return getDeterministicRuleId(rule);
}

const stickyCache = new WeakMap<RegExp, RegExp>();

export function matchRegex(pattern: RegExp, text: string, offset: number): string[] | null {
  let sticky = stickyCache.get(pattern);
  if (sticky === undefined) {
    let source = pattern.source;
    if (source.startsWith('^')) {
      source = source.slice(1);
    }
    let flags = pattern.flags;
    if (!flags.includes('y')) {
      flags += 'y';
    }
    try {
      sticky = new RegExp(source, flags);
      stickyCache.set(pattern, sticky);
    } catch (e) {
      sticky = null;
    }
  }

  if (sticky) {
    sticky.lastIndex = offset;
    const match = sticky.exec(text);
    if (match) {
      return match;
    }
    return null;
  }

  // Fallback
  const remaining = text.slice(offset);
  const source = pattern.source.startsWith('^') ? pattern.source : '^(?:' + pattern.source + ')';
  const anchoredRegex = new RegExp(source, pattern.flags);
  const match = remaining.match(anchoredRegex);
  return match;
}

export const WS_REGEX = /\s+/;

export function findDiff(oldStr: string, newStr: string): { editOffset: number; removedLength: number; insertedText: string } {
  let prefix = 0;
  while (prefix < oldStr.length && prefix < newStr.length && oldStr[prefix] === newStr[prefix]) {
    prefix++;
  }

  const oldSuffix = oldStr.slice(prefix);
  const newSuffix = newStr.slice(prefix);

  let oldLen = oldSuffix.length;
  let newLen = newSuffix.length;
  let suffix = 0;
  while (suffix < oldLen && suffix < newLen && oldSuffix[oldLen - 1 - suffix] === newSuffix[newLen - 1 - suffix]) {
    suffix++;
  }

  const removedLength = oldLen - suffix;
  const insertedText = newSuffix.slice(0, newLen - suffix);

  return {
    editOffset: prefix,
    removedLength,
    insertedText
  };
}

/**
 * Checks if a RegExp is a simple word pattern with case-insensitive /i flag and no regex special chars.
 */
export function isSimpleCaseInsensitiveRegex(pattern: any): boolean {
  if (!(pattern instanceof RegExp)) return false;
  if (!pattern.flags.includes('i')) return false;
  return !/[\\^$*+?.()|[\]{}]/.test(pattern.source);
}

