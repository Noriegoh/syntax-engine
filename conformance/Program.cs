using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text.Json;
using SyntaxEngine;
using SyntaxEngine.Core;

/// <summary>
/// C# side of the cross-language conformance harness.
///
///   --dump &lt;file&gt;          print the normalized parse result as JSON
///   --selfcheck &lt;dir&gt;      for every input and memo mode, compare each
///                          incremental edit result against a fresh parse
///
/// The dump format is shared with conformance_csharp.ts:
///   { newOffset, hasError, tree, recovered: [{o, r}] }
/// where tree is { t: type, w: width, v: leaf value, c: children }. Error node
/// text is normalized away: the TS and C# recovery messages deliberately differ
/// (see DESIGN-NOTES.md "Recovery payload parity").
/// </summary>
class Program
{
    static int Main(string[] args)
    {
        if (args.Length >= 2 && args[0] == "--dump")
        {
            Console.WriteLine(DumpFile(args[1]));
            return 0;
        }
        if (args.Length >= 2 && args[0] == "--selfcheck")
        {
            return SelfCheck(args[1]);
        }
        Console.Error.WriteLine("usage: Conformance --dump <file> | --selfcheck <inputs directory>");
        return 2;
    }

    static string Normalize(string text) => text.Replace("\r\n", "\n");

    static object DumpNode(GreenNode node)
    {
        if (node == null) return null;
        var type = node.TypeObject?.ToString() ?? "?";
        if (node.Value is List<GreenNode> children)
        {
            return new Dictionary<string, object>
            {
                ["t"] = type,
                ["w"] = node.Width,
                ["v"] = null,
                // Null slots carry no type/value/width; the TS green tree has no
                // equivalent, so they are dropped to keep the dumps comparable.
                ["c"] = children.Where(ch => ch != null).Select(DumpNode).ToList()
            };
        }
        return new Dictionary<string, object>
        {
            ["t"] = type,
            ["w"] = node.Width,
            ["v"] = node.Structure == NodeStructure.ErrorNode ? null : node.Value?.ToString(),
            ["c"] = new List<object>()
        };
    }

    static string DumpResult(ParseResult res, bool includeMessages)
    {
        var d = new Dictionary<string, object>
        {
            ["newOffset"] = res?.NewOffset ?? -1,
            ["hasError"] = res == null || res.Error != null || !res.Success,
            ["tree"] = res?.Node == null ? null : DumpNode(res.Node),
            ["recovered"] = (res?.RecoveredErrors ?? new List<ParseError>()).Select(e => new Dictionary<string, object>
            {
                ["o"] = e.Offset,
                ["r"] = e.RecoveredOffset ?? -1
            }).ToList()
        };
        if (includeMessages)
        {
            d["messages"] = (res?.RecoveredErrors ?? new List<ParseError>()).Select(e => e.Message ?? "").ToList();
            d["error"] = res?.Error;
        }
        return JsonSerializer.Serialize(d);
    }

    static string DumpFile(string path)
    {
        var text = Normalize(File.ReadAllText(path));
        var parser = new ShaderBodyParser();
        var ctx = new ParserContext();
        var res = parser.Parse(new StringTextDocument(text), 0, new SpatialCSTIndex(), ctx);
        return DumpResult(res, includeMessages: true);
    }

    /// <summary>Deterministic edit script over a text: (offset, removed, inserted).</summary>
    static List<(int offset, int removed, string inserted)> Edits(string text)
    {
        var edits = new List<(int, int, string)>();
        void InsertAt(string anchor, int shift, string inserted)
        {
            var idx = text.IndexOf(anchor, StringComparison.Ordinal);
            if (idx >= 0) edits.Add((idx + shift, 0, inserted));
        }
        void RemoveAt(string anchor, int shift, int count)
        {
            var idx = text.IndexOf(anchor, StringComparison.Ordinal);
            if (idx >= 0) edits.Add((idx + shift, count, ""));
        }

        InsertAt("ZWrite", 0, " ");
        RemoveAt("ZWrite", 0, 1);
        InsertAt("ZWrite", 6, "x");
        RemoveAt("ZWrite", 6, 1);
        RemoveAt("{", 0, 1);
        InsertAt("{", 0, "{");
        InsertAt("Pass", 0, "\n");
        RemoveAt("Pass", 0, 1);
        InsertAt("Cull", 0, "// note\n");
        RemoveAt("// note", 0, 8);
        InsertAt("Blend", 5, " SrcAlpha");
        RemoveAt("Blend SrcAlpha SrcAlpha", "Blend SrcAlpha".Length, " SrcAlpha".Length);
        // At the very end (EOF boundary).
        edits.Add((text.Length, 0, " "));
        edits.Add((text.Length + 1, 1, ""));
        return edits;
    }

    static int SelfCheck(string inputsDir)
    {
        var modes = new[] { IncrementalMode.None, IncrementalMode.PackratMemo, IncrementalMode.Convergence, IncrementalMode.Both };
        int failures = 0;
        foreach (var file in Directory.GetFiles(inputsDir, "*.txt").OrderBy(f => f))
        {
            var text = Normalize(File.ReadAllText(file));
            foreach (var mode in modes)
            {
                var runner = new ShaderBodyParser();
                var parser = new IncrementalParser { Mode = mode };
                var current = text;
                parser.Parse(runner, current);

                int step = 0;
                int modeFailures = 0;
                foreach (var (offset, removed, inserted) in Edits(text))
                {
                    step++;
                    if (offset > current.Length || offset + removed > current.Length) continue;
                    current = current.Substring(0, offset) + inserted + current.Substring(offset + removed);
                    var inc = parser.Parse(runner, new StringTextDocument(current), offset, removed, inserted.Length);

                    var fresh = new IncrementalParser { Mode = IncrementalMode.None };
                    var freshRes = fresh.Parse(runner, current);

                    var incDump = DumpResult(inc, includeMessages: true);
                    var freshDump = DumpResult(freshRes, includeMessages: true);
                    if (incDump != freshDump)
                    {
                        modeFailures++;
                        failures++;
                        Console.WriteLine($"FAIL {Path.GetFileName(file)} [{mode}] step {step} (+{inserted.Length} -{removed} @{offset})");
                        Console.WriteLine($"  incremental: {Truncate(incDump)}");
                        Console.WriteLine($"  fresh:       {Truncate(freshDump)}");
                    }
                }
                if (modeFailures == 0) Console.WriteLine($"ok   {Path.GetFileName(file)} [{mode}] {step} edits");
            }
        }
        Console.WriteLine(failures == 0 ? "selfcheck: all modes match fresh parses" : $"selfcheck: {failures} mismatch(es)");
        return failures == 0 ? 0 : 1;
    }

    static string Truncate(string s, int max = 300) => s.Length <= max ? s : s.Substring(0, max) + "...";
}
