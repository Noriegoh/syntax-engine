// Conformance driver for the generated Swift parser (hand-written, not generated).
//
//  --dump <file>   print the normalized parse result as JSON, matching the C#
//                  harness format: { newOffset, hasError, tree, recovered }
//                  where tree is { t: type, w: width, v: leaf value, c: children }.

import Foundation

func escape(_ s: String) -> String {
    var out = ""
    for c in s.unicodeScalars {
        switch c {
        case "\"": out += "\\\""
        case "\\": out += "\\\\"
        case "\n": out += "\\n"
        case "\r": out += "\\r"
        case "\t": out += "\\t"
        default: out.unicodeScalars.append(c)
        }
    }
    return out
}

func dumpNode(_ n: GreenNode?, _ b: inout String) {
    guard let n = n else {
        b += "null"
        return
    }
    b += "{\"t\":\"\(escape(TypeObjectName(n.TypeObject)))\",\"w\":\(n.Width),\"v\":"
    if let s = n.Value as? String {
        // Error node text is normalized away: TS and C# messages differ.
        if n.Structure == NodeStructure.ErrorNode {
            b += "null"
        } else {
            b += "\"\(escape(s))\""
        }
    } else {
        b += "null"
    }
    b += ",\"c\":["
    if let children = n.Value as? [GreenNode?] {
        var first = true
        for c in children {
            if c == nil { continue } // C# may keep null child slots; the TS dump drops them.
            if !first { b += "," }
            first = false
            dumpNode(c, &b)
        }
    }
    b += "]}"
}

let args = CommandLine.arguments
if args.count < 3 || args[1] != "--dump" {
    FileHandle.standardError.write("usage: conformance --dump <file>\n".data(using: .utf8)!)
    exit(2)
}
guard let raw = try? String(contentsOfFile: args[2], encoding: .utf8) else {
    FileHandle.standardError.write("cannot read \(args[2])\n".data(using: .utf8)!)
    exit(2)
}
// Normalize CRLF like the other harnesses.
let text = raw.replacingOccurrences(of: "\r\n", with: "\n")

let parser = ShaderBodyParser()
let res = try? parser.Parse(StringTextDocument(text), 0, SpatialCSTIndex(), ParserContext())

var b = ""
var newOffset = -1
var hasError = true
if let res = res {
    newOffset = res.NewOffset
    hasError = !res.Success || res.Error != nil
}
b += "{\"newOffset\":\(newOffset),\"hasError\":\(hasError),\"tree\":"
if let res = res {
    dumpNode(res.Node, &b)
} else {
    dumpNode(nil, &b)
}
b += ",\"recovered\":["
if let res = res {
    var first = true
    for e in res.RecoveredErrors ?? [] {
        if !first { b += "," }
        first = false
        let recovered = e.RecoveredOffset ?? -1
        b += "{\"o\":\(e.Offset),\"r\":\(recovered)}"
    }
}
b += "]}"
print(b)
