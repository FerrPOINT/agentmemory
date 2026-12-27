import { createHash } from "node:crypto";
import { describe, it, expect, vi } from "vitest";
import type { IIIClient } from "iii-sdk";
import type { StateKV } from "../src/state/kv.js";
import { registerSkillPackages, validatePackage, type SkillOperation } from "../src/pdlc/skill-package.js";

const revision = "a".repeat(40);
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
function example() {
  const files = {
    "skills/review/SKILL.md": "---\nname: review\ndescription: Check changes\n---\n# Review",
    "library/rust/SKILL.md": "---\nname: rust\ndescription: Rust basics\n---\n# Rust",
    "library/rust/references/guide.md": "# Reference",
    "background-roles/skills/project-workflow/SKILL.md": "---\nname: project-workflow\ndescription: Workflow\n---\n# Background",
  };
  return {
    revision, files, catalog: {
      schema: "pdlc-skill-catalog/v1", sourceFingerprint: "b".repeat(64),
      inputFiles: Object.fromEntries(Object.entries(files).map(([k, v]) => [k, sha(v)])),
      entries: [{ name: "review", scope: "runtime" }, { name: "rust", scope: "library" }],
    },
  };
}

describe("private skill package", () => {
  it("checks all files including references and background skills", () => {
    const good = example();
    expect(validatePackage(good).fingerprint).toMatch(/^[a-f0-9]{64}$/);
    const changed = example();
    changed.files["library/rust/references/guide.md"] = "modified";
    expect(() => validatePackage(changed)).toThrow("hash mismatch");
    const missing = example();
    delete (missing.files as Record<string, string>)["background-roles/skills/project-workflow/SKILL.md"];
    expect(() => validatePackage(missing)).toThrow("do not match");
    const escaping = example();
    (escaping.files as Record<string, string>)["library/rust/../../secret"] = "forbidden";
    expect(() => validatePackage(escaping)).toThrow();
  });

  it("keeps a pinned release immutable, allows exact retry and rejects conflicting publication", async () => {
    let handler: (request: SkillOperation) => Promise<{ status: number; package?: unknown }>;
    const sdk = { registerFunction: vi.fn((_id, fn) => { handler = fn; }) } as unknown as IIIClient;
    const records = new Map<string, unknown>();
    const kv = {
      backend: "redis",
      get: vi.fn(async (_scope, id) => records.get(id) ?? null),
      set: vi.fn(async (_scope, id, row) => { records.set(id, row); }),
    } as unknown as StateKV;
    registerSkillPackages(sdk, kv);
    expect((await handler!({ op: "read", revision })).status).toBe(404);
    expect((await handler!({ op: "publish", value: example() })).status).toBe(201);
    expect((await handler!({ op: "publish", value: example() })).status).toBe(200);
    expect((await handler!({ op: "read", revision })).package).toMatchObject(example());
    const changed = example();
    changed.catalog.entries[0].name = "missing";
    await expect(handler!({ op: "publish", value: changed })).rejects.toThrow("entrypoint");
    const conflicting = example();
    conflicting.files["library/rust/references/guide.md"] = "New reference";
    conflicting.catalog.inputFiles["library/rust/references/guide.md"] = sha("New reference");
    expect((await handler!({ op: "publish", value: conflicting })).status).toBe(409);
    expect((await handler!({ op: "read", revision })).package).toMatchObject(example());
  });
});
