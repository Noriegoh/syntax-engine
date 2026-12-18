/**
 * Example grammars shown in the workbench's Open menu.
 *
 * Each entry is a full project (grammar + sample input) that replaces the
 * current editor state when loaded. The snippets are plain DSL code, exactly
 * what the workbench editor evaluates; String.raw keeps regex escapes intact.
 */
export interface ExampleGrammar {
  id: string;
  name: string;
  description: string;
  grammar: string;
  input: string;
}

const jsonGrammar = String.raw`// JSON - objects, arrays and the scalar values
const ws = /\s+/;
DefaultLeadingTrivia(ws);

const jsonString = Token(/"(?:[^"\\]|\\.)*"/, "String");
const jsonNumber = Token(/-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/, "Number");
const jsonBool = Element("Boolean").Token(/true|false/);
const jsonNull = Element("Null").Token("null");

// Self-referencing, so the elements are declared before their rules.
const jsonValue = Element("Value");
const jsonObject = Element("Object");
const jsonArray = Element("Array");

const pair = Element("Pair")
  .Expects(jsonString).As("key")
  .Token(":")
  .Expects(jsonValue).As("value");

jsonObject
  .BeginScope(Token("{"))
  .SeparatedBy(pair, Token(","), { allowTrailing: true })
  .EndScope(Token("}"));

jsonArray
  .BeginScope(Token("["))
  .SeparatedBy(jsonValue, Token(","), { allowTrailing: true })
  .EndScope(Token("]"));

jsonValue.OneOff(jsonObject, jsonArray, jsonString, jsonNumber, jsonBool, jsonNull);

const root = Element("Json")
  .LeadingTrivia()
  .Expects(jsonValue)
  .TrailingTrivia()
  .ExpectsEOF();
`;

const arithmeticGrammar = String.raw`// Arithmetic - precedence through rule layering
const ws = /\s+/;
DefaultLeadingTrivia(ws);

const number = Token(/(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)/, "Number");

// Declared first: they reference each other (parentheses contain expressions).
const expression = Element("Expression");
const term = Element("Term");
const factor = Element("Factor");

const group = Element("Group")
  .BeginScope(Token("("))
  .Expects(expression)
  .EndScope(Token(")"));

// expression := term (('+' | '-') term)*
expression.SeparatedBy(term, Token(/[+-]/));
// term := factor (('*' | '/') factor)*
term.SeparatedBy(factor, Token(/[*/]/));
// factor := number | '(' expression ')'
factor.OneOffToken(number, group);

const root = Element("Arithmetic")
  .LeadingTrivia()
  .Expects(expression)
  .TrailingTrivia()
  .ExpectsEOF();
`;

const miniLangGrammar = String.raw`// MiniLang - statements, blocks and error recovery
// One combined trivia pattern: DefaultLeadingTrivia takes a single pattern.
const trivia = /\s+|\/\/[^\n]*/;
DefaultLeadingTrivia(trivia);
DefaultTrailingTrivia(trivia);

const id = Token(/[a-zA-Z_][a-zA-Z0-9_]*/, "Identifier");
const number = Token(/[0-9]+/, "Number");

// Declared first: blocks contain statements, statements contain blocks.
const expression = Element("Expression");
const block = Element("Block");

const atom = Element("Atom").OneOffToken(id, number);
expression.SeparatedBy(atom, Token(/[+\-*<>]/));

const letStatement = Element("LetStatement")
  .Token("let")
  .Expects(id).As("name")
  .Token("=")
  .Expects(expression).As("value")
  .Token(";");

const printStatement = Element("PrintStatement")
  .Token("print")
  .BeginScope(Token("("))
  .Expects(expression)
  .EndScope(Token(")"))
  .Token(";");

const ifStatement = Element("IfStatement")
  .Token("if")
  .BeginScope(Token("("))
  .Expects(expression)
  .EndScope(Token(")"))
  .Expects(block);

block
  .BeginScope(Token("{"))
  .ZeroOrMore(letStatement, printStatement, ifStatement, block)
  .EndScope(Token("}"));

const root = Element("MiniLang")
  .LeadingTrivia()
  .ZeroOrMore(letStatement, printStatement, ifStatement, block)
  .TrailingTrivia()
  .ExpectsEOF();
`;

export const EXAMPLE_GRAMMARS: ExampleGrammar[] = [
  {
    id: 'json',
    name: 'JSON',
    description: 'Objects, arrays and scalar values with trailing-comma tolerance.',
    grammar: jsonGrammar,
    input: `{
  "name": "SyntaxEngine",
  "version": 1,
  "stable": true,
  "tags": ["parser", "cst", "incremental"],
  "author": { "org": "SubQ", "extra": null },
}`,
  },
  {
    id: 'arithmetic',
    name: 'Arithmetic',
    description: 'Operator precedence through rule layering (sum > product > factor).',
    grammar: arithmeticGrammar,
    input: `1 + 2 * (3 - 4) / 5.5`,
  },
  {
    id: 'minilang',
    name: 'MiniLang',
    description: 'A tiny statement language with blocks, ifs and error recovery.',
    grammar: miniLangGrammar,
    input: `// MiniLang demo
let x = 10;
if (x > 5) {
  print(x + 1);
}
`,
  },
];
