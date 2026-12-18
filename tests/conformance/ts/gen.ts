// Temporary generation script for the TS target (deleted when done).
// Copies the buildRoot approach of tests/gen_all_targets.ts without touching
// that shared file, then emits tests/conformance/ts/generated/.
import fs from 'fs';
import {
  SyntaxElement, Sort, Token, DefaultLeadingTrivia, DefaultTrailingTrivia,
  LiteralMatch, Element, InlinedElement, Regex
} from '../../../src/lib/syntax-element.js';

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
  // Vite's `?raw` import is not available under tsx: write a node variant of
  // the emitter next to the emitter (like tests/gen_all_targets.ts does) and
  // import that instead.
  const src = 'src/lib/codegen-ts.ts';
  const out = 'src/lib/codegen-ts-node.ts';
  let code = fs.readFileSync(src, 'utf8');
  const importLine = code.match(/import \w+ from '\.\/[\w-]+\.txt\?raw';/);
  if (!importLine) throw new Error('raw template import not found in codegen-ts.ts');
  const varName = importLine[0].match(/import (\w+)/)![1];
  code = code.replace(importLine[0], `import fs from 'fs'; const ${varName} = fs.readFileSync('src/lib/ts-core.txt', 'utf8');`);
  fs.writeFileSync(out, code);
  try {
    const tsNodeModule = '../../../src/lib/codegen-ts-node.js';
    const mod = await import(tsNodeModule);
    const includeProfiler = process.argv.includes('--profiler');
    if (process.argv.includes('--full')) {
      const content = mod.generateFullTS(buildRoot(), { namespace: 'SyntaxEngine', includeProfiler });
      fs.rmSync('tests/conformance/ts/generated-full', { recursive: true, force: true });
      fs.mkdirSync('tests/conformance/ts/generated-full', { recursive: true });
      fs.writeFileSync('tests/conformance/ts/generated-full/SyntaxEngine.ts', content);
      console.log(`SyntaxEngine.ts (${content.split('\n').length} lines)`);
      return;
    }
    const files = mod.generateModularTS(buildRoot(), { namespace: 'SyntaxEngine', includeProfiler });
    fs.rmSync('tests/conformance/ts/generated', { recursive: true, force: true });
    fs.mkdirSync('tests/conformance/ts/generated', { recursive: true });
    for (const f of files) fs.writeFileSync('tests/conformance/ts/generated/' + f.name, f.content);
    console.log(files.map((f: any) => `${f.name} (${f.content.split('\n').length} lines)`).join('\n'));
  } finally {
    if (fs.existsSync(out)) fs.unlinkSync(out);
  }
}
main().catch(e => { console.error(e); process.exit(1); });
