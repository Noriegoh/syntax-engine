// Temporary generation script for the Rust conformance target.
// Run from the repository root: npx tsx tests/conformance/rust/gen.ts
// It writes the generated Rust sources into tests/conformance/rust/src/generated
// and is deleted once the target is verified.
import fs from 'fs';

let codegen = fs.readFileSync('src/lib/codegen-rust.ts', 'utf8');
codegen = codegen.replace(
  "import rustCore from './rust-core.txt?raw';",
  "import fs from 'fs'; const rustCore = fs.readFileSync('src/lib/rust-core.txt', 'utf8');"
);
fs.writeFileSync('src/lib/codegen-rust-node.ts', codegen);

async function main() {
  const { SyntaxElement, Sort, Token, DefaultLeadingTrivia, DefaultTrailingTrivia, LiteralMatch, Element, InlinedElement, Regex } =
    await import('../../../src/lib/syntax-element.js');
  const rustNodeModule = '../../../src/lib/codegen-rust-node.js';
  const { generateModularRust, generateFullRust } = await import(rustNodeModule);

  const grammarCode = fs.readFileSync('tests/default-grammar.txt', 'utf8');
  SyntaxElement.Reset();
  const root = eval(`(function(SyntaxElement, Sort, Token, DefaultLeadingTrivia, DefaultTrailingTrivia, LiteralMatch, Element, InlinedElement, Regex) {
${grammarCode}
    return typeof root !== 'undefined' ? root : null;
  })`)(SyntaxElement, Sort, Token, DefaultLeadingTrivia, DefaultTrailingTrivia, LiteralMatch, Element, InlinedElement, Regex);
  root.autoInjectLoopBoundaries();

  const files = generateModularRust(root, {});
  fs.rmSync('tests/conformance/rust/src/generated', { recursive: true, force: true });
  fs.mkdirSync('tests/conformance/rust/src/generated', { recursive: true });
  for (const f of files) {
    fs.writeFileSync('tests/conformance/rust/src/generated/' + f.name, f.content);
    console.log('wrote', f.name, f.content.length, 'bytes');
  }

  // Smoke-test the single-file entry point as well: it must be valid Rust.
  const full = generateFullRust(root, {});
  fs.writeFileSync('tests/conformance/rust/full_mode_smoke.rs', full);
  console.log('wrote full_mode_smoke.rs', full.length, 'bytes');
}

main().finally(() => {
  if (fs.existsSync('src/lib/codegen-rust-node.ts')) fs.unlinkSync('src/lib/codegen-rust-node.ts');
});
