#include "src/ShaderBodyParser.h"
#include <iostream>
int main()
{
    syntaxengine::StringTextDocument doc("Shader \"S\" { SubShader { Pass { Cull Back } } }");
    syntaxengine::SpatialCSTIndex memo;
    syntaxengine::ParserContext ctx;
    syntaxengine::ShaderBodyParser parser;
    auto res = parser.Parse(&doc, 0, &memo, &ctx);
    bool hasError = !res || res->Error.has_value();
    std::cout << "newOffset=" << (res ? res->NewOffset : -1) << " error=" << (hasError && res ? res->Error.value() : "none") << std::endl;
    return (res && !hasError && res->NewOffset == doc.getLength()) ? 0 : 1;
}
