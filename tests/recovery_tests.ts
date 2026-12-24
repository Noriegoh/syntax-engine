import { Element, SyntaxElement } from '../src/lib/syntax-element';
import { IncrementalMode, IncrementalParser, ParserOptions } from '../src/lib/spatial-index';

SyntaxElement.Reset();
const root = Element('root').Token('a').Token('b').ExpectsEOF();

function parse(disableErrorRecovery: boolean) {
  const context: any = {
    maxOffset: -1,
    maxError: null,
    expectedPaths: [],
    expectedRules: [],
    recoveredErrors: [],
    disableErrorRecovery
  };
  const parser = new IncrementalParser(new ParserOptions(IncrementalMode.None));
  return { result: parser.parse(root, 'ax', context), context };
}

const recovered = parse(false);
if (recovered.result.error || recovered.context.recoveredErrors.length === 0) {
  throw new Error('Expected recovery to resume parsing after the malformed token.');
}

const unrecovered = parse(true);
if (!unrecovered.result.error || unrecovered.context.recoveredErrors.length !== 0) {
  throw new Error('Expected disabled recovery to stop at the first parse error.');
}

console.log('recovery toggle checks passed');
