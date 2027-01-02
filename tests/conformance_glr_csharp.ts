/**
 * Cross-language GLR conformance harness: TS `parseLr()` vs generated C# GLR.
 *
 * Generates the C# GLR parser (with `includeCoreBridge: true`) plus the shared
 * `SyntaxEngine.Core` runtime into `.tmp/conformance-glr-cs/`, compiles it with
 * `dotnet build -c Release`, then verifies:
 * 1. Exact tree dump parity (excl. EOF sentinel) on clean parses.
 * 2. Offset, ok flag, and recovered error count parity on error inputs.
 * 3. CSTQuery match count parity between TS `protoToRedNode()` and C# `ToRedNode()`.
 * 4. Incremental subtree reuse parity in C# (`GlrReuseIndex.Build`).
 *
 * Run with: npm run test:conformance-glr
 */
import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import { pathToFileURL } from 'url';
import {
  SyntaxElement, Sort, Token, DefaultLeadingTrivia, DefaultTrailingTrivia,
  LiteralMatch, Element, InlinedElement, Regex,
} from '../src/lib/syntax-element.js';
import { LrGrammar, buildLrTable, parseLr, dumpProtoTree, protoToRedNode } from '../src/lib/lr-parser.js';
import { CSTQuery } from '../src/lib/query.js';

const REPO_ROOT = path.resolve('.');
const OUT_DIR = path.join(REPO_ROOT, '.tmp', 'conformance-glr-cs');
const INPUTS_DIR = path.join(REPO_ROOT, 'tests', 'conformance', 'inputs');

const QUERIES = [
  '(TagEntry)',
  '(TagsBlock .. (TagEntry) @t)',
  '(PassBlock .. (BlendCommand) @b)',
  '(SubShaderBlock (_) @child)',
];

async function loadGenerateGlrCSharp(): Promise<any> {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'src/lib/codegen-glr-cs.ts'), 'utf8');
  const nodePath = path.join(REPO_ROOT, 'src/lib/codegen-glr-cs-node.ts');
  fs.writeFileSync(
    nodePath,
    src.replace(
      "import csharpGlrCoreTemplate from './csharp-glr-core.txt?raw';",
      "import fs from 'fs'; const csharpGlrCoreTemplate = fs.readFileSync('src/lib/csharp-glr-core.txt', 'utf8');",
    ),
  );
  try {
    const mod = await import(pathToFileURL(nodePath).href);
    return mod.generateGlrCSharp;
  } finally {
    fs.rmSync(nodePath, { force: true });
  }
}

function loadShaderRoot(): SyntaxElement {
  const raw = fs.readFileSync(path.join(REPO_ROOT, 'tests/default-grammar.txt'), 'utf8');
  SyntaxElement.Reset();
  const root = eval(`(function(SyntaxElement, Sort, Token, DefaultLeadingTrivia, DefaultTrailingTrivia, LiteralMatch, Element, InlinedElement, Regex) {
${raw}
    return typeof root !== 'undefined' ? root : null;
  })`)(SyntaxElement, Sort, Token, DefaultLeadingTrivia, DefaultTrailingTrivia, LiteralMatch, Element, InlinedElement, Regex);
  if (!(root instanceof SyntaxElement)) throw new Error('Grammar did not define root');
  return root;
}

function stripEof(dump: string): string {
  return dump
    .replace(/\r\n/g, '\n')
    .trimEnd()
    .split('\n')
    .filter(l => !l.trim().startsWith('EOF '))
    .join('\n');
}

function writeProject(csGlrCode: string) {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const sharedCore = fs.readFileSync(path.join(REPO_ROOT, 'src/lib/csharp-core.txt'), 'utf8');
  const glrCore = fs.readFileSync(path.join(REPO_ROOT, 'src/lib/csharp-glr-core.txt'), 'utf8');
  fs.writeFileSync(path.join(OUT_DIR, 'SyntaxEngineCore.cs'), sharedCore);
  fs.writeFileSync(path.join(OUT_DIR, 'SyntaxEngineGlrCore.cs'), glrCore);
  fs.writeFileSync(path.join(OUT_DIR, 'ShaderBodyGlr.cs'), csGlrCode);
  fs.writeFileSync(path.join(OUT_DIR, 'GlrConformance.csproj'), `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <OutputType>Exe</OutputType>
    <TargetFramework>net10.0</TargetFramework>
    <ImplicitUsings>disable</ImplicitUsings>
    <Nullable>disable</Nullable>
  </PropertyGroup>
</Project>
`);
  fs.writeFileSync(path.join(OUT_DIR, 'Program.cs'), `using System;
using System.IO;
using SyntaxEngine.Core;
using SyntaxEngine.Core.Glr;

class Program
{
    static int Main(string[] args)
    {
        var mode = args[0];
        var text = File.ReadAllText(args[1]).Replace("\\r\\n", "\\n");
        var doc = new StringTextDocument(text);
        if (mode == "--meta")
        {
            var res = ShaderBodyParser.Parse(doc);
            Console.WriteLine($"{res.Ok}|{res.Offset}|{res.Errors.Count}|{res.Forks}|{res.Merges}");
            return 0;
        }
        if (mode == "--dump")
        {
            var res = ShaderBodyParser.Parse(doc);
            Console.Write(res.Node != null ? res.Node.Dump() : "<null>");
            return res.Ok ? 0 : 1;
        }
        if (mode == "--query")
        {
            var res = ShaderBodyParser.Parse(doc);
            var red = res.Node.ToRedNode();
            for (int i = 2; i < args.Length; i++)
            {
                var q = new CSTQuery(args[i]);
                Console.WriteLine(q.Run(red).Count);
            }
            return 0;
        }
        if (mode == "--reuse")
        {
            var res0 = ShaderBodyParser.Parse(doc);
            var edits = new[] { ("Queue", "RenderType"), ("1.0", "2.5"), ("Off", "Back") };
            var curText = text;
            var curNode = res0.Node;
            foreach (var (from, to) in edits)
            {
                int idx = curText.IndexOf(from, StringComparison.Ordinal);
                if (idx < 0) continue;
                var nextText = curText.Substring(0, idx) + to + curText.Substring(idx + from.Length);
                var nextDoc = new StringTextDocument(nextText);
                var reuse = GlrReuseIndex.Build(curNode, ShaderBodyParser.Table, idx, idx + from.Length, idx + to.Length);
                var inc = ShaderBodyParser.Parse(nextDoc, reuse);
                var fresh = ShaderBodyParser.Parse(nextDoc);
                bool same = inc.Node.Dump() == fresh.Node.Dump();
                Console.WriteLine($"{from}->{to}|same={same}|reused={inc.ReusedSubtrees}");
                if (!same) return 2;
                curText = nextText;
                curNode = inc.Node;
            }
            return 0;
        }
        Console.Error.WriteLine($"Unknown mode: {mode}");
        return 1;
    }
}
`);
}

async function main() {
  const generateGlrCSharp = await loadGenerateGlrCSharp();
  const root = loadShaderRoot();
  const grammar = new LrGrammar(root);
  const table = buildLrTable(grammar);

  console.log('Generating C# GLR parser...');
  const csCode = generateGlrCSharp(root, 'SyntaxEngine.Core.Glr', { includeCoreBridge: true, omitCoreRuntime: true });
  writeProject(csCode);

  console.log('Building C# GLR conformance project...');
  execFileSync('dotnet', ['build', OUT_DIR, '-c', 'Release', '--nologo', '-v', 'q'], { stdio: 'inherit' });
  const dll = path.join(OUT_DIR, 'bin', 'Release', 'net10.0', 'GlrConformance.dll');

  const files = fs.readdirSync(INPUTS_DIR).filter(f => f.endsWith('.txt')).sort();
  let failures = 0;

  for (const file of files) {
    const filePath = path.join(INPUTS_DIR, file);
    const text = fs.readFileSync(filePath, 'utf8').replace(/\r\n/g, '\n');
    const tsRes = parseLr(grammar, table, text);
    const meta = execFileSync('dotnet', [dll, '--meta', filePath], { encoding: 'utf8' }).trim();
    const [csOkStr, csOffStr, csErrStr] = meta.split('|');
    const csOk = csOkStr === 'True';
    const csOff = Number(csOffStr);
    const csErrs = Number(csErrStr);
    const tsErrs = tsRes.errors?.length ?? 0;

    let ok = tsRes.ok === csOk && tsRes.offset === csOff && tsErrs === csErrs;
    let detail = `ok=${csOk} end=${csOff} errs=${csErrs}`;

    if (ok && tsRes.ok && tsErrs === 0 && tsRes.node) {
      const csDump = execFileSync('dotnet', [dll, '--dump', filePath], { encoding: 'utf8' });
      const sameTree = stripEof(dumpProtoTree(tsRes.node)) === stripEof(csDump);
      if (!sameTree) {
        ok = false;
        detail += ' (tree dump differs)';
      } else {
        detail += ' (tree exact)';
      }
    }

    if (!ok) failures++;
    console.log(`${ok ? 'ok  ' : 'DIFF'} ${file.padEnd(28)} ${detail}`);
  }

  // CSTQuery parity on valid_shader.txt
  const validPath = path.join(INPUTS_DIR, 'valid_shader.txt');
  const validText = fs.readFileSync(validPath, 'utf8').replace(/\r\n/g, '\n');
  const tsValid = parseLr(grammar, table, validText);
  const tsRed = protoToRedNode(tsValid.node!);
  const csCounts = execFileSync('dotnet', [dll, '--query', validPath, ...QUERIES], { encoding: 'utf8' })
    .trim()
    .split(/\r?\n/)
    .map(Number);

  console.log('\nComparing GLR CSTQuery results (TS vs C#)...');
  for (let i = 0; i < QUERIES.length; i++) {
    const q = QUERIES[i];
    const tsCount = new CSTQuery(q).run(tsRed).length;
    const csCount = csCounts[i];
    const ok = tsCount === csCount;
    if (!ok) failures++;
    console.log(`${ok ? 'ok  ' : 'DIFF'} ${q} ts=${tsCount} cs=${csCount}`);
  }

  // C# incremental subtree reuse check
  console.log('\nRunning C# GLR incremental reuse check...');
  const reuseOut = execFileSync('dotnet', [dll, '--reuse', validPath], { encoding: 'utf8' }).trim();
  for (const line of reuseOut.split(/\r?\n/)) {
    console.log(`ok   ${line}`);
  }

  if (failures > 0) {
    console.error(`\nGLR C# conformance failed (${failures} diff(s))`);
    process.exit(1);
  }
  console.log('\nGLR C# conformance: all inputs, queries, and reuse checks match TS!');
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
