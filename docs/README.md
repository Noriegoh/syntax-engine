# SyntaxEngine Workbench

An interactive developer environment and debugger for designing **scannerless, error-resilient parsers** with a code-first, fluent JavaScript/TypeScript API. 

The **SyntaxEngine Workbench** empowers language and tool creators to rapidly prototype, visualize, and debug complex context-free grammars. 

Similar to ANTLR, SyntaxEngine lets you export an highly optimize parser code on various language (only c# supported at the moment :) )

This project is still in its development phase, bugs are inevitable.
---

## 🚀 Key Architectural Advantages

### 1. Scannerless, Single-Phase Parsing
Conventional compilers separate lexing (tokenizing) and grammatical parsing into two independent passes. SyntaxEngine uses a **scannerless parser design** where rules operate directly on the raw text character stream using character-level literals, regular expressions, and fluent chains. This simplifies rule authoring and preserves precise byte locations of syntactical constructs during phase changes.

### 2. Industry-Grade Built-In Error Recovery
Typical compiler pipelines crash on the first syntactic error (such as a missing closing curly brace or semicolon).
SyntaxEngine grammars detects and recovers errors at critical positions, giving you a valid syntax tree even with forgivable errors.

---

## 🛠️ Feature Overview & Workspace Modules

The workbench is divided into two highly tailored workflows, optimized for development, visualization, and validation:

### 1. Grammar Designer View
The primary environment for writing and mapping syntax element logic:
*   **Live Fluent Rule Editor**: An embedded code editor featuring Prism syntax highlighting, matching helper brackets, and reactive compiling. As you change your fluent chains, the engine rebuilds.
*   **Visual Grammar Flow**: Stagger-animated rule detail panels, visual dependencies lists, and custom cross-rule references (`referencedBy` and `references`).

### 2. Interactive Parser Playground
A live feedback loop for pasting and checking actual source scripts:
*   **Code Input Console**: Drag-and-drop or select sample source files.
*   **Diagnostics Panel**: View real-time parse statistics (e.g., byte length parsed, AST nodes generated, specific compilation performance timing, and deep error trace records).
*   **Concrete Syntax Tree (CST) Canvas**: An interactive high-performance node explorer driven by `react-zoom-pan-pinch`.
    *   **Zoom & Pan Controls**: Glide, drag, and scale through expansive structures easily.
    *   **Node Highlighting**: Select any parsed tree element to see the exact corresponding source span highlighted.
    *   **Compact Mode**: Quickly collapse leaf nodes to visualize complex hierarchical boundaries.
*   **Abstract Syntax Tree (AST) Explorer**: Visualizes the finalized AST hierarchy. Uses `.Hide()` instructions to discard metadata of token layout (such as whitespaces and comments) for a cleaner representation.

---

## 🧩 Fluent API Reference & Pattern Engine

SyntaxEngine structures parsing chains with a human-scannable fluent builder interface
See [SKILL.md](SKILL.md) for more info.

---

## 💻 Technical Core & Setup

The workbench is modern, fast, and light, powered by the following stack:
*   **Frontend Core**: [React JS](https://react.dev) with [Vite](https://vite.dev) and fully strict TypeScript static type checks.
*   **Animation**: Physics transitions and staggered entrance menus styled with [Motion](https://motion.dev).
*   **Icons**: Scalable vector icons powered by `lucide-react`.
*   **Tree Engine**: Collapsible nodes and custom scrollbars for deep inspect scopes.
*   **Bundling**: Configured using Tailwind CSS and Vite asset bundlers.

### Project Scripts

Run the development environment locally:

```bash
# Install dependencies
npm install

# Run the live development server on port 3000
npm run dev

# Compile the application for production build
npm run build

# Run the TypeScript type check and linter
npm run lint

# Desktop app (Tauri): dev window, or a packaged build
npm run tauri dev
npm run tauri build

# Build the syntax-engine CLI (npm bin, dist/cli.cjs)
npm run build:cli
```
