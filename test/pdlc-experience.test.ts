import { describe, it, expect, vi } from "vitest";
import type { IIIClient } from "iii-sdk";
import type { StateKV } from "../src/state/kv.js";
import { registerExperience, rankExperience, type Experience, type ExperienceRequest } from "../src/pdlc/experience.js";
const project = "b830a9de-5c53-4d3c-99b7-b733fa462ac7";
const taskId = "983dbe28-1003-4f4a-ae06-ee38947e7db8";
const a = "8e317f99-1028-4656-8ca6-1468af778049";
const b = "9e317f99-1028-4656-8ca6-1468af778049";
const initial = "2026-12-27T06:00:00.123456Z";
const changed = "2026-12-27T06:00:00.123457Z";
function record(id: string, summary: string, updated_at = initial): Experience {
  return { comment_id: id, task_id: taskId, task_key: "PDLC-TASK-112", stage: "Testing", next_stage: "Development", role: "tester", author_subject: project,
    source_kind: "delivery", source_id: id, previous_result_id: null, outcome: "rework", accepted_at: initial, updated_at,
    source_sha256: updated_at === initial ? "a".repeat(64) : "b".repeat(64),
    note: { kind: "observation", summary, conditions: "Lost network response", component: "tracker" } };
}
function runner() {
  const state = new Map<string, unknown>();
  let handle: (payload: unknown) => Promise<{ records?: Experience[]; stored?: number; next_cursor?: {accepted_at: string; comment_id: string} | null }>;
  const sdk = { registerFunction: vi.fn((_id, fn) => { handle = fn; }) } as unknown as IIIClient;
  const kv = { backend: "redis", get: vi.fn(async (_scope, id) => state.get(id) ?? null),
    list: vi.fn(async () => [...state.values()]), set: vi.fn(async (_scope, id, row) => { state.set(id, row); }) } as unknown as StateKV;
  registerExperience(sdk, kv);
  return (records: Experience[], extra: Record<string, unknown> = {}) => handle!({ corpus: { instance: "tracker", project, records }, ...extra });
}
const request: ExperienceRequest = { project, query: "retry receipt", limit: 10 };
describe("project experience projection", () => {
  it("ranks only authorized owner records, including after a prior broader sync", async () => {
    const run = runner();
    const allowed = record(a, "Retry preserves receipt");
    const hidden = record(b, "Retry receipt secret other space");
    await run([allowed, hidden]);
    expect((await run([allowed], { request })).records?.map(row => row.comment_id)).toEqual([a]);
    expect((await run([], { request })).records).toEqual([]);
    expect(rankExperience([allowed], { ...request, query: "" })[0].relevance).toBeNull();
  });
  it("preserves source precision, exact retries, correction and removal against late replay", async () => {
    const run = runner();
    const original = record(a, "Retry original receipt");
    const corrected = record(a, "Retry corrected receipt", changed);
    expect((await run([original], { request })).records?.[0].note.summary).toBe(original.note.summary);
    expect((await run([corrected], { request })).records?.[0].note.summary).toBe(corrected.note.summary);
    expect((await run([original], { request })).records).toEqual([]);
    expect((await run([corrected], { request })).records?.[0].note.summary).toBe(corrected.note.summary);
    await expect(run([{ ...corrected, source_sha256: "c".repeat(64) }], { request })).rejects.toThrow("Conflicting experience");
    await run([], { reconcile: true, scanStarted: "2026-12-27T07:00:00Z" });
    expect((await run([corrected], { request })).records).toEqual([]);
  });
  it("shares experience from other tasks while preserving explicit task history", () => {
    const own = record(a, "Retry own receipt");
    const other = { ...record(b, "Retry cross-task receipt"), task_id: "276dbe28-1003-4f4a-ae06-ee38947e7db8" };
    expect(rankExperience([own, other], { ...request, task: taskId }).map(row => row.comment_id)).toEqual([b]);
    expect(rankExperience([own, other], { ...request, historyTask: taskId }).map(row => row.comment_id)).toEqual([a]);
  });
  it("pages the entire authorized history at stable timestamp and comment boundaries", async () => {
    const run = runner();
    const notes = [record(b, "Second result"), record(a, "First result")];
    const query = { ...request, query: "", limit: 1, historyTask: taskId };
    const first = await run(notes, { request: query });
    expect(first.records?.map(row => row.comment_id)).toEqual([a]);
    expect(first.next_cursor).toEqual({ accepted_at: initial, comment_id: a });
    const second = await run(notes, { request: { ...query, historyCursor: first.next_cursor } });
    expect(second.records?.map(row => row.comment_id)).toEqual([b]);
    expect(second.next_cursor).toBeNull();
  });
});
