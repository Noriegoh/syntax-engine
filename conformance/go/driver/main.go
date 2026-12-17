// Conformance driver for the generated Go parser (hand-written, not generated).
//
//	--dump <file>   print the normalized parse result as JSON, matching the C#
//	                harness format: { newOffset, hasError, tree, recovered }
//	                where tree is { t: type, w: width, v: leaf value, c: children }.
//
// The driver lives inside the generated module: tests/test_go_shader.ts copies
// it into conformance/go/src/driver next to the generated package.
package main

import (
	"fmt"
	"os"
	"strings"

	syntaxengine "syntaxengine"
)

func escape(s string) string {
	var b strings.Builder
	for _, c := range s {
		switch c {
		case '"':
			b.WriteString("\\\"")
		case '\\':
			b.WriteString("\\\\")
		case '\n':
			b.WriteString("\\n")
		case '\r':
			b.WriteString("\\r")
		case '\t':
			b.WriteString("\\t")
		default:
			b.WriteRune(c)
		}
	}
	return b.String()
}

func dumpNode(n *syntaxengine.GreenNode, b *strings.Builder) {
	if n == nil {
		b.WriteString("null")
		return
	}
	fmt.Fprintf(b, "{\"t\":\"%s\",\"w\":%d,\"v\":", escape(fmt.Sprint(n.TypeObject())), n.Width)
	if s, ok := n.Value.(string); ok {
		// Error node text is normalized away: TS and C# messages differ.
		if n.Structure == syntaxengine.NodeStructureErrorNode {
			b.WriteString("null")
		} else {
			b.WriteString("\"" + escape(s) + "\"")
		}
	} else {
		b.WriteString("null")
	}
	b.WriteString(",\"c\":[")
	if children, ok := n.Value.([]*syntaxengine.GreenNode); ok {
		first := true
		for _, c := range children {
			if c == nil {
				continue // C# may keep null child slots; the TS dump drops them.
			}
			if !first {
				b.WriteString(",")
			}
			first = false
			dumpNode(c, b)
		}
	}
	b.WriteString("]}")
}

func main() {
	if len(os.Args) < 3 || os.Args[1] != "--dump" {
		fmt.Fprintln(os.Stderr, "usage: conformance --dump <file>")
		os.Exit(2)
	}
	raw, err := os.ReadFile(os.Args[2])
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(2)
	}
	// Normalize CRLF like the other harnesses.
	text := strings.ReplaceAll(string(raw), "\r\n", "\n")

	parser := &syntaxengine.ShaderBodyParser{}
	res := parser.Parse(syntaxengine.NewStringTextDocument(text), 0, syntaxengine.NewSpatialCSTIndex(), syntaxengine.NewParserContext())

	var b strings.Builder
	newOffset := -1
	hasError := true
	if res != nil {
		newOffset = res.NewOffset
		hasError = !res.Success || res.Error != ""
	}
	fmt.Fprintf(&b, "{\"newOffset\":%d,\"hasError\":%v,\"tree\":", newOffset, hasError)
	if res == nil {
		dumpNode(nil, &b)
	} else {
		dumpNode(res.Node, &b)
	}
	b.WriteString(",\"recovered\":[")
	if res != nil {
		first := true
		for _, e := range res.RecoveredErrors {
			if !first {
				b.WriteString(",")
			}
			first = false
			recovered := -1
			if e.RecoveredOffset != nil {
				recovered = *e.RecoveredOffset
			}
			fmt.Fprintf(&b, "{\"o\":%d,\"r\":%d}", e.Offset, recovered)
		}
	}
	b.WriteString("]}")
	fmt.Println(b.String())
}
