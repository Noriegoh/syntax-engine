/**
 * TEMPORARY generation script for the Python conformance target (deleted when
 * the port is done). Mirrors tests/gen_all_targets.ts: it builds the default
 * shader grammar and emits only the Python target into tests/conformance/python/generated.
 *
 * The emitter imports its runtime template with Vite's `?raw` suffix, which
 * plain tsx cannot load, so a node-compatible copy is written next to it (and
 * removed afterwards).
 *
 * Usage: npx tsx tests/conformance/python/gen_python.ts
 */
import fs from 'fs';
import {
  SyntaxElement, Sort, Token, DefaultLeadingTrivia, DefaultTrailingTrivia,
  LiteralMatch, Element, InlinedElement, Regex
} from '../../../src/lib/syntax-element.js';

function nodeVariant(emitter: string, template: string): string {
  const src = `src/lib/${emitter}`;
  const out = `src/lib/${emitter.replace('.ts', '-node.ts')}`;
  let code = fs.readFileSync(src, 'utf8');
  const importLine = code.match(/import \w+ from '\.\/[\w-]+\.txt\?raw';/);
  if (!importLine) return src;
  const varName = importLine[0].match(/import (\w+)/)![1];
  code = code.replace(importLine[0], `import fs from 'fs'; const ${varName} = fs.readFileSync('src/lib/${template}', 'utf8');`);
  fs.writeFileSync(out, code);
  return out;
}

const grammarCode = fs.readFileSync('tests/default-grammar.txt', 'utf8');
function buildRoot(): SyntaxElement {
  SyntaxElement.Reset();
  const root = eval(`(function(SyntaxElement, Sort, Token, DefaultLeadingTrivia, DefaultTrailingTrivia, LiteralMatch, Element, InlinedElement, Regex) {
${grammarCode}
    return typeof root !== 'undefined' ? root : null;
  })`)(SyntaxElement, Sort, Token, DefaultLeadingTrivia, DefaultTrailingTrivia, LiteralMatch, Element, InlinedElement, Regex);
  root.autoInjectLoopBoundaries();
  return root;
}

async function main() {
  const pyNode = nodeVariant('codegen-python.ts', 'python-core.txt');
  try {
    const py = await import(`../../../src/lib/${pyNode.split('/').pop()!.replace('.ts', '')}.js`);
    const files = py.generateModularPython(buildRoot(), { package: 'syntaxengine', includeProfiler: false });
    fs.rmSync('tests/conformance/python/generated', { recursive: true, force: true });
    fs.mkdirSync('tests/conformance/python/generated', { recursive: true });
    for (const f of files) {
      fs.writeFileSync('tests/conformance/python/generated/' + f.name, f.content);
      console.log(`${f.name}: ${f.content.split('\n').length} lines`);
    }

    // Single-file variant (generateFullPython).
    const full = py.generateFullPython(buildRoot(), { package: 'syntaxengine', includeProfiler: false });
    fs.rmSync('tests/conformance/python/generated_full', { recursive: true, force: true });
    fs.mkdirSync('tests/conformance/python/generated_full', { recursive: true });
    fs.writeFileSync('tests/conformance/python/generated_full/syntaxengine.py', full);
    console.log(`full: ${full.split('\n').length} lines`);

    // Profiler-enabled variant (exercises the __PROFILER_ markers).
    const profFiles = py.generateModularPython(buildRoot(), { package: 'syntaxengine', includeProfiler: true });
    fs.rmSync('tests/conformance/python/generated_profiler', { recursive: true, force: true });
    fs.mkdirSync('tests/conformance/python/generated_profiler', { recursive: true });
    for (const f of profFiles) {
      fs.writeFileSync('tests/conformance/python/generated_profiler/' + f.name, f.content);
      console.log(`profiler ${f.name}: ${f.content.split('\n').length} lines`);
    }
  } finally {
    if (fs.existsSync(pyNode)) fs.unlinkSync(pyNode);
  }
}

main().catch(e => { console.error(e); process.exit(1); });
