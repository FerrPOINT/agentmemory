import { createHash } from "node:crypto";
import { stableStringify } from "../capture/event-id.js";
import { z } from "zod";
import type { IIIClient } from "iii-sdk";
import type { StateKV } from "../state/kv.js";
import { KV } from "../state/schema.js";
import { withKeyedLock } from "../state/keyed-mutex.js";
import { getWorkspaceRow, writeWorkspaceRow } from "../state/workspace-recovery.js";

export const skillRevision = z.string().regex(/^[a-f0-9]{40}$/);
const hexHash = z.string().regex(/^[a-f0-9]{64}$/);
export const skillCatalog = z.object({
  schema: z.literal("pdlc-skill-catalog/v1"),
  sourceFingerprint: hexHash,
  inputFiles: z.record(z.string(), hexHash),
  entries: z.array(z.looseObject({ name: z.string().regex(/^[a-z][a-z0-9-]*$/), scope: z.enum(["runtime", "library"]) })).max(250),
});
const packageBody = z.strictObject({
  revision: skillRevision,
  catalog: skillCatalog,
  files: z.record(z.string(), z.string().max(512_000)),
});
export type SkillPackage = z.infer<typeof packageBody>;
type StoredPackage = SkillPackage & { id: string; fingerprint: string; publishedAt: string };
const hash = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");

function eligible(path: string) {
  return /^(?:(?:skills|library|background-roles\/skills)\/[a-z][a-z0-9-]*\/(?:SKILL\.md|metadata\.json|references\/[a-z0-9-]+\.md)|licenses\/[A-Za-z0-9_.-]+|sources\.json)$/.test(path);
}

export function validatePackage(input: unknown): { package: SkillPackage; fingerprint: string } {
  const pkg = packageBody.parse(input);
  const inventory = Object.keys(pkg.catalog.inputFiles).filter(eligible).sort();
  if (!inventory.length || inventory.length > 2000 ||
      JSON.stringify(Object.keys(pkg.files).sort()) !== JSON.stringify(inventory)) {
    throw new Error("Skill package files do not match the catalog");
  }
  // Reject unexpected paths within a skill rather than silently dropping a required resource.
  for (const path of Object.keys(pkg.catalog.inputFiles)) {
    if (/^(skills|library|background-roles\/skills)\//.test(path) && !eligible(path)) throw new Error("Unsupported skill resource path");
  }
  for (const path of inventory) {
    if (hash(pkg.files[path]) !== pkg.catalog.inputFiles[path]) throw new Error("Skill package hash mismatch: " + path);
  }
  for (const entry of pkg.catalog.entries) {
    const folder = entry.scope === "runtime" ? "skills" : "library";
    if (!pkg.files[`${folder}/${entry.name}/SKILL.md`]?.startsWith(`---\nname: ${entry.name}\n`)) {
      throw new Error("Missing skill entrypoint: " + entry.name);
    }
  }
  const fingerprint = hash(stableStringify({
    revision: pkg.revision, catalog: pkg.catalog,
    files: inventory.map(path => [path, pkg.catalog.inputFiles[path]]),
  }));
  return { package: pkg, fingerprint };
}

export const skillFunction = "mem::pdlc-skill-package";
export type SkillOperation = { op: "publish"; value: unknown } | { op: "read"; revision: string };
export function registerSkillPackages(sdk: IIIClient, kv: StateKV) {
  sdk.registerFunction(skillFunction, async (request: SkillOperation) => {
    const scope = KV.pdlcSkills;
    const verified = request.op === "publish" ? validatePackage(request.value) : null;
    const revision = request.op === "read" ? skillRevision.parse(request.revision) : verified!.package.revision;
    return withKeyedLock(scope, async () => {
      const current = await getWorkspaceRow<StoredPackage>(kv, scope, revision);
      if (request.op === "read") return current ? { status: 200, package: current } : { status: 404 };
      if (!verified) throw new Error("Invalid skill operation");
      if (current) return current.fingerprint === verified.fingerprint
        ? { status: 200, revision, fingerprint: current.fingerprint }
        : { status: 409 };
      const row = { ...verified.package, id: revision, fingerprint: verified.fingerprint, publishedAt: new Date().toISOString() };
      await writeWorkspaceRow(kv, scope, row);
      return { status: 201, revision, fingerprint: row.fingerprint };
    });
  });
}
