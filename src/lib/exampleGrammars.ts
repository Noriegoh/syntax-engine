/**
 * Example grammars shown in the workbench library.
 *
 * The list is intentionally empty for now: the UI section is in place and
 * entries are added later. Each entry is a full project (grammar + sample
 * input) that replaces the current editor state when loaded.
 */
export interface ExampleGrammar {
  id: string;
  name: string;
  description: string;
  grammar: string;
  input: string;
}

export const EXAMPLE_GRAMMARS: ExampleGrammar[] = [];
