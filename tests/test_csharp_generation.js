import fs from 'fs';
import { SyntaxElement, Token, DefaultLeadingTrivia, DefaultTrailingTrivia, LiteralMatch, Element, InlinedElement, Regex, Sort } from '../src/lib/syntax-element.js';
import { generateFullCSharp } from '../src/lib/codegen-cs.js';

async function main() {
  const grammarCode = fs.readFileSync('src/components/default-grammar.txt', 'utf8');

  SyntaxElement.Reset();
  
  const codeToRun = `(function(SyntaxElement, Sort, Token, DefaultLeadingTrivia, DefaultTrailingTrivia, LiteralMatch, Element, InlinedElement, Regex) {
` + grammarCode + `
    return typeof root !== 'undefined' ? root : null;
  })`;

  const executionFunc = eval(codeToRun);
  const root = executionFunc(SyntaxElement, Sort, Token, DefaultLeadingTrivia, DefaultTrailingTrivia, LiteralMatch, Element, InlinedElement, Regex);
  if (root instanceof SyntaxElement) {
    root.autoInjectLoopBoundaries();
    console.log("Successfully loaded root element:", root.name);

    // The dev harness enables the profiler so the conformance tool's
    // --profile/--bench modes keep working; the workbench export uses the
    // default (off).
    const csCode = generateFullCSharp(root, "SyntaxEngine", true);
    console.log("Generated C# code contains " + csCode.split('\n').length + " lines.");
    fs.writeFileSync('generated.cs', csCode);
    
    // Let's inspect the code for any "MatchDFA" and see if the corresponding method exists
    const lines = csCode.split('\n');
    let methodCalls = new Set();
    let methodDeclarations = new Set();
    
    lines.forEach((line) => {
      // Find method calls like MatchDFA_Spec_XXX or MatchDFA_XXX
      const callMatches = line.match(/MatchDFA_(?:[a-zA-Z0-9_]+)/g);
      if (callMatches) {
        callMatches.forEach(m => methodCalls.add(m));
      }
      // Find method declarations
      const declMatches = line.match(/bool (MatchDFA_(?:[a-zA-Z0-9_]+))\(/);
      if (declMatches) {
        methodDeclarations.add(declMatches[1]);
      }
    });
    
    console.log(`Found ${methodCalls.size} DFA method calls.`);
    console.log(`Found ${methodDeclarations.size} DFA method declarations.`);
    
    let missing = [];
    methodCalls.forEach(call => {
      if (!methodDeclarations.has(call)) {
        missing.push(call);
      }
    });
    
    if (missing.length > 0) {
      console.error("CRITICAL ISSUE: The following DFA methods are called but not declared:", missing);
      process.exit(1);
    } else {
      console.log("SUCCESS! All called DFA methods are correctly declared in the C# output.");
    }
  } else {
    console.error("Root is not SyntaxElement");
  }
}

main().catch(console.error);
