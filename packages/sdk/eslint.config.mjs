import tseslint from "typescript-eslint";

export default [
  { ignores: ["dist/", "src/generated-idl.ts"] },
  ...tseslint.configs.recommended,
];
