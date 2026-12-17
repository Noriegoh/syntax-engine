# TEMPORARY smoke test (deleted when the port is done): exercises the AST,
# factory, visitor, rewriter, query engine and profiler code paths that the
# --dump driver never touches.
import os
import sys

here = os.path.dirname(os.path.abspath(__file__))
genDir = sys.argv[1] if len(sys.argv) > 1 else "generated"
sys.path.insert(0, os.path.join(here, genDir))
sys.setrecursionlimit(50000)

from syntaxengine_core import *  # noqa
from ShaderBody_parser import *  # noqa

inputs = os.path.join(here, "..", "inputs")
text = open(os.path.join(inputs, "valid_shader.txt"), encoding="utf-8").read().replace("\r\n", "\n")

parser = ShaderBodyParser()
res = parser.Parse(StringTextDocument(text), 0, SpatialCSTIndex(), ParserContext())
assert res is not None and res.Success, "parse failed"

# --- AST red tree ----------------------------------------------------------
root = res.Root
assert root is not None
allNodes = list(root.DescendantNodesAndSelf())
print(f"red nodes: {len(allNodes)}")

# Access every generated property on every node (this is what AST consumers do).
propCount = 0
for node in allNodes:
    for name in dir(type(node)):
        if name.startswith("_"):
            continue
        attr = getattr(type(node), name, None)
        if isinstance(attr, property):
            getattr(node, name)
            propCount += 1
print(f"property reads: {propCount}")

# Factory: the root element can be built with no arguments.
built = SyntaxFactory.ShaderBody()
assert isinstance(built, ShaderBodyNode)
print("factory ok")

# Visitor / rewriter.
class CountingVisitor(SyntaxVisitor):
    def __init__(self):
        self.count = 0
    def VisitDefault(self, node):
        self.count += 1
        super().VisitDefault(node)

v = CountingVisitor()
v.Visit(root)
assert v.count > 0, "visitor saw nothing"
print(f"visitor visits: {v.count}")

rewriter = SyntaxRewriter()
rewritten = rewriter.Visit(root)
assert rewritten is not None
print("rewriter ok")

# ReplaceNode with the node itself is an identity edit.
child = root.Children[0]
assert root.ReplaceNode(child, child) is not None
print("replace ok")

# Terminal accessors.
terminal = next(n for n in allNodes if isinstance(n.Value, str) and n.Value)
assert terminal.AsText() == terminal.Value
print("terminal accessors ok")

# --- Query engine ----------------------------------------------------------
q = CSTQuery("(ShaderBody)", ShaderBodyParser.QueryInfo)
matches = q.Run(root)
assert len(matches) >= 1, "query found no ShaderBody"
q2 = CSTQuery("(SubShaderBlock (TagsBlock)? @t)", ShaderBodyParser.QueryInfo)
print(f"query matches: {len(matches)} shader body, {len(q2.Run(root))} subshader/tags")

# --- Profiler --------------------------------------------------------------
if hasattr(ParserContext, "BeginProfile"):
    ctx = ParserContext()
    ctx.Profile = True
    parser.Parse(StringTextDocument(text), 0, SpatialCSTIndex(), ctx)
    assert ctx.ProfileRoot is not None, "no profile root"
    assert len(ctx.ProfileStack) == 0, "profile stack not unwound"
    print(f"profiler ok: root {ctx.ProfileRoot.Name}, {len(ctx.ProfileRoot.Children)} children")
else:
    print("profiler not included in this variant")

print("SMOKE OK")
