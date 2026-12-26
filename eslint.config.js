import eslint from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["dist/**", "coverage/**", "node_modules/**", ".artifacts/**", ".benchmark/**", ".pnpm-store/**"] },
  {
    files: ["scripts/**/*.mjs", "resources/metodologia/**/*.mjs"],
    languageOptions: { globals: { console: "readonly", Buffer: "readonly", URL: "readonly", process: "readonly" } },
  },
  eslint.configs.recommended,
  ...tseslint.configs.recommended,
);
