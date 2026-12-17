import fs from 'fs';
import { execSync } from 'child_process';

const jdk = process.argv[2];
const javac = `${jdk}\\bin\\javac.exe`;
const java = `${jdk}\\bin\\java.exe`;

// Make codegen-java.ts node-runnable (raw template import -> fs read).
let codegen = fs.readFileSync('src/lib/codegen-java.ts', 'utf8');
codegen = codegen.replace(
  "import javaCoreTemplate from './java-core.txt?raw';",
  "import fs from 'fs'; const javaCoreTemplate = fs.readFileSync('src/lib/java-core.txt', 'utf8');"
);
fs.writeFileSync('src/lib/codegen-java-node.ts', codegen);

const test = `
import fs from 'fs';
import { SyntaxElement, Element, Token, DefaultLeadingTrivia, DefaultTrailingTrivia } from '../src/lib/syntax-element.js';
import { generateJavaFiles } from '../src/lib/codegen-java-node.js';

SyntaxElement.Reset();
DefaultLeadingTrivia(/\\s+/);
const word = Element("Word").Token(/[a-z]+/);
const root = Element("root").ZeroOrMore(word).ExpectsEOF();
const files = generateJavaFiles(root, 'syntaxengine');
const outDir = 'conformance/java/src/syntaxengine';
fs.rmSync('conformance/java/src', { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });
for (const f of files) {
  fs.writeFileSync(outDir + '/' + f.name, f.content);
  console.log('wrote', f.name, f.content.split('\\n').length, 'lines');
}
`;
fs.writeFileSync('tests/test_java_generation_node.js', test);

try {
  execSync('npx tsx tests/test_java_generation_node.js', { encoding: 'utf8', stdio: 'inherit' });
  const sources = fs.readdirSync('conformance/java/src/syntaxengine').filter(f => f.endsWith('.java')).map(f => 'conformance/java/src/syntaxengine/' + f);
  console.log('Compiling with javac...');
  execSync(`"${javac}" -d conformance/java/out ${sources.join(' ')}`, { encoding: 'utf8', stdio: 'inherit' });
  console.log('Compile check passed: generated Java builds with no errors.');
} finally {
  if (fs.existsSync('src/lib/codegen-java-node.ts')) fs.unlinkSync('src/lib/codegen-java-node.ts');
  if (fs.existsSync('tests/test_java_generation_node.js')) fs.unlinkSync('tests/test_java_generation_node.js');
}
