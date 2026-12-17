import ts from 'typescript';
import { SyntaxElement } from './syntax-element';
import { generateFullTS, generateModularTS, GeneratedFile } from './codegen-ts';

/**
 * JavaScript target: one emitter, not two. JavaScript is the TypeScript output
 * with the type syntax erased, so it is produced by transpiling the TS files
 * per module (isolatedModules semantics - file-local analysis only). The TS
 * emitter is written to stay compatible with that: ESM imports with explicit
 * `.js` extensions, no const enums, no namespaces, no decorators.
 *
 * This module is tooling-only (it imports the TypeScript compiler); the
 * workbench never imports it.
 */

export interface JSOptions {
  namespace?: string;
  includeProfiler?: boolean;
}

const transpileOptions: ts.CompilerOptions = {
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.ESNext,
  // Erase-only: never rewrite imports, never downlevel.
  isolatedModules: true,
};

/** Erases the TypeScript type syntax from one module. */
export function transpileTSFile(fileName: string, content: string): string {
  const out = ts.transpileModule(content, { compilerOptions: transpileOptions, fileName });
  return out.outputText;
}

function toJS(file: GeneratedFile): GeneratedFile {
  return {
    name: file.name.replace(/\.ts$/, '.js'),
    content: transpileTSFile(file.name, file.content),
  };
}

/** Generates the modular JavaScript files (the TS output transpiled). */
export function generateModularJS(rootElement: SyntaxElement, options: JSOptions = {}): GeneratedFile[] {
  return generateModularTS(rootElement, { namespace: options.namespace, includeProfiler: options.includeProfiler }).map(toJS);
}

/** Generates the single-file JavaScript output (the TS output transpiled). */
export function generateFullJS(rootElement: SyntaxElement, options: JSOptions = {}): string {
  return transpileTSFile('SyntaxEngine.ts', generateFullTS(rootElement, { namespace: options.namespace, includeProfiler: options.includeProfiler }));
}
