using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text.Json;
using SyntaxEngine;
using SyntaxEngine.Core;
using SyntaxEngine.Core.Peg;

/// <summary>
/// C# side of the cross-language conformance harness.
///
///   --dump &lt;file&gt;          print the normalized parse result as JSON
///   --selfcheck &lt;dir&gt;      for every input and memo mode, compare each
///                          incremental edit result against a fresh parse
///   --query &lt;file&gt; &lt;q...&gt;  run each query and dump normalized matches
///   --profile &lt;file&gt; [n]   per-element self time, hottest first
///   --bench &lt;file&gt; [n]     best-of-N parse and incremental timings
///
/// Driven by tests/conformance_csharp.ts.
///
/// The dump format is shared with the driver:
///   { newOffset, hasError, tree, recovered: [{o, r}] }
/// where tree is { t: type, w: width, v: leaf value, c: children }. Error node
/// text is normalized away: the TS and C# recovery messages deliberately differ
/// (see docs/DESIGN-NOTES.md "Recovery payload parity").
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
        if (args.Length >= 3 && args[0] == "--query")
        {
            Console.WriteLine(DumpQueries(args[1], args.Skip(2).ToArray()));
            return 0;
        }
        if (args.Length >= 2 && args[0] == "--profile")
        {
            return ProfileFile(args[1], args.Length >= 3 ? int.Parse(args[2]) : 15);
        }
        if (args.Length >= 2 && args[0] == "--bench")
        {
            return Bench(args[1], args.Length >= 3 ? int.Parse(args[2]) : 20);
        }
        Console.Error.WriteLine("usage: Conformance --dump <file> | --selfcheck <inputs directory> | --query <file> <query> [query...] | --profile <file> [top] | --bench <file> [rounds]");
        return 2;
    }

    /// <summary>Parses one input with ParserContext.Profile and prints the
    /// per-element self time aggregates, hottest first.</summary>
    static int ProfileFile(string path, int top)
    {
        var text = Normalize(File.ReadAllText(path));
        var parser = new ShaderBodyParser();
        // Warm up the JIT first: a cold first parse is dominated by method
        // compilation and hides where the steady-state time goes.
        parser.Parse(new StringTextDocument(text), 0, new SpatialCSTIndex(), new ParserContext());
        var ctx = new ParserContext { Profile = true };
        parser.Parse(new StringTextDocument(text), 0, new SpatialCSTIndex(), ctx);
        if (ctx.ProfileRoot == null)
        {
            Console.WriteLine("no profile data");
            return 1;
        }

        var totals = new Dictionary<string, (int calls, double total, double self, int cacheHits)>();
        void Walk(ProfilerNode node)
        {
            totals.TryGetValue(node.Name, out var entry);
            entry.calls++;
            entry.total += node.DurationMs;
            entry.self += node.SelfMs;
            if (node.CacheHit) entry.cacheHits++;
            totals[node.Name] = entry;
            foreach (var child in node.Children) Walk(child);
        }
        Walk(ctx.ProfileRoot);

        Console.WriteLine($"profile of {Path.GetFileName(path)} ({text.Length} chars)");
        Console.WriteLine($"root {ctx.ProfileRoot.Name}: {ctx.ProfileRoot.DurationMs:F2} ms total, {ctx.ProfileRoot.SelfMs:F2} ms self");
        Console.WriteLine($"  {"element",-28}{"calls",7}{"total ms",11}{"self ms",11}{"avg self us",13}{"cache hits",12}");
        foreach (var kv in totals.OrderByDescending(kv => kv.Value.self).Take(top))
        {
            var v = kv.Value;
            Console.WriteLine($"  {kv.Key,-28}{v.calls,7}{v.total,11:F2}{v.self,11:F2}{(v.self * 1000 / Math.Max(1, v.calls)),13:F1}{v.cacheHits,12}");
        }
        return 0;
    }

    /// <summary>Repeatable timing: best-of-N full parse plus incremental edits
    /// in the memo modes. Compare with tiering off (DOTNET_TieredCompilation=0)
    /// when numbers look surprising - tier-up timing skews microbenchmarks.</summary>
    static int Bench(string path, int rounds)
    {
        var text = Normalize(File.ReadAllText(path));
        var parser = new ShaderBodyParser();
        for (int i = 0; i < 3; i++) parser.Parse(new StringTextDocument(text), 0, new SpatialCSTIndex(), new ParserContext());

        var sw = new System.Diagnostics.Stopwatch();
        double best = double.MaxValue;
        long bestAlloc = 0;
        for (int r = 0; r < rounds; r++)
        {
            long allocBefore = GC.GetAllocatedBytesForCurrentThread();
            sw.Restart();
            parser.Parse(new StringTextDocument(text), 0, new SpatialCSTIndex(), new ParserContext());
            sw.Stop();
            if (sw.Elapsed.TotalMilliseconds < best)
            {
                best = sw.Elapsed.TotalMilliseconds;
                bestAlloc = GC.GetAllocatedBytesForCurrentThread() - allocBefore;
            }
        }
        Console.WriteLine($"full parse: best {best:F3} ms over {rounds} rounds ({text.Length} chars), {bestAlloc / 1024.0:F1} KB allocated");

        foreach (var mode in new[] { IncrementalMode.PackratMemo, IncrementalMode.Convergence, IncrementalMode.Both })
        {
            double bestInc = double.MaxValue;
            long bestIncAlloc = 0;
            int converged = 0;
            for (int r = 0; r < Math.Max(3, rounds / 2); r++)
            {
                var inc = new IncrementalParser { Mode = mode };
                inc.Parse(parser, text);
                int pos = text.IndexOf('"') + 1;
                var current = text;
                converged = 0;
                long allocBefore = GC.GetAllocatedBytesForCurrentThread();
                sw.Restart();
                for (int k = 0; k < 20; k++)
                {
                    current = current.Substring(0, pos) + "x" + current.Substring(pos);
                    inc.Parse(parser, new StringTextDocument(current), pos, 0, 1);
                    pos++;
                    if (inc.LastParseConverged) converged++;
                }
                sw.Stop();
                if (sw.Elapsed.TotalMilliseconds < bestInc)
                {
                    bestInc = sw.Elapsed.TotalMilliseconds;
                    bestIncAlloc = GC.GetAllocatedBytesForCurrentThread() - allocBefore;
                }
            }
            Console.WriteLine($"incremental 20 edits [{mode}]: best {bestInc:F3} ms, converged {converged}/20, {bestIncAlloc / 1024.0:F1} KB allocated");
        }
        return 0;
    }

    /// <summary>Runs each query against one input and dumps normalized matches:
    ///   [[{ p: patternIndex, n: {s,e}|null, c: [{n: captureName, s, e}] }]]
    /// one array per query, in argument order.</summary>
    static string DumpQueries(string path, string[] queries)
    {
        var text = Normalize(File.ReadAllText(path));
        var parser = new ShaderBodyParser();
        var res = parser.Parse(new StringTextDocument(text), 0, new SpatialCSTIndex(), new ParserContext());
        var redRoot = RedNode.CreateRedNode(res.Node, null, 0);
        var all = new List<object>();
        foreach (var queryText in queries)
        {
            var query = new CSTQuery(queryText, ShaderBodyParser.QueryInfo);
            var matches = query.Run(redRoot);
            all.Add(matches.Select(m => new Dictionary<string, object>
            {
                ["p"] = m.PatternIndex,
                ["n"] = m.Node == null ? null : new Dictionary<string, object> { ["s"] = m.Node.Start, ["e"] = m.Node.End },
                ["c"] = m.Captures.Select(c => new Dictionary<string, object>
                {
                    ["n"] = c.Name,
                    ["s"] = c.Node?.Start ?? -1,
                    ["e"] = c.Node?.End ?? -1
                }).ToList()
            }).ToList());
        }
        return JsonSerializer.Serialize(all);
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

        // Batched pass: the same edit scripts, but several edits per parse call -
        // the way the workbench sends queued keystrokes after its debounce.
        foreach (var file in Directory.GetFiles(inputsDir, "*.txt").OrderBy(f => f))
        {
            var text = Normalize(File.ReadAllText(file));
            foreach (var mode in modes)
            {
                var runner = new ShaderBodyParser();
                var parser = new IncrementalParser { Mode = mode };
                var current = text;
                parser.Parse(runner, current);

                int batches = 0;
                int modeFailures = 0;
                int groupSize = 1;
                var batch = new List<TextEdit>();
                void Flush()
                {
                    // Alternate the two ways of delivering one batch: explicit
                    // edits in the parse call, and edits queued via ApplyEdit
                    // then consumed by Parse(parser). Both must equal a fresh parse.
                    ParseResult inc;
                    if (batches % 2 == 0)
                    {
                        inc = parser.Parse(runner, new StringTextDocument(current), batch);
                    }
                    else
                    {
                        parser.ApplyEdits(batch, new StringTextDocument(current));
                        inc = parser.Parse(runner);
                    }
                    var fresh = new IncrementalParser { Mode = IncrementalMode.None }.Parse(runner, current);
                    var incDump = DumpResult(inc, includeMessages: true);
                    var freshDump = DumpResult(fresh, includeMessages: true);
                    if (incDump != freshDump)
                    {
                        modeFailures++;
                        failures++;
                        Console.WriteLine($"FAIL {Path.GetFileName(file)} [{mode}] batch {batches} ({batch.Count} edits)");
                        Console.WriteLine($"  incremental: {Truncate(incDump)}");
                        Console.WriteLine($"  fresh:       {Truncate(freshDump)}");
                    }
                    batch.Clear();
                    groupSize = groupSize % 3 + 1;
                    batches++;
                }

                foreach (var (offset, removed, inserted) in Edits(text))
                {
                    if (offset > current.Length || offset + removed > current.Length) continue;
                    current = current.Substring(0, offset) + inserted + current.Substring(offset + removed);
                    batch.Add(new TextEdit(offset, removed, inserted.Length));
                    if (batch.Count == groupSize) Flush();
                }
                if (batch.Count > 0) Flush();
                if (modeFailures == 0) Console.WriteLine($"ok   {Path.GetFileName(file)} [{mode}] {batches} batched edits");
            }
        }

        failures += BatchConvergenceCheck();
        failures += CancellationCheck(inputsDir);
        Console.WriteLine(failures == 0 ? "selfcheck: all modes match fresh parses" : $"selfcheck: {failures} mismatch(es)");
        return failures == 0 ? 0 : 1;
    }

    /// <summary>Cooperative cancellation: a cancelled token stops the parse,
    /// and the parser stays consistent (the next parse equals a fresh one).</summary>
    static int CancellationCheck(string inputsDir)
    {
        var text = Normalize(File.ReadAllText(Path.Combine(inputsDir, "large_shader.txt")));
        var runner = new ShaderBodyParser();
        int failures = 0;

        // 1. A token cancelled up front stops the parse.
        var parser = new IncrementalParser { Mode = IncrementalMode.Both };
        var cts = new System.Threading.CancellationTokenSource();
        cts.Cancel();
        parser.CancellationToken = cts.Token;
        bool threw = false;
        try { parser.Parse(runner, text); }
        catch (OperationCanceledException) { threw = true; }
        if (threw)
        {
            Console.WriteLine("ok   cancellation: pre-cancelled token stops the parse");
        }
        else
        {
            Console.WriteLine("FAIL cancellation: pre-cancelled token did not stop the parse");
            failures++;
        }

        // 2. The parser still produces a correct result afterwards.
        parser.CancellationToken = System.Threading.CancellationToken.None;
        var after = parser.Parse(runner, text);
        var fresh = new IncrementalParser { Mode = IncrementalMode.None }.Parse(runner, text);
        if (DumpResult(after, includeMessages: true) == DumpResult(fresh, includeMessages: true))
        {
            Console.WriteLine("ok   cancellation: the parse after a cancellation matches a fresh parse");
        }
        else
        {
            Console.WriteLine("FAIL cancellation: the parse after a cancellation differs from a fresh parse");
            failures++;
        }

        // 3. Cancellation from another thread mid-parse: either outcome is fine,
        // but afterwards the parser must still match a fresh parse.
        foreach (var mode in new[] { IncrementalMode.Convergence, IncrementalMode.Both })
        {
            var inc = new IncrementalParser { Mode = mode };
            inc.Parse(runner, text);
            var edited = text + "\n";
            cts = new System.Threading.CancellationTokenSource();
            cts.CancelAfter(1);
            inc.CancellationToken = cts.Token;
            bool cancelled = false;
            try { inc.Parse(runner, new StringTextDocument(edited), edited.Length - 1, 0, 1); }
            catch (OperationCanceledException) { cancelled = true; }
            inc.CancellationToken = System.Threading.CancellationToken.None;
            var afterMid = inc.Parse(runner, new StringTextDocument(edited), edited.Length - 1, 0, 1);
            var freshMid = new IncrementalParser { Mode = IncrementalMode.None }.Parse(runner, edited);
            bool same = DumpResult(afterMid, includeMessages: true) == DumpResult(freshMid, includeMessages: true);
            if (same)
            {
                Console.WriteLine($"ok   cancellation [{mode}]: mid-parse cancel ({(cancelled ? "cancelled" : "finished first")}) leaves a consistent parser");
            }
            else
            {
                Console.WriteLine($"FAIL cancellation [{mode}]: parser differs from a fresh parse after a mid-parse cancel");
                failures++;
            }
        }
        return failures;
    }

    /// <summary>Typing into a string literal must converge even when the
    /// keystrokes are queued into one batched parse call.</summary>
    static int BatchConvergenceCheck()
    {
        var text = "Shader \"S\" {\n    SubShader {\n        Tags { \"RenderType\"=\"Opaque\" \"Queue\"=\"Geometry\" }\n        Pass { Cull Back }\n    }\n}";
        var runner = new ShaderBodyParser();
        int failures = 0;
        foreach (var mode in new[] { IncrementalMode.Convergence, IncrementalMode.Both })
        {
            var parser = new IncrementalParser { Mode = mode };
            var first = parser.Parse(runner, text);
            if (first == null || first.Error != null || !first.Success)
            {
                Console.WriteLine($"FAIL batched convergence [{mode}]: initial text does not parse cleanly");
                failures++;
                continue;
            }

            int pos = text.IndexOf("\"Queue\"=\"") + "\"Queue\"=\"".Length + "Geometry".Length;
            var batch = new List<TextEdit>();
            var current = text;
            for (int k = 0; k < 3; k++)
            {
                batch.Add(new TextEdit(pos, 0, 1));
                current = current.Substring(0, pos) + "x" + current.Substring(pos);
                pos++;
            }

            var inc = parser.Parse(runner, new StringTextDocument(current), batch);
            bool converged = parser.LastParseConverged;
            var fresh = new IncrementalParser { Mode = IncrementalMode.None }.Parse(runner, current);
            bool same = DumpResult(inc, includeMessages: true) == DumpResult(fresh, includeMessages: true);
            if (!converged || !same)
            {
                Console.WriteLine($"FAIL batched convergence [{mode}]: converged={converged}, matches fresh={same}");
                failures++;
            }
            else
            {
                Console.WriteLine($"ok   batched convergence [{mode}]: 3 queued keystrokes converged");
            }
        }
        return failures;
    }

    static string Truncate(string s, int max = 300) => s.Length <= max ? s : s.Substring(0, max) + "...";
}
