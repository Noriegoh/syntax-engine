// Conformance driver for the generated TS parser (hand-written, not generated).
//
//  --dump <file>   print the normalized parse result as JSON, matching the C#
//                  harness format: { newOffset, hasError, tree, recovered }
//                  where tree is { t: type, w: width, v: leaf value, c: children }.
//
// Mirrors tests/conformance/go/driver/main.go.
import fs from 'fs';
import * as syntaxengine from '../generated/ShaderBodyParser.js';

function dumpNode(n: syntaxengine.GreenNode | null): unknown {
    if (n == null) {
        return null;
    }
    const value = n.Value;
    let v: string | null = null;
    if (typeof value === 'string') {
        // Error node text is normalized away: TS and C# messages differ.
        if (n.Structure === syntaxengine.NodeStructure.ErrorNode) {
            v = null;
        } else {
            v = value;
        }
    }
    const children: unknown[] = [];
    if (Array.isArray(value)) {
        for (const c of value as (syntaxengine.GreenNode | null)[]) {
            if (c == null) continue; // C# may keep null child slots; the TS dump drops them.
            children.push(dumpNode(c));
        }
    }
    return { t: String(n.TypeObject), w: n.Width, v, c: children };
}

function main(): void {
    const args = process.argv.slice(2);
    if (args.length < 2 || args[0] !== '--dump') {
        console.error('usage: conformance --dump <file>');
        process.exit(2);
    }
    let raw: string;
    try {
        raw = fs.readFileSync(args[1], 'utf8');
    } catch (e) {
        console.error(String(e));
        process.exit(2);
        return;
    }
    // Normalize CRLF like the other harnesses.
    const text = raw.replace(/\r\n/g, '\n');

    const parser = new syntaxengine.ShaderBodyParser();
    const res = parser.Parse(new syntaxengine.StringTextDocument(text), 0, new syntaxengine.SpatialCSTIndex(), new syntaxengine.ParserContext());

    let newOffset = -1;
    let hasError = true;
    if (res != null) {
        newOffset = res.NewOffset;
        hasError = !res.Success || res.Error != null;
    }
    const recovered: { o: number; r: number }[] = [];
    if (res != null && res.RecoveredErrors != null) {
        for (const e of res.RecoveredErrors) {
            recovered.push({ o: e.Offset, r: e.RecoveredOffset ?? -1 });
        }
    }
    const dump = { newOffset, hasError, tree: res == null ? null : dumpNode(res.Node), recovered };
    console.log(JSON.stringify(dump));
}

main();
