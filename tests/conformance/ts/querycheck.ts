// Temporary query-engine parity check (deleted when done): same queries and
// serialization as the C# harness --query, compared against it.
import fs from 'fs';
import { execFileSync } from 'child_process';
import {
  ShaderBodyParser, StringTextDocument, SpatialCSTIndex, ParserContext, CSTQuery, RedNode, QueryInfo
} from './generated/ShaderBodyParser.js';

const queries = [
  '(ShaderBody)',
  '(ProgramBlock)',
  '(ProgramBlock (ProgramDecl))',
  '(ShaderBody .. (ProgramDecl) @p)',
  '(ShaderBody _ @child)',
  '(ShaderBody [(BlendCommand) (CullCommand)] @x)',
  '(ProgramBlock (ProgramDecl)? @d)',
  '(ProgramBlock (ProgramDecl)+ @many)',
  '(ShaderBody (SubShaderBlock) @s (#match? @s ".*"))',
  '(ShaderBody @root (#eq? @root "x"))',
  '(shader_body program_block)',
];

function deepEqual(a: any, b: any): boolean {
  if (a === b) return true;
  if (a == null || b == null || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a), kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  for (const k of ka) if (!deepEqual(a[k], b[k])) return false;
  return true;
}

const files = ['valid_shader.txt', 'large_shader.txt', 'broken_structure.txt', 'invalid_token.txt', 'missing_subshader_opener.txt'];
let failures = 0;
for (const file of files) {
  const text = fs.readFileSync('tests/conformance/inputs/' + file, 'utf8').replace(/\r\n/g, '\n');
  const parser = new ShaderBodyParser();
  const res = parser.Parse(new StringTextDocument(text), 0, new SpatialCSTIndex(), new ParserContext());
  const redRoot = RedNode.CreateRedNode(res!.Node, null, 0)!;
  const all: any[] = [];
  for (const queryText of queries) {
    const query = new CSTQuery(queryText, QueryInfo);
    const matches = query.Run(redRoot);
    all.push(matches.map(m => ({
      p: m.PatternIndex,
      n: m.Node == null ? null : { s: m.Node.Start, e: m.Node.End },
      c: m.Captures.map(c => ({ n: c.Name, s: c.Node?.Start ?? -1, e: c.Node?.End ?? -1 }))
    })));
  }
  const csRaw = execFileSync('dotnet', ['tests/conformance/csharp/bin/Release/net10.0/Conformance.dll', '--query', 'tests/conformance/inputs/' + file, ...queries], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const cs = JSON.parse(csRaw);
  if (deepEqual(all, cs)) {
    console.log(`ok   ${file}`);
  } else {
    failures++;
    console.log(`FAIL ${file}`);
    for (let i = 0; i < queries.length; i++) {
      if (!deepEqual(all[i], cs[i])) console.log(`  query ${i} ${queries[i]}: TS ${JSON.stringify(all[i]).slice(0, 120)} vs CS ${JSON.stringify(cs[i]).slice(0, 120)}`);
    }
  }
}
console.log(failures === 0 ? 'queries: all match C#' : `queries: ${failures} mismatch(es)`);
if (failures > 0) process.exitCode = 1;
