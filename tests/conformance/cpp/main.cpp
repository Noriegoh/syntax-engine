// Conformance driver for the generated C++ parser (hand-written, not generated).
//
//   --dump <file>   print the normalized parse result as JSON, matching the C#
//                   harness format: { newOffset, hasError, tree, recovered }
//                   where tree is { t: type, w: width, v: leaf value, c: children }.
//
// Build (MSVC, from tests/conformance/cpp):
//   cl /nologo /EHsc /std:c++20 /bigobj /O2 main.cpp /Fe:build\cpp_check.exe
#include "src/ShaderBodyParser.h"

#include <fstream>
#include <iostream>
#include <sstream>
#include <string>
#include <variant>

using namespace syntaxengine;

static std::string Escape(const std::string& s)
{
    std::string out;
    for (char c : s)
    {
        switch (c)
        {
            case '"': out += "\\\""; break;
            case '\\': out += "\\\\"; break;
            case '\n': out += "\\n"; break;
            case '\r': out += "\\r"; break;
            case '\t': out += "\\t"; break;
            default: out += c; break;
        }
    }
    return out;
}

static void DumpNode(const GreenNodePtr& node, std::string& out)
{
    if (!node) { out += "null"; return; }
    out += "{\"t\":\"" + Escape(node->getTypeObject()) + "\",\"w\":" + std::to_string(node->Width) + ",\"v\":";
    if (std::holds_alternative<std::string>(node->Value))
    {
        // Error node text is normalized away: TS and C# messages differ.
        if (node->Structure == NodeStructure::ErrorNode) out += "null";
        else out += "\"" + Escape(std::get<std::string>(node->Value)) + "\"";
    }
    else
    {
        out += "null";
    }
    out += ",\"c\":[";
    if (std::holds_alternative<std::vector<GreenNodePtr>>(node->Value))
    {
        bool first = true;
        for (const auto& child : std::get<std::vector<GreenNodePtr>>(node->Value))
        {
            if (!child) continue; // C# may keep null child slots; the TS dump drops them.
            if (!first) out += ",";
            first = false;
            DumpNode(child, out);
        }
    }
    out += "]}";
}

int main(int argc, char** argv)
{
    if (argc < 3 || std::string(argv[1]) != "--dump")
    {
        std::cerr << "usage: Conformance --dump <file>" << std::endl;
        return 2;
    }
    std::ifstream in(argv[2], std::ios::binary);
    if (!in)
    {
        std::cerr << "cannot open " << argv[2] << std::endl;
        return 2;
    }
    std::stringstream buffer;
    buffer << in.rdbuf();
    const std::string raw = buffer.str();
    // Normalize CRLF like the other harnesses.
    std::string text;
    text.reserve(raw.size());
    for (size_t i = 0; i < raw.size(); i++)
    {
        if (raw[i] == '\r' && i + 1 < raw.size() && raw[i + 1] == '\n') continue;
        text += raw[i];
    }

    StringTextDocument doc(text);
    SpatialCSTIndex memo;
    ParserContext ctx;
    ShaderBodyParser parser;
    ParseResultPtr res = parser.Parse(&doc, 0, &memo, &ctx);

    std::string out = "{\"newOffset\":" + std::to_string(res ? res->NewOffset : -1);
    out += ",\"hasError\":";
    out += (!res || res->Error.has_value() || !res->Success) ? "true" : "false";
    out += ",\"tree\":";
    DumpNode(res ? res->Node : nullptr, out);
    out += ",\"recovered\":[";
    if (res)
    {
        bool first = true;
        for (const auto& err : res->RecoveredErrors)
        {
            if (!first) out += ",";
            first = false;
            out += "{\"o\":" + std::to_string(err.Offset) + ",\"r\":" +
                   (err.RecoveredOffset.has_value() ? std::to_string(err.RecoveredOffset.value()) : "-1") + "}";
        }
    }
    out += "]}";
    std::cout << out << std::endl;
    return 0;
}
