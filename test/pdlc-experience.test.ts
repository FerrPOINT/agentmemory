import { describe, it, expect, vi } from "vitest";
import type { IIIClient } from "iii-sdk";
import type { StateKV } from "../src/state/kv.js";
import { registerExperience, rankExperience, startExperienceSync, type Experience, type ExperienceRequest } from "../src/pdlc/experience.js";
import type { ExperienceAssignment, ExperienceRole, ExperienceTopic } from "../src/pdlc/experience-contract.js";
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
    note: { kind: "observation", topic: "defect_resolution", summary, reason: "Retry can duplicate a committed write", conditions: "Lost network response", component: "tracker" } };
}
function assignment(role: ExperienceRole = "developer"): ExperienceAssignment {
  return { task_id: taskId, assignment_id: a, assignment_version: 1, role, stage: "Development", title: "Retry receipt", component: "tracker", requirement_revision: 1, goal: null };
}
function runner() {
  const state = new Map<string, unknown>();
  let handle: (payload: unknown) => Promise<{ records?: Experience[]; stored?: number; next_cursor?: {accepted_at: string; comment_id: string} | null }>;
  const sdk = { registerFunction: vi.fn((_id, fn) => { handle = fn; }) } as unknown as IIIClient;
  const kv = { backend: "redis", get: vi.fn(async (_scope, id) => state.get(id) ?? null),
    list: vi.fn(async () => [...state.values()]), set: vi.fn(async (_scope, id, row) => { state.set(id, row); }) } as unknown as StateKV;
  registerExperience(sdk, kv);
  return (records: Experience[], extra: Record<string, unknown> = {}) => handle!({ corpus: { instance: "tracker", project, assignment: null, records }, ...extra });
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
    expect(rankExperience([own, other], { ...request, task: taskId }, assignment()).map(row => row.comment_id)).toEqual([b]);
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
  const crossTask = (id: string, topic: ExperienceTopic, summary = "Retry receipt preserves the committed result") => ({
    ...record(id, summary), task_id: "276dbe28-1003-4f4a-ae06-ee38947e7db8", note: { ...record(id, summary).note, topic },
  });
  it.each<[ExperienceRole, ExperienceTopic]>([
    ["project_manager", "business_rule"], ["analyst", "domain_finding"], ["architect", "architecture_decision"],
    ["developer", "regression"], ["reviewer", "review_finding"], ["tester", "regression"], ["devops", "operational_lesson"],
  ])("prioritizes the topic relevant to %s without splitting project memory", (role, topic) => {
    const unrelatedTopic = ["project_manager", "analyst", "tester"].includes(role) ? "implementation_pattern" : "business_rule";
    const preferred = crossTask(a, topic);
    const other = crossTask(b, unrelatedTopic, "Retry receipt prevents a duplicated result");
    const result = rankExperience([other, preferred], { ...request, task: taskId, limit: 3 }, assignment(role));
    expect(result[0].comment_id).toBe(a);
    expect(result[0].matches).toContain("profession");
  });
  it("uses the verified requirement goal for automatic Russian search and excludes hypotheses and unrelated results", () => {
    const context = { ...assignment("tester"), title: "Регрессионная проверка", component: null,
      goal: "Распределение суммы при нулевом общем весе" };
    const good = crossTask(a, "regression", "Распределения суммы при нулевом общем весе проверяются двумя случаями");
    const unrelated = crossTask(b, "operational_lesson", "Развёртывание образа после выбора сервиса");
    const hypothesis = { ...good, comment_id: "4a934690-eb13-4418-8ff7-723dc6a03d20", note: { ...good.note, kind: "hypothesis" as const } };
    const result = rankExperience([unrelated, hypothesis, good], { ...request, task: taskId, query: "", limit: 3 }, context);
    expect(result.map(row => row.comment_id)).toEqual([a]);
    expect(rankExperience([good], { ...request, task: taskId, query: "несуществующая функция шифрования" }, context)).toEqual([]);
    expect(() => rankExperience([good], { ...request, task: taskId })).toThrow("Current assignment");
  });
  it("applies viewer filters and collapses duplicate lessons in search", () => {
    const first = crossTask(a, "regression");
    const second = crossTask(b, "regression");
    expect(rankExperience([first, second], { ...request, filters: { topic: "regression" } })).toHaveLength(1);
    expect(rankExperience([first], { ...request, filters: { topic: "operational_lesson" } })).toEqual([]);
  });
  it("does not give a task a note just because both refer to the same component", () => {
    const unrelated = crossTask(a, "architecture_decision", "Design the task control layout");
    unrelated.note = { ...unrelated.note, component: "tracker/task-control", reason: "One owner for manual state", conditions: "Task control layout" };
    const context = { ...assignment("reviewer"), component: "tracker/task-control", title: "Resume SQL gate tracker task control" };
    expect(rankExperience([unrelated], { ...request, task: taskId, query: "" }, context)).toEqual([]);
    expect(rankExperience([unrelated], { ...request, task: taskId, query: "tracker task control" }, context)).toEqual([]);
    const incidental = crossTask(b, "architecture_decision", "Tracker SQL layout uses a single state owner");
    incidental.note = { ...incidental.note, component: "tracker/task-control", reason: "One owner for manual state", conditions: "Task control layout" };
    const applicable = crossTask(a, "review_finding", "Resume SQL gate preserves accepted proof");
    expect(rankExperience([incidental, applicable], { ...request, task: taskId, query: "" }, context).map(row => row.comment_id)).toEqual([a]);
  });
  it("keeps substantially weaker incidental matches out of a task recommendation", () => {
    const applicable = crossTask(a, "review_finding", "Resume SQL gate preserves accepted proof for the author and transaction");
    const incidental = crossTask(b, "review_finding", "Formatting gate checks the author metadata");
    const context = { ...assignment("reviewer"), title: "Resume SQL gate accepted proof author transaction", component: null };
    expect(rankExperience([incidental, applicable], { ...request, task: taskId, query: "" }, context).map(row => row.comment_id)).toEqual([a]);
    expect(rankExperience([incidental, applicable], { ...request, query: context.title }).map(row => row.comment_id)).toContain(b);
  });
});


describe("experience synchronization service identity", () => {
  it.each(["service", "agent", "write"])("admits only an exact read service credential (%s)", async (kind) => {
    vi.useFakeTimers();
    const token = "pdlc_pat_projection-test";
    const calls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: URL) => {
      calls.push(url.pathname);
      if (url.pathname === "/auth/tokens/introspect") {
        return Response.json({ sub: project, subject_kind: kind === "agent" ? "agent" : "service",
          ...(kind === "agent" ? { subject_role: "service_account" } : {}),
          scopes: kind === "write" ? ["task-tracker:read", "task-tracker:write"] : ["task-tracker:read"],
          observed_at: new Date().toISOString(), expires_at: null });
      }
      return Response.json({ contract_version: 1, tracker_instance_id: "tracker", projects: [], next_cursor: null });
    }));
    const config = { experienceToken: token, authOrigin: "http://auth.test", trackerOrigin: "http://tracker.test" } as import("../src/pdlc/config.js").PdlcConfig;
    const stop = startExperienceSync(config, { trigger: vi.fn() } as unknown as Pick<IIIClient, "trigger">);
    try {
      await vi.advanceTimersByTimeAsync(1001);
      expect(calls).toEqual(kind === "service" ? ["/auth/tokens/introspect", "/api/v1/sdlc/project-directory"] : ["/auth/tokens/introspect"]);
    } finally { stop(); vi.unstubAllGlobals(); vi.useRealTimers(); }
  });
});
