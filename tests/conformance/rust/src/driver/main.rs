// Conformance driver for the generated Rust parser (hand-written, not generated).
//
//   --dump <file>   print the normalized parse result as JSON, matching the C#
//                   harness format: { newOffset, hasError, tree, recovered }
//                   where tree is { t: type, w: width, v: leaf value, c: children }.
//
// This mirrors tests/conformance/go/driver/main.go exactly.
#[path = "../generated/mod.rs"]
mod generated;

use std::env;
use std::fmt::Write;
use std::fs;

use generated::shader_body_parser::*;
use generated::syntaxengine_core::*;

fn escape(s: &str) -> String {
    let mut b = String::new();
    for c in s.chars() {
        match c {
            '"' => b.push_str("\\\""),
            '\\' => b.push_str("\\\\"),
            '\n' => b.push_str("\\n"),
            '\r' => b.push_str("\\r"),
            '\t' => b.push_str("\\t"),
            _ => b.push(c),
        }
    }
    b
}

fn dump_node(n: &Option<GreenNodeRef<NodeType>>, b: &mut String) {
    let n = match n {
        None => {
            b.push_str("null");
            return;
        }
        Some(n) => n,
    };
    write!(
        b,
        "{{\"t\":\"{}\",\"w\":{},\"v\":",
        escape(&format!("{:?}", n.TypeObject())),
        n.width
    )
    .unwrap();
    match &n.value {
        GreenValue::Text(s) => {
            // Error node text is normalized away: TS and C# messages differ.
            if n.structure == NodeStructure::ErrorNode {
                b.push_str("null");
            } else {
                b.push('"');
                b.push_str(&escape(s));
                b.push('"');
            }
        }
        _ => b.push_str("null"),
    }
    b.push_str(",\"c\":[");
    if let GreenValue::Children(children) = &n.value {
        let mut first = true;
        for c in children {
            if c.is_none() {
                continue; // C# may keep null child slots; the TS dump drops them.
            }
            if !first {
                b.push(',');
            }
            first = false;
            dump_node(c, b);
        }
    }
    b.push_str("]}");
}

fn main() {
    let args: Vec<String> = env::args().collect();
    if args.len() < 3 || args[1] != "--dump" {
        eprintln!("usage: conformance --dump <file>");
        std::process::exit(2);
    }
    let raw = match fs::read_to_string(&args[2]) {
        Ok(raw) => raw,
        Err(err) => {
            eprintln!("{}", err);
            std::process::exit(2);
        }
    };
    // Normalize CRLF like the other harnesses.
    let text = raw.replace("\r\n", "\n");

    let parser = ShaderBodyParser::new();
    let doc = StringTextDocument::new(&text);
    let mut memo = SpatialCSTIndex::<NodeType>::new();
    let mut ctx = ParserContext::new();
    let res = IParserRunner::Parse(&parser, &doc, 0, &mut memo, &mut ctx);

    let mut b = String::new();
    let mut new_offset = -1;
    let mut has_error = true;
    if let Some(r) = &res {
        new_offset = r.NewOffset;
        has_error = !r.Success || r.Error.is_some();
    }
    write!(b, "{{\"newOffset\":{},\"hasError\":{},\"tree\":", new_offset, has_error).unwrap();
    match &res {
        Some(r) => dump_node(&r.Node, &mut b),
        None => dump_node(&None, &mut b),
    }
    b.push_str(",\"recovered\":[");
    if let Some(r) = &res {
        let mut first = true;
        if let Some(errors) = &r.RecoveredErrors {
            for e in errors {
                if !first {
                    b.push(',');
                }
                first = false;
                let recovered = e.RecoveredOffset.unwrap_or(-1);
                write!(b, "{{\"o\":{},\"r\":{}}}", e.Offset, recovered).unwrap();
            }
        }
    }
    b.push_str("]}");
    println!("{}", b);
}
