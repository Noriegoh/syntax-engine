import fs from 'fs';
import { execSync } from 'child_process';

// 1. Read codegen-cs.ts and replace the raw text import with fs.readFileSync
let codegenContent = fs.readFileSync('src/lib/codegen-cs.ts', 'utf8');
codegenContent = codegenContent.replace(
  "import csharpCoreTemplate from './csharp-core.txt?raw';",
  "import fs from 'fs'; const csharpCoreTemplate = fs.readFileSync('src/lib/csharp-core.txt', 'utf8');"
);

// Write to a temporary file
fs.writeFileSync('src/lib/codegen-cs-node.ts', codegenContent);

// 2. Overwrite test_csharp_generation.js to import from the node-compatible version
let testScript = fs.readFileSync('test_csharp_generation.js', 'utf8');
testScript = testScript.replace(
  "import { generateFullCSharp } from './src/lib/codegen-cs.js';",
  "import { generateFullCSharp } from './src/lib/codegen-cs-node.js';"
);
fs.writeFileSync('test_csharp_generation_node.js', testScript);

try {
  console.log("Executing verification test using tsx...");
  const output = execSync('npx tsx test_csharp_generation_node.js', { encoding: 'utf8' });
  console.log(output);
} finally {
  // Clean up
  if (fs.existsSync('src/lib/codegen-cs-node.ts')) fs.unlinkSync('src/lib/codegen-cs-node.ts');
  if (fs.existsSync('test_csharp_generation_node.js')) fs.unlinkSync('test_csharp_generation_node.js');
}
