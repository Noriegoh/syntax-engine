package syntaxengine;

import java.nio.file.Files;
import java.nio.file.Paths;
import java.util.List;
import syntaxengine.core.SyntaxEngineCore.*;

/** Java conformance driver (hand-written, not generated).
 *  --dump &lt;file&gt; prints the normalized parse like the C# harness. */
public final class Conformance
{
    public static void main(String[] args) throws Exception
    {
        String text = new String(Files.readAllBytes(Paths.get(args[1]))).replace("\r\n", "\n");
        var parser = new ShaderBodyParser();
        ParseResult res = parser.Parse(new StringTextDocument(text), 0, new SpatialCSTIndex(), new ParserContext());
        StringBuilder sb = new StringBuilder();
        sb.append("{\"newOffset\":").append(res == null ? -1 : res.NewOffset)
          .append(",\"hasError\":").append(res == null || res.Error != null || !res.Success)
          .append(",\"tree\":");
        DumpNode(res == null ? null : res.Node, sb);
        sb.append(",\"recovered\":[");
        if (res != null && res.RecoveredErrors != null)
        {
            for (int i = 0; i < res.RecoveredErrors.size(); i++)
            {
                ParseError e = res.RecoveredErrors.get(i);
                if (i > 0) sb.append(',');
                sb.append("{\"o\":").append(e.Offset).append(",\"r\":").append(e.RecoveredOffset == null ? -1 : e.RecoveredOffset).append('}');
            }
        }
        sb.append("]}");
        System.out.println(sb);
    }

    static void DumpNode(GreenNode node, StringBuilder sb)
    {
        if (node == null) { sb.append("null"); return; }
        sb.append("{\"t\":\"").append(node.getTypeObject()).append("\",\"w\":").append(node.Width).append(",\"v\":");
        if (node.Value instanceof String s)
        {
            if (node.Structure == NodeStructure.ErrorNode) sb.append("null");
            else sb.append('"').append(Escape(s)).append('"');
        }
        else sb.append("null");
        sb.append(",\"c\":[");
        if (node.Value instanceof List<?> children)
        {
            boolean first = true;
            for (Object c : children)
            {
                if (c == null) continue;
                if (!first) sb.append(',');
                first = false;
                DumpNode((GreenNode) c, sb);
            }
        }
        sb.append("]}");
    }

    static String Escape(String s)
    {
        StringBuilder b = new StringBuilder();
        for (char c : s.toCharArray())
        {
            switch (c)
            {
                case '"': b.append("\\\""); break;
                case '\\': b.append("\\\\"); break;
                case '\n': b.append("\\n"); break;
                case '\r': b.append("\\r"); break;
                case '\t': b.append("\\t"); break;
                default: b.append(c);
            }
        }
        return b.toString();
    }
}
