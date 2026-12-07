import { readFileSync, writeFileSync } from "node:fs";

const idl = JSON.parse(readFileSync(new URL("../../../idl/sors.json", import.meta.url), "utf8"));
writeFileSync(
  new URL("../src/generated-idl.ts", import.meta.url),
  `// Generated from idl/sors.json. Do not edit.\nexport const idl = ${JSON.stringify(idl, null, 2)} as const;\n`,
);
