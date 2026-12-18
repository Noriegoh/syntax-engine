// Temporary incremental self-check (deleted when done), mirroring the
// --selfcheck pass of tests/conformance/csharp/Program.cs: every incremental edit
// result must equal a fresh parse of the same text.
import fs from 'fs';
import {
  ShaderBodyParser, StringTextDocument, IncrementalParser, IncrementalMode, TextEdit,
  GreenNode, NodeStructure, ParseResult, ParseError
} from './generated/ShaderBodyParser.js';

function normalize(text: string): string { return text.replace(/\r\n/g, '\n'); }

function dumpNode(node: GreenNode | null): unknown {
  if (node == null) return null;
  const type = String(node.TypeObject);
  if (Array.isArray(node.Value)) {
    return {
      t: type,
      w: node.Width,
      v: null,
      c: (node.Value as (GreenNode | null)[]).filter(ch => ch != null).map(ch => dumpNode(ch))
    };
  }
  return {
    t: type,
    w: node.Width,
    v: node.Structure === NodeStructure.ErrorNode ? null : String(node.Value),
    c: []
  };
}

function dumpResult(res: ParseResult | null): string {
  return JSON.stringify({
    newOffset: res?.NewOffset ?? -1,
    hasError: res == null || res.Error != null || !res.Success,
    tree: res?.Node == null ? null : dumpNode(res.Node),
    recovered: (res?.RecoveredErrors ?? []).map((e: ParseError) => ({ o: e.Offset, r: e.RecoveredOffset ?? -1 })),
    messages: (res?.RecoveredErrors ?? []).map((e: ParseError) => e.Message ?? ''),
    error: res?.Error ?? null
  });
}

/** Deterministic edit script over a text: (offset, removed, inserted). */
function edits(text: string): [number, number, string][] {
  const result: [number, number, string][] = [];
  const insertAt = (anchor: string, shift: number, inserted: string) => {
    const idx = text.indexOf(anchor);
    if (idx >= 0) result.push([idx + shift, 0, inserted]);
  };
  const removeAt = (anchor: string, shift: number, count: number) => {
    const idx = text.indexOf(anchor);
    if (idx >= 0) result.push([idx + shift, count, '']);
  };
  insertAt("ZWrite", 0, " ");
  removeAt("ZWrite", 0, 1);
  insertAt("ZWrite", 6, "x");
  removeAt("ZWrite", 6, 1);
  removeAt("{", 0, 1);
  insertAt("{", 0, "{");
  insertAt("Pass", 0, "\n");
  removeAt("Pass", 0, 1);
  insertAt("Cull", 0, "// note\n");
  removeAt("// note", 0, 8);
  insertAt("Blend", 5, " SrcAlpha");
  removeAt("Blend SrcAlpha SrcAlpha", "Blend SrcAlpha".length, " SrcAlpha".length);
  // At the very end (EOF boundary).
  result.push([text.length, 0, " "]);
  result.push([text.length + 1, 1, ""]);
  return result;
}

const modes = [IncrementalMode.None, IncrementalMode.PackratMemo, IncrementalMode.Convergence, IncrementalMode.Both];
const modeNames = ['None', 'PackratMemo', 'Convergence', 'Both'];
const files = fs.readdirSync('tests/conformance/inputs').filter(f => f.endsWith('.txt')).sort();
let failures = 0;

for (const file of files) {
  const text = normalize(fs.readFileSync('tests/conformance/inputs/' + file, 'utf8'));
  for (let mi = 0; mi < modes.length; mi++) {
    const mode = modes[mi];
    const runner = new ShaderBodyParser();
    const parser = new IncrementalParser();
    parser.Mode = mode;
    let current = text;
    parser.Parse(runner, current);
    let step = 0;
    let modeFailures = 0;
    for (const [offset, removed, inserted] of edits(text)) {
      step++;
      if (offset > current.length || offset + removed > current.length) continue;
      current = current.substring(0, offset) + inserted + current.substring(offset + removed);
      const inc = parser.Parse(runner, new StringTextDocument(current), offset, removed, inserted.length);
      const fresh = new IncrementalParser();
      fresh.Mode = IncrementalMode.None;
      const freshRes = fresh.Parse(runner, current);
      if (dumpResult(inc) !== dumpResult(freshRes)) {
        modeFailures++;
        failures++;
        console.log(`FAIL ${file} [${modeNames[mi]}] step ${step} (+${inserted.length} -${removed} @${offset})`);
      }
    }
    if (modeFailures === 0) console.log(`ok   ${file} [${modeNames[mi]}] ${step} edits`);
  }
}

// Batched pass: several edits per parse call, alternating explicit edits with
// ApplyEdit/ApplyEdits + Parse(parser).
for (const file of files) {
  const text = normalize(fs.readFileSync('tests/conformance/inputs/' + file, 'utf8'));
  for (let mi = 0; mi < modes.length; mi++) {
    const mode = modes[mi];
    const runner = new ShaderBodyParser();
    const parser = new IncrementalParser();
    parser.Mode = mode;
    let current = text;
    parser.Parse(runner, current);
    let batches = 0;
    let modeFailures = 0;
    let groupSize = 1;
    let batch: TextEdit[] = [];
    const flush = () => {
      let inc: ParseResult | null;
      if (batches % 2 === 0) {
        inc = parser.Parse(runner, new StringTextDocument(current), batch);
      } else {
        parser.ApplyEdits(batch, new StringTextDocument(current));
        inc = parser.Parse(runner);
      }
      const fresh = new IncrementalParser();
      fresh.Mode = IncrementalMode.None;
      const freshRes = fresh.Parse(runner, current);
      if (dumpResult(inc) !== dumpResult(freshRes)) {
        modeFailures++;
        failures++;
        console.log(`FAIL ${file} [${modeNames[mi]}] batch ${batches} (${batch.length} edits)`);
      }
      batch = [];
      groupSize = groupSize % 3 + 1;
      batches++;
    };
    for (const [offset, removed, inserted] of edits(text)) {
      if (offset > current.length || offset + removed > current.length) continue;
      current = current.substring(0, offset) + inserted + current.substring(offset + removed);
      batch.push(new TextEdit(offset, removed, inserted.length));
      if (batch.length === groupSize) flush();
    }
    if (batch.length > 0) flush();
    if (modeFailures === 0) console.log(`ok   ${file} [${modeNames[mi]}] ${batches} batched edits`);
  }
}

console.log(failures === 0 ? 'selfcheck: all modes match fresh parses' : `selfcheck: ${failures} mismatch(es)`);
if (failures > 0) process.exitCode = 1;
