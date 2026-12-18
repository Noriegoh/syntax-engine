/**
 * C# runtime benchmarks.
 *
 * Measures full parses and incremental edits over the generated parser:
 * valid input, scaling input, error-heavy input. Prints ms/op and KB/op.
 *
 * Run:
 *   node run_node_test_v2.js            # regenerate generated.cs first
 *   dotnet run -c Release --project tests/benchmarks/csharp -- [iterations]
 */
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Linq;
using System.Text;
using SyntaxEngine;
using SyntaxEngine.Core;

class Program
{
    static string BuildShader(int passCount, bool broken)
    {
        var sb = new StringBuilder();
        sb.AppendLine("Shader \"Custom/Bench\" {");
        sb.AppendLine("    Properties {");
        sb.AppendLine("        _Color (\"Main Color\", Color) = (1,1,1,1)");
        sb.AppendLine("        _MainTex (\"Texture\", 2D) = \"white\" {}");
        sb.AppendLine("    }");
        sb.AppendLine("    SubShader {");
        sb.AppendLine("        Tags { \"RenderType\"=\"Opaque\" \"Queue\"=\"Geometry\" }");
        sb.AppendLine("        LOD 100");
        for (int i = 0; i < passCount; i++)
        {
            sb.AppendLine("        Pass {");
            sb.AppendLine("            ZWrite On");
            if (broken && i % 3 == 0)
                sb.AppendLine("            Blend SrcAlpha Nope");
            else
                sb.AppendLine("            Blend SrcAlpha OneMinusSrcAlpha");
            sb.AppendLine("            Cull Back");
            sb.AppendLine("        }");
        }
        sb.AppendLine("    }");
        sb.AppendLine("}");
        return sb.ToString();
    }

    static (double msPerOp, double kbPerOp) Measure(int iterations, Action action)
    {
        for (int i = 0; i < Math.Max(1, iterations / 4); i++) action();

        // Report the best round: tiered JIT and CPU frequency drift keep
        // improving later scenarios, so averages are not comparable across them.
        int rounds = 10;
        int perRound = Math.Max(1, iterations / rounds);
        long before = GC.GetAllocatedBytesForCurrentThread();
        double best = double.MaxValue;
        for (int r = 0; r < rounds; r++)
        {
            var sw = Stopwatch.StartNew();
            for (int i = 0; i < perRound; i++) action();
            sw.Stop();
            best = Math.Min(best, sw.Elapsed.TotalMilliseconds / perRound);
        }
        long after = GC.GetAllocatedBytesForCurrentThread();
        return (best, (after - before) / 1024.0 / (rounds * perRound));
    }

    static void FullParseBench(string name, string text, int iterations, Action<ParserOptions> configure = null)
    {
        var parser = new ShaderBodyParser();
        var doc = new StringTextDocument(text);
        var (ms, kb) = Measure(iterations, () =>
        {
            var ctx = new ParserContext();
            configure?.Invoke(ctx.Options);
            var res = parser.Parse(doc, 0, new SpatialCSTIndex(), ctx);
            if (res.NewOffset != text.Length) throw new Exception($"{name}: parse stopped at {res.NewOffset}/{text.Length}");
        });
        Console.WriteLine($"{name,-28} {ms,9:F3} ms/op {kb,10:F1} KB/op");
    }

    static void IncrementalBench(string name, string initial, Func<string, (string text, int offset, int removed, int inserted)> edit, int edits)
    {
        var parser = new IncrementalParser();
        var runner = new ShaderBodyParser();
        var text = initial;
        parser.Parse(runner, text);

        var times = new List<double>();
        long before = GC.GetAllocatedBytesForCurrentThread();
        for (int i = 0; i < edits; i++)
        {
            var (newText, offset, removed, inserted) = edit(text);
            var sw = Stopwatch.StartNew();
            parser.Parse(runner, new StringTextDocument(newText), offset, removed, inserted);
            sw.Stop();
            times.Add(sw.Elapsed.TotalMilliseconds);
            text = newText;
        }
        long after = GC.GetAllocatedBytesForCurrentThread();
        times.Sort();
        double avg = times.Average();
        double p95 = times[(int)(times.Count * 0.95)];
        Console.WriteLine($"{name,-28} {avg,9:F3} ms/edit {p95,8:F3} p95 {(after - before) / 1024.0 / edits,8:F1} KB/edit");
    }

    static Func<string, (string, int, int, int)> TypingAt(char ch, int at)
    {
        bool insert = true;
        return text =>
        {
            if (insert)
            {
                insert = false;
                return (text.Insert(at, ch.ToString()), at, 0, 1);
            }
            insert = true;
            return (text.Remove(at, 1), at, 1, 0);
        };
    }

    static void Main(string[] args)
    {
        int iterations = args.Length > 0 ? int.Parse(args[0]) : 50;
        int edits = Math.Max(20, iterations);

        Console.WriteLine($"C# runtime benchmarks ({iterations} iterations, {edits} edits)\n");

        string small = BuildShader(1, false);
        string large = BuildShader(60, false);
        string errors = BuildShader(12, true);

        // Global warm-up: otherwise the first measured scenario runs on
        // tier-0 JIT code and looks much slower than later ones.
        var warmParser = new ShaderBodyParser();
        foreach (var text in new[] { small, large, errors })
        {
            for (int i = 0; i < 5; i++) warmParser.Parse(new StringTextDocument(text), 0, new SpatialCSTIndex(), new ParserContext());
        }

        Console.WriteLine("Full parse");
        FullParseBench("valid (1 pass)", small, iterations);
        FullParseBench("  no dfa cache", small, iterations, o => o.EnableDfaCache = false);
        FullParseBench("  no recovery payload", small, iterations, o => o.PopulateExpectedRules = false);
        FullParseBench("scaling (60 passes)", large, iterations);
        FullParseBench("error-heavy (12 passes)", errors, iterations);
        FullParseBench("  no recovery payload", errors, iterations, o => o.PopulateExpectedRules = false);

        Console.WriteLine("\nIncremental edit");
        IncrementalBench("whitespace edit", small, TypingAt(' ', small.IndexOf("Cull")), edits);
        IncrementalBench("invalid token edit", small, TypingAt('q', small.IndexOf("OneMinusSrcAlpha") + "OneMinusSrcAlpha".Length), edits);
        IncrementalBench("whitespace edit (large)", large, TypingAt(' ', large.IndexOf("Cull")), edits);
    }
}
