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
let testScript = fs.readFileSync('tests/test_csharp_generation.js', 'utf8');
testScript = testScript.replace(
  "import { generateFullCSharp } from '../src/lib/codegen-cs.js';",
  "import { generateFullCSharp } from '../src/lib/codegen-cs-node.js';"
);
fs.writeFileSync('tests/test_csharp_generation_node.js', testScript);

try {
  console.log("Executing verification test using tsx...");
  const output = execSync('npx tsx tests/test_csharp_generation_node.js', { encoding: 'utf8' });
  console.log(output);
} finally {
  // Clean up
  if (fs.existsSync('src/lib/codegen-cs-node.ts')) fs.unlinkSync('src/lib/codegen-cs-node.ts');
  if (fs.existsSync('tests/test_csharp_generation_node.js')) fs.unlinkSync('tests/test_csharp_generation_node.js');
}

// 3. Real compile check: the conformance project compiles generated.cs.
let hasDotnet = true;
try {
  execSync('dotnet --version', { stdio: 'ignore' });
} catch {
  hasDotnet = false;
}
if (!hasDotnet) {
  console.warn('\ndotnet not found: skipping the generated C# compile check.');
} else {
  console.log('\nCompiling the generated C# (tests/conformance/csharp)...');
  execSync('dotnet build tests/conformance/csharp -c Release --nologo -v q', { stdio: 'inherit' });
  console.log('Compile check passed: generated C# builds with no errors.');
}
