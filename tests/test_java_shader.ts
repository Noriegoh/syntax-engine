import fs from 'fs';
import path from 'path';
import { execSync } from 'child_process';

const jdk = process.argv[2];

let codegen = fs.readFileSync('src/lib/codegen-java.ts', 'utf8');
codegen = codegen.replace(
  "import javaCoreTemplate from './java-core.txt?raw';",
  "import fs from 'fs'; const javaCoreTemplate = fs.readFileSync('src/lib/java-core.txt', 'utf8');"
);
fs.writeFileSync('src/lib/codegen-java-node.ts', codegen);

const test = `
import fs from 'fs';
import { SyntaxElement, Sort, Token, DefaultLeadingTrivia, DefaultTrailingTrivia, LiteralMatch, Element, InlinedElement, Regex } from '../src/lib/syntax-element.js';
import { generateModularJava } from '../src/lib/codegen-java-node.js';

const grammarCode = fs.readFileSync('tests/default-grammar.txt', 'utf8');
SyntaxElement.Reset();
const root = eval('(function(SyntaxElement, Sort, Token, DefaultLeadingTrivia, DefaultTrailingTrivia, LiteralMatch, Element, InlinedElement, Regex) {\\n' + grammarCode + '\\n    return typeof root !== "undefined" ? root : null;\\n  })')(SyntaxElement, Sort, Token, DefaultLeadingTrivia, DefaultTrailingTrivia, LiteralMatch, Element, InlinedElement, Regex);
root.autoInjectLoopBoundaries();
// Profiler on so the Java output matches the committed baseline harness behavior.
const files = generateModularJava(root, { package: 'syntaxengine', includeProfiler: true });
fs.rmSync('tests/conformance/java/src', { recursive: true, force: true });
for (const f of files) {
  const full = 'tests/conformance/java/src/' + f.name;
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, f.content);
}
console.log('generated', files.length, 'files');
`;
fs.writeFileSync('tests/tmp_gen_java.ts', test);
try {
  execSync('npx tsx tests/tmp_gen_java.ts', { stdio: 'inherit' });
} finally {
  fs.unlinkSync('tests/tmp_gen_java.ts');
  fs.unlinkSync('src/lib/codegen-java-node.ts');
}
