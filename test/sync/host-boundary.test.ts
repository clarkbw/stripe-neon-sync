import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const SYNC = resolve(import.meta.dirname, "../../src/sync");

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? files(join(dir, e.name)) : e.name.endsWith(".ts") ? [join(dir, e.name)] : [],
  );
}

// An adopting app copies src/sync/ and edits host.ts. Anything else reaching outside would break that copy.
describe("src/sync is self-contained", () => {
  it("only host.ts imports from outside src/sync", () => {
    const leaks: string[] = [];
    for (const file of files(SYNC)) {
      if (file.endsWith("/host.ts")) continue;
      for (const [, spec] of readFileSync(file, "utf8").matchAll(/from "(\.[^"]+)"/g)) {
        const target = resolve(dirname(file), spec!);
        if (relative(SYNC, target).startsWith("..")) leaks.push(`${relative(SYNC, file)} → ${spec}`);
      }
    }
    expect(leaks).toEqual([]);
  });
});
