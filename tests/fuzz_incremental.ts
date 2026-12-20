/**
 * Incremental invariant fuzz test.
 *
 * Applies random edit scripts to the default grammar's shader input and, after
 * every edit, checks that each incremental mode produces exactly the same
 * result as a fresh full parse (tree shape, offsets and error message text).
 *
 * Run with: npx tsx tests/fuzz_incremental.ts [--steps N] [--seeds N]
 */
import fs from 'fs';
import { SyntaxElement, Sort, Token, DefaultLeadingTrivia, DefaultTrailingTrivia, LiteralMatch, Element, InlinedElement, Regex } from '../src/lib/syntax-element';
import { IncrementalParser, ParserOptions, IncrementalMode } from '../src/lib/spatial-index';

const args = process.argv.slice(2);
function argValue(name: string, fallback: number): number {
  const idx = args.indexOf(name);
  return idx !== -1 && args[idx + 1] ? parseInt(args[idx + 1], 10) : fallback;
}
const STEPS = argValue('--steps', 60);
const SEED_COUNT = argValue('--seeds', 2);

function loadRoot(): SyntaxElement {
  const grammarCode = fs.readFileSync('tests/default-grammar.txt', 'utf8');
  SyntaxElement.Reset();
  const root = eval(`(function(SyntaxElement, Sort, Token, DefaultLeadingTrivia, DefaultTrailingTrivia, LiteralMatch, Element, InlinedElement, Regex) {
${grammarCode}
    return typeof root !== 'undefined' ? root : null;
  })`)(SyntaxElement, Sort, Token, DefaultLeadingTrivia, DefaultTrailingTrivia, LiteralMatch, Element, InlinedElement, Regex);
  if (!(root instanceof SyntaxElement)) throw new Error('default grammar did not produce a root element');
  return root;
}

function mkCtx() {
  return { maxOffset: -1, maxError: null, expectedPaths: [], expectedRules: [], recoveredErrors: [], cacheHits: 0, cacheMisses: 0, profile: false };
}

// mulberry32 - small deterministic PRNG so failures are reproducible by seed.
function makeRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const BASE_INPUTS = [
  [
    'Shader "Custom/MyAwesomeShader" {',
    '    Properties {',
    '        _Color ("Main Color", Color) = (1,1,1,1)',
    '        _MainTex ("Texture", 2D) = "white" {}',
    '    }',
    '    SubShader {',
    '        Tags { "RenderType"="Opaque" "Queue"="Geometry" }',
    '        LOD 100',
    '        Pass {',
    '            ZWrite On',
    '            Blend SrcAlpha OneMinusSrcAlpha',
    '            Cull Back',
    '        }',
    '    }',
    '}'
  ].join('\n'),
  'Shader "Broken" {\n    SubShader {\n        Pass {\n            Blend SrcAlpha Nope\n        }\n    }\n}',
  'Shader "Tiny" { SubShader { Pass { Cull Off } } }'
];

const SINGLE_CHARS = [' ', '\n', '\t', 'a', 'Z', '0', '5', '.', '-', '"', '{', '}', '(', ')', '[', ']', ',', ':', ';', '/', '#', '_'];
const WORDS = ['Pass', 'Blend', 'SubShader', 'Tags', 'Cull', 'Off', 'On', 'Shader', 'Category', 'Fallback', 'GrabPass', 'UsePass', 'ColorMask', 'RGBA', 'Stencil', 'Properties'];

function makeEdit(text: string, rng: () => number): { editOffset: number; removedLength: number; insertedText: string } {
  const offset = Math.floor(rng() * (text.length + 1));
  const roll = rng();
  const insertedText = rng() < 0.5
    ? SINGLE_CHARS[Math.floor(rng() * SINGLE_CHARS.length)]
    : WORDS[Math.floor(rng() * WORDS.length)];
  const maxRemoved = Math.min(4, text.length - offset);
  const removedLength = roll < 0.4 ? 0 : (maxRemoved > 0 ? 1 + Math.floor(rng() * maxRemoved) : 0);
  return { editOffset: offset, removedLength, insertedText };
}

function applyEdit(text: string, edit: { editOffset: number; removedLength: number; insertedText: string }): string {
  return text.slice(0, edit.editOffset) + edit.insertedText + text.slice(edit.editOffset + edit.removedLength);
}

function serialize(node: any): any {
  if (!node) return null;
  if (node.type !== undefined && node.width !== undefined) {
    const v = node.value;
    return [node.type, node.width, Array.isArray(v) ? v.map(serialize) : serialize(v)];
  }
  return node;
}

function firstDiff(got: any, want: any, path: string): string | null {
  if (got === want) return null;
  if (got === null || got === undefined || want === null || want === undefined) {
    return `${path}: got ${JSON.stringify(got)} want ${JSON.stringify(want)}`;
  }
  if (Array.isArray(got) && Array.isArray(want)) {
    if (got.length !== want.length) return `${path}: length ${got.length} != ${want.length}`;
    for (let i = 0; i < got.length; i++) {
      const d = firstDiff(got[i], want[i], `${path}[${i}]`);
      if (d) return d;
    }
    return null;
  }
  if (typeof got === 'object' && typeof want === 'object') {
    const keys = new Set([...Object.keys(got), ...Object.keys(want)]);
    for (const k of keys) {
      const d = firstDiff(got[k], want[k], `${path}.${k}`);
      if (d) return d;
    }
    return null;
  }
  return `${path}: got ${JSON.stringify(got)} want ${JSON.stringify(want)}`;
}

function resultFingerprint(res: any): any {
  return {
    error: res.error ?? null,
    newOffset: res.newOffset,
    tree: serialize(res.ast?.green ?? res.ast)
  };
}

function main(): number {
  const root = loadRoot();
  const modes = [IncrementalMode.PackratMemo, IncrementalMode.Convergence, IncrementalMode.Both];
  let failures = 0;
  let runs = 0;

  for (const mode of modes) {
    for (let seed = 1; seed <= SEED_COUNT; seed++) {
      runs++;
      const rng = makeRng(seed * 7919 + mode);
      let text = BASE_INPUTS[(seed - 1) % BASE_INPUTS.length];
      const parser = new IncrementalParser(new ParserOptions(mode));
      let incrementalRes = parser.parse(root, text, mkCtx(), []);
      let failedAt = -1;
      let detail = '';

      for (let step = 0; step < STEPS; step++) {
        // Batch a few edits into one parse call, the way the workbench does when
        // keystrokes arrive within one debounce window. Edit offsets are in the
        // coordinates of the document after the preceding edits, as CodeMirror
        // reports them.
        const batchSize = 1 + Math.floor(rng() * 3);
        const batched: { editOffset: number; removedLength: number; insertedText: string }[] = [];
        for (let b = 0; b < batchSize; b++) {
          const edit = makeEdit(text, rng);
          text = applyEdit(text, edit);
          batched.push(edit);
        }
        incrementalRes = parser.parse(root, text, mkCtx(), batched);
        const freshRes = new IncrementalParser(new ParserOptions(IncrementalMode.None)).parse(root, text, mkCtx(), []);
        const diff = firstDiff(resultFingerprint(incrementalRes), resultFingerprint(freshRes), 'result');
        if (diff) {
          failedAt = step;
          detail = diff;
          break;
        }
      }

      if (failedAt === -1) {
        console.log(`  ok   ${IncrementalMode[mode].padEnd(12)} seed=${seed}`);
      } else {
        failures++;
        console.log(`  FAIL ${IncrementalMode[mode].padEnd(12)} seed=${seed} step=${failedAt}`);
        console.log(`       ${detail}`);
        console.log(`       text: ${JSON.stringify(text)}`);
      }
    }
  }

  // Deterministic regression: an empty document is a valid parsed state, and
  // must not make the next parse take the first-parse fast path with a stale
  // memo (which reused the empty document's failure and kept its error).
  for (const mode of modes) {
    runs++;
    const parser = new IncrementalParser(new ParserOptions(mode));
    parser.parse(root, BASE_INPUTS[0], mkCtx(), []);
    parser.parse(root, '', mkCtx(), [{ editOffset: 0, removedLength: BASE_INPUTS[0].length, insertedText: '' }]);
    const retypedText = BASE_INPUTS[2];
    const retyped = parser.parse(root, retypedText, mkCtx(), [{ editOffset: 0, removedLength: 0, insertedText: retypedText }]);
    const fresh = new IncrementalParser(new ParserOptions(IncrementalMode.None)).parse(root, retypedText, mkCtx(), []);
    const diff = firstDiff(resultFingerprint(retyped), resultFingerprint(fresh), 'empty-then-retype');
    if (diff) {
      failures++;
      console.log(`  FAIL empty-then-retype ${IncrementalMode[mode].padEnd(12)} ${diff}`);
    } else {
      console.log(`  ok   empty-then-retype ${IncrementalMode[mode].padEnd(12)}`);
    }
  }

  console.log(`\n${runs - failures}/${runs} runs passed (${STEPS} edits each)`);
  return failures === 0 ? 0 : 1;
}

process.exit(main());
