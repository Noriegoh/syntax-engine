const ws = /\s*/;
DefaultLeadingTrivia(ws);
DefaultTrailingTrivia(ws);
const ident = Element("Ident").Token(/[a-z]+/);
const value = Element("Value");
const call = Element("Call").Expects(ident).BeginScope(Token("(")).SeparatedByToken(value, Token(",")).EndScope(Token(")"));
value.OneOff(call, ident);
const root = call;
