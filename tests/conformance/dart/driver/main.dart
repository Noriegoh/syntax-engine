// Conformance driver for the generated Dart parser (hand-written, not generated).
//
//  --dump <file>   print the normalized parse result as JSON, matching the C#
//                  harness format: { newOffset, hasError, tree, recovered }
//                  where tree is { t: type, w: width, v: leaf value, c: children }.
import 'dart:io';

import '../generated/ShaderBody_parser.dart';
import '../generated/syntaxengine_core.dart';

String escape(String s) {
  final b = StringBuffer();
  for (final c in s.runes) {
    switch (c) {
      case 0x22:
        b.write('\\"');
        break;
      case 0x5C:
        b.write('\\\\');
        break;
      case 0x0A:
        b.write('\\n');
        break;
      case 0x0D:
        b.write('\\r');
        break;
      case 0x09:
        b.write('\\t');
        break;
      default:
        b.writeCharCode(c);
    }
  }
  return b.toString();
}

void dumpNode(GreenNode? n, StringBuffer b) {
  if (n == null) {
    b.write('null');
    return;
  }
  b.write('{"t":"${escape(TypeObjectName(n.TypeObject))}","w":${n.Width},"v":');
  final value = n.Value;
  if (value is String) {
    // Error node text is normalized away: TS and C# messages differ.
    if (n.Structure == NodeStructure.ErrorNode) {
      b.write('null');
    } else {
      b.write('"${escape(value)}"');
    }
  } else {
    b.write('null');
  }
  b.write(',"c":[');
  if (value is List<GreenNode?>) {
    bool first = true;
    for (final c in value) {
      if (c == null) {
        continue; // C# may keep null child slots; the TS dump drops them.
      }
      if (!first) {
        b.write(',');
      }
      first = false;
      dumpNode(c, b);
    }
  }
  b.write(']}');
}

void main(List<String> args) {
  if (args.length < 2 || args[0] != '--dump') {
    stderr.writeln('usage: conformance --dump <file>');
    exit(2);
  }
  final raw = File(args[1]).readAsStringSync();
  // Normalize CRLF like the other harnesses.
  final text = raw.replaceAll('\r\n', '\n');

  final parser = ShaderBodyParser();
  final res = parser.Parse(StringTextDocument(text), 0, SpatialCSTIndex(), ParserContext());

  final b = StringBuffer();
  int newOffset = -1;
  bool hasError = true;
  if (res != null) {
    newOffset = res.NewOffset;
    hasError = !res.Success || res.Error != null;
  }
  b.write('{"newOffset":$newOffset,"hasError":$hasError,"tree":');
  if (res == null) {
    dumpNode(null, b);
  } else {
    dumpNode(res.Node, b);
  }
  b.write(',"recovered":[');
  if (res != null) {
    bool first = true;
    for (final e in res.RecoveredErrors ?? <ParseError>[]) {
      if (!first) {
        b.write(',');
      }
      first = false;
      final recovered = e.RecoveredOffset ?? -1;
      b.write('{"o":${e.Offset},"r":$recovered}');
    }
  }
  b.write(']}');
  print(b.toString());
}
