// Temporary cross-target comparison (deleted when done): same normalization
// as compareDumps() in tests/gen_all_targets.ts.
import { execSync } from 'child_process';
import fs from 'fs';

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

const inputs = fs.readdirSync('tests/conformance/inputs').filter((f: string) => f.endsWith('.txt')).sort();
let mismatches = 0;
for (const file of inputs) {
  const input = `tests/conformance/inputs/${file}`;
  const cs = JSON.parse(execSync(`dotnet tests/conformance/csharp/bin/Release/net10.0/Conformance.dll --dump ${input}`, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }));
  const ts = JSON.parse(execSync(`npx tsx tests/conformance/ts/driver/main.ts --dump ${input}`, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }));
  const diff = compareDumps(cs, ts);
  if (diff) {
    mismatches++;
    console.log(`FAIL ${file}: ${diff}`);
  } else {
    console.log(`ok   ${file}`);
  }
}
console.log(mismatches === 0 ? 'all inputs match C#' : `${mismatches} mismatch(es)`);
if (mismatches > 0) process.exitCode = 1;
