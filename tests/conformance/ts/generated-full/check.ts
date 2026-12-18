// Temporary full-mode dump check (deleted when done).
import fs from 'fs';
import { execSync } from 'child_process';
import { ShaderBodyParser, StringTextDocument, SpatialCSTIndex, ParserContext, GreenNode, NodeStructure } from './SyntaxEngine.js';

function dumpNode(n: GreenNode | null): unknown {
    if (n == null) return null;
    const value = n.Value;
    let v: string | null = null;
    if (typeof value === 'string') v = n.Structure === NodeStructure.ErrorNode ? null : value;
    const children: unknown[] = [];
    if (Array.isArray(value)) for (const c of value as (GreenNode | null)[]) { if (c != null) children.push(dumpNode(c)); }
    return { t: String(n.TypeObject), w: n.Width, v, c: children };
}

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
    for (let i = 0; i < x.c.length; i++) { const d = walk(x.c[i], y.c[i], `${path}/${i}`); if (d) return d; }
    return null;
  };
  if (a.newOffset !== b.newOffset) return `newOffset ${a.newOffset} vs ${b.newOffset}`;
  if (JSON.stringify(a.recovered) !== JSON.stringify(b.recovered)) return `recovered ${JSON.stringify(a.recovered)} vs ${JSON.stringify(b.recovered)}`;
  return walk(norm(a.tree), norm(b.tree), 'root');
}

const inputs = fs.readdirSync('tests/conformance/inputs').filter(f => f.endsWith('.txt')).sort();
for (const file of inputs) {
  const input = `tests/conformance/inputs/${file}`;
  const text = fs.readFileSync(input, 'utf8').replace(/\r\n/g, '\n');
  const res = new ShaderBodyParser().Parse(new StringTextDocument(text), 0, new SpatialCSTIndex(), new ParserContext());
  const ts = { newOffset: res!.NewOffset, recovered: (res!.RecoveredErrors ?? []).map(e => ({ o: e.Offset, r: e.RecoveredOffset ?? -1 })), tree: dumpNode(res!.Node) };
  const cs = JSON.parse(execSync(`dotnet tests/conformance/csharp/bin/Release/net10.0/Conformance.dll --dump ${input}`, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }));
  const diff = compareDumps(cs, ts);
  console.log(diff ? `FAIL ${file}: ${diff}` : `ok   ${file}`);
  if (diff) process.exitCode = 1;
}
