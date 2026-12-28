import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";

const eslintConfig = defineConfig([
  ...nextVitals,
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    // Generated output in a developer checkout — never source: the packed
    // standalone CLI (cli/app), Next's alternate dist dirs, electron-builder's
    // output and the CLI build/deploy artifacts.
    ".next-*/**",
    "cli/app/**",
    "desktop/dist*/**",
    "build-out/**",
  ]),
]);

export default eslintConfig;
