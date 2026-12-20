import { dirname } from "path";
import { fileURLToPath } from "url";
import { FlatCompat } from "@eslint/eslintrc";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const compat = new FlatCompat({
  baseDirectory: __dirname,
});

const eslintConfig = [
  ...compat.extends("next/core-web-vitals", "next/typescript"),
  {
    ignores: [
      "node_modules/**",
      ".next/**",
      "out/**",
      "build/**",
      "next-env.d.ts",
      // Copied from node_modules and scanner-data before each build (scripts/scan-assets.mjs).
      "public/scan-data/**",
      // The design mockups are a record of the Phase 4 designs (docs/design/README.md), not app code.
      "docs/design/mockups/**",
    ],
  },
];

export default eslintConfig;
