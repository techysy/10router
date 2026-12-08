// Regression guard for the quota page crash on 2026-12-08 (test.33):
// `Cannot access 'tY' before initialization` — after minification, the
// settings-load effect depended on `applyVisibilityMap` while that `const`
// was declared ~60 lines LATER in the function body. React evaluates the
// dependency array during render, so the module hit a TDZ error and the
// whole page rendered "This page couldn't load". Source-contract test:
// declaration must precede every hook dependency that names it.
import { describe, it, expect } from "vitest";
import fs from "node:fs";

const src = fs.readFileSync(
  new URL("../../src/app/(dashboard)/dashboard/usage/components/ProviderLimits/index.js", import.meta.url),
  "utf8",
);

describe("ProviderLimits hook declaration order", () => {
  it("declares applyVisibilityMap before the settings-load effect that depends on it", () => {
    const decl = src.indexOf("const applyVisibilityMap = useCallback(");
    const effect = src.indexOf('fetch("/api/settings", { cache: "no-store" })');
    expect(decl, "applyVisibilityMap declaration missing").toBeGreaterThan(-1);
    expect(effect, "settings-load effect missing").toBeGreaterThan(-1);
    expect(decl, "applyVisibilityMap must be declared before the effect that lists it as a dependency").toBeLessThan(effect);
  });

  it("has no hook dependency array that names an identifier declared later in the file", () => {
    const lines = src.split("\n");
    const declarationLine = new Map();
    lines.forEach((line, i) => {
      const m = /^\s*(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=/.exec(line);
      if (m && !declarationLine.has(m[1])) declarationLine.set(m[1], i + 1);
    });
    const tdz = [];
    lines.forEach((line, i) => {
      const deps = /\}\s*,\s*\[([^\]]+)\]\s*\)/.exec(line);
      if (!deps) return;
      for (const raw of deps[1].split(",")) {
        const name = raw.trim();
        if (!/^[A-Za-z_$][\w$]*$/.test(name)) continue;
        const dl = declarationLine.get(name);
        if (dl && dl > i + 1) tdz.push(`${name} used at ${i + 1}, declared at ${dl}`);
      }
    });
    expect(tdz, "TDZ-prone hook dependencies").toEqual([]);
  });
});
