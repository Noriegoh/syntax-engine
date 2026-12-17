/**
 * Generates the default shader grammar for every codegen target and prints
 * output hashes, so a refactor can be verified as byte-identical.
 *
 * The emitters import their runtime template with Vite's `?raw` suffix, which
 * plain tsx cannot load, so node-compatible copies are written next to them
 * (and removed afterwards).
 *
 * Usage: npx tsx tests/gen_all_targets.ts [--compile]
 */
import fs from 'fs';
import { execSync } from 'child_process';
import { createHash } from 'crypto';
import {
  SyntaxElement, Sort, Token, DefaultLeadingTrivia, DefaultTrailingTrivia,
  LiteralMatch, Element, InlinedElement, Regex
} from '../src/lib/syntax-element.js';

const compile = process.argv.includes('--compile');
const jdk = process.env.JDK_HOME;
const vc = 'C:\\Program Files (x86)\\Microsoft Visual Studio\\18\\BuildTools\\VC\\Auxiliary\\Build\\vcvars64.bat';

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

function hash(content: string): string {
  return createHash('md5').update(content).digest('hex').toUpperCase().slice(0, 12);
}

const grammarCode = fs.readFileSync('src/components/default-grammar.txt', 'utf8');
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
  const variants: string[] = [];
  try {
    // C#
    const csNode = nodeVariant('codegen-cs.ts', 'csharp-core.txt');
    variants.push(csNode);
    const cs = await import(`../src/lib/${csNode.split('/').pop()!.replace('.ts', '')}.js`);
    const csCode = cs.generateFullCSharp(buildRoot(), 'SyntaxEngine', true);
    fs.writeFileSync('generated.cs', csCode);
    console.log(`C#    ${hash(csCode)} (${csCode.split('\n').length} lines)`);

    // Java
    const javaNode = nodeVariant('codegen-java.ts', 'java-core.txt');
    variants.push(javaNode);
    const java = await import(`../src/lib/${javaNode.split('/').pop()!.replace('.ts', '')}.js`);
    const javaFiles = java.generateModularJava(buildRoot(), { package: 'syntaxengine', includeProfiler: true });
    fs.rmSync('conformance/java/src', { recursive: true, force: true });
    fs.mkdirSync('conformance/java/src/syntaxengine', { recursive: true });
    for (const f of javaFiles) fs.writeFileSync('conformance/java/src/syntaxengine/' + f.name, f.content);
    const javaHash = createHash('md5').update(javaFiles.map((f: any) => f.name + f.content).join('\n')).digest('hex').toUpperCase().slice(0, 12);
    console.log(`Java  ${javaHash} (${javaFiles.length} files)`);

    // C++
    const cppNode = nodeVariant('codegen-cpp.ts', 'cpp-core.txt');
    variants.push(cppNode);
    const cpp = await import(`../src/lib/${cppNode.split('/').pop()!.replace('.ts', '')}.js`);
    const cppFiles = cpp.generateModularCpp(buildRoot(), { namespace: 'syntaxengine' });
    fs.rmSync('conformance/cpp/src', { recursive: true, force: true });
    fs.mkdirSync('conformance/cpp/src', { recursive: true });
    for (const f of cppFiles) fs.writeFileSync('conformance/cpp/src/' + f.name, f.content);
    const cppHash = createHash('md5').update(cppFiles.map((f: any) => f.name + f.content).join('\n')).digest('hex').toUpperCase().slice(0, 12);
    console.log(`C++   ${cppHash} (${cppFiles.length} files)`);

    // Go
    const goNode = nodeVariant('codegen-go.ts', 'go-core.txt');
    variants.push(goNode);
    const go = await import(`../src/lib/${goNode.split('/').pop()!.replace('.ts', '')}.js`);
    const goFiles = go.generateModularGo(buildRoot(), { package: 'syntaxengine' });
    fs.rmSync('conformance/go/src', { recursive: true, force: true });
    fs.mkdirSync('conformance/go/src', { recursive: true });
    for (const f of goFiles) fs.writeFileSync('conformance/go/src/' + f.name, f.content);
    const goHash = createHash('md5').update(goFiles.map((f: any) => f.name + f.content).join('\n')).digest('hex').toUpperCase().slice(0, 12);
    console.log(`Go    ${goHash} (${goFiles.length} files)`);
  } finally {
    for (const v of variants) if (fs.existsSync(v)) fs.unlinkSync(v);
  }

  if (compile) {
    if (!jdk) throw new Error('JDK_HOME is required for --compile');
    console.log('\nCompiling...');
    const javaSources = fs.readdirSync('conformance/java/src/syntaxengine').filter(f => f.endsWith('.java')).map(f => 'conformance/java/src/syntaxengine/' + f);
    execSync(`"${jdk}\\bin\\javac.exe" -d conformance/java/out ${javaSources.join(' ')} conformance/java/driver/Conformance.java 2>&1`, { shell: 'cmd.exe' });
    console.log('javac ok');
    execSync(`cmd /c "call \"${vc}\" >nul && cd /d ${process.cwd()}\\conformance\\cpp && cl /nologo /EHsc /std:c++20 /bigobj /O2 main.cpp /Fe:build\\cpp_check.exe"`, { stdio: 'inherit' });
    console.log('MSVC ok');
    fs.mkdirSync('conformance/go/src/driver', { recursive: true });
    fs.copyFileSync('conformance/go/driver/main.go', 'conformance/go/src/driver/main.go');
    fs.writeFileSync('conformance/go/src/go.mod', 'module syntaxengine\n\ngo 1.23\n');
    execSync('go build -o driver/conformance.exe ./driver', { cwd: 'conformance/go/src', stdio: 'inherit' });
    console.log('go build ok');

    // Cross-target dump comparison: every target must produce the same tree,
    // offsets and recovered offsets as the C# engine (the TS-verified reference).
    console.log('\nComparing --dump output against C#...');
    const inputs = fs.readdirSync('conformance/inputs').filter(f => f.endsWith('.txt')).sort();
    let mismatches = 0;
    for (const file of inputs) {
      const input = `conformance/inputs/${file}`;
      const cs = JSON.parse(execSync(`dotnet conformance/csharp/bin/Release/net10.0/Conformance.dll --dump ${input}`, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }));
      const runners: [string, string][] = [
        ['Java', execSync(`"${jdk}\\bin\\java.exe" -cp conformance/java/out syntaxengine.Conformance --dump ${input}`, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })],
        ['C++', execSync(`conformance\\cpp\\build\\cpp_check.exe --dump ${input}`, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })],
        ['Go', execSync(`conformance\\go\\src\\driver\\conformance.exe --dump ${input}`, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })],
      ];
      for (const [target, raw] of runners) {
        const other = JSON.parse(raw);
        const diff = compareDumps(cs, other);
        if (diff) {
          mismatches++;
          console.log(`FAIL ${target} ${file}: ${diff}`);
        } else {
          console.log(`ok   ${target} ${file}`);
        }
      }
    }
    console.log(mismatches === 0 ? 'cross-target dumps: all match C#' : `cross-target dumps: ${mismatches} mismatch(es)`);
    if (mismatches > 0) process.exitCode = 1;
  }
}

/**
 * Same normalization as the C# harness: grammar element names are kept (the
 * meaningful structural identity), internal node names collapse to 'node' or
 * 'leaf', null child slots are dropped and error-node text is ignored.
 */
function compareDumps(a: any, b: any): string | null {
  const norm = (n: any): any => {
    if (!n) return null;
    const isElem = /^[A-Z][a-zA-Z0-9]*$/.test(n.t) && n.t !== 'None' && n.t !== 'String';
    return { t: isElem ? n.t.toLowerCase() : (n.c && n.c.length ? 'node' : 'leaf'), w: n.w, v: n.v, c: (n.c ?? []).map(norm) };
  };
  const walk = (x: any, y: any, path: string): string | null => {
    if (x == null || y == null) return x === y ? null : `${path}: ${JSON.stringify(x)?.slice(0, 80)} vs ${JSON.stringify(y)?.slice(0, 80)}`;
    if (x.t !== y.t || x.w !== y.w || x.v !== y.v) return `${path}: ${JSON.stringify(x).slice(0, 100)} vs ${JSON.stringify(y).slice(0, 100)}`;
    if (x.c.length !== y.c.length) return `${path}: child count ${x.c.length} vs ${y.c.length}`;
    for (let i = 0; i < x.c.length; i++) {
      const d = walk(x.c[i], y.c[i], `${path}/${i}`);
      if (d) return d;
    }
    return null;
  };
  if (a.newOffset !== b.newOffset) return `newOffset ${a.newOffset} vs ${b.newOffset}`;
  if (JSON.stringify(a.recovered) !== JSON.stringify(b.recovered)) return `recovered ${JSON.stringify(a.recovered)} vs ${JSON.stringify(b.recovered)}`;
  return walk(norm(a.tree), norm(b.tree), 'root');
}

main().catch(e => { console.error(e); process.exit(1); });
