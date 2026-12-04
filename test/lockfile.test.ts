import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

// .npmrc's replace-registry-host keeps a developer's npm proxy out of the lockfile; this catches it if it doesn't.
it("the lockfile records only public npm registry URLs", () => {
  const lock = JSON.parse(readFileSync(new URL("../package-lock.json", import.meta.url), "utf8")) as {
    packages: Record<string, { resolved?: string }>;
  };
  const elsewhere = Object.entries(lock.packages)
    .filter(([, p]) => p.resolved !== undefined && !p.resolved.startsWith("https://registry.npmjs.org/"))
    .map(([name, p]) => `${name} → ${p.resolved}`);
  expect(elsewhere).toEqual([]);
});
