import { z } from "zod";
import type { IIIClient } from "iii-sdk";
import type { StateKV } from "../state/kv.js";
import { EvidenceIndex } from "../state/evidence-index.js";
import { withKeyedLock } from "../state/keyed-mutex.js";
import { getWorkspaceRow, writeWorkspaceRow, listWorkspaceRows } from "../state/workspace-recovery.js";
import { AdmissionError, readOwnerJson } from "./auth.js";
import type { PdlcConfig } from "./config.js";

const timestamp = z.iso.datetime();
const experience = z.strictObject({
  comment_id: z.uuid(), task_id: z.uuid(), task_key: z.string().regex(/^[A-Z][A-Z0-9_-]*-[0-9]+$/),
  stage: z.string().min(1), next_stage: z.string().nullable(), role: z.string().min(1), author_subject: z.string().min(1),
  source_kind: z.enum(["delivery", "requirements", "manual"]), source_id: z.string().min(1),
  previous_result_id: z.uuid().nullable(), outcome: z.string(), accepted_at: timestamp, updated_at: timestamp,
  source_sha256: z.string().regex(/^[0-9a-f]{64}$/),
  note: z.strictObject({ kind: z.enum(["observation", "hypothesis", "confirmed_decision"]),
    summary: z.string().min(1).max(4096), conditions: z.string().min(1).max(2048), component: z.string().min(1).max(256) }),
});
export type Experience = z.infer<typeof experience>;
const ownerPage = z.strictObject({ tracker_instance_id: z.string().min(1).max(128), project_id: z.uuid(),
  records: z.array(experience).max(100), next_after: z.uuid().nullable() });
const historyCursor = z.strictObject({ accepted_at: timestamp, comment_id: z.uuid() });
export const experienceRequest = z.strictObject({
  project: z.uuid(), task: z.uuid().optional(), query: z.string().max(512).default(""),
  historyTask: z.uuid().optional(), historyCursor: historyCursor.optional(), limit: z.number().int().min(1).max(30).default(10),
});
export type ExperienceRequest = z.infer<typeof experienceRequest>;
type Corpus = { instance: string; project: string; records: Experience[] };
type StoredExperience = { id: string; updatedAt: string; sourceHash: string; record: Experience | null; removedAt?: string };
const scopeFor = (instance: string, project: string) => `mem:pdlc:experience:${encodeURIComponent(instance)}:${project}`;

export async function readAuthorizedExperience(config: PdlcConfig, token: string, project: string, assignmentTask?: string): Promise<Corpus> {
  const records = new Map<string, Experience>();
  let after: string | null = null;
  let instance: string | null = null;
  const started = Date.now();
  do {
    const query = new URLSearchParams({ limit: "100" });
    if (after) query.set("after", after);
    if (assignmentTask) query.set("assignment_task", assignmentTask);
    const reply = await readOwnerJson(config.trackerOrigin, `/api/v1/projects/${project}/sdlc/experience?${query}`, {
      headers: { Authorization: "Bearer " + token, Accept: "application/json" },
    }, 1_048_576);
    const page = ownerPage.parse(reply.body);
    if (page.project_id !== project || (instance !== null && instance !== page.tracker_instance_id) ||
        (page.next_after && after && page.next_after <= after)) throw new AdmissionError(503, "Invalid source projection");
    instance = page.tracker_instance_id;
    for (const record of page.records) {
      if (records.has(record.comment_id) || (after && record.comment_id <= after) ||
          (page.next_after && record.comment_id > page.next_after)) throw new AdmissionError(503, "Invalid source cursor");
      records.set(record.comment_id, record);
    }
    after = page.next_after;
    if (Date.now() - started > 20000) throw new AdmissionError(503, "Project experience scan unavailable");
  } while (after);
  return { instance: instance!, project, records: [...records.values()].filter(record =>
    !config.experienceSince || version(record.accepted_at) >= version(config.experienceSince)) };
}

// UTC owner timestamps compare at their original precision. The content hash further
// distinguishes an exact duplicate from an inconsistent source revision.
function version(value: string) {
  const [whole, fraction = ""] = value.slice(0, -1).split(".");
  return whole + "." + fraction.padEnd(9, "0");
}

export function rankExperience(records: Experience[], request: ExperienceRequest) {
  const eligible = request.historyTask
    ? records.filter(record => record.task_id === request.historyTask)
    : records.filter(record => record.task_id !== request.task);
  const cursor = request.historyCursor;
  if (!request.query.trim()) return eligible.filter(record => !cursor || version(record.accepted_at) < version(cursor.accepted_at) ||
    (version(record.accepted_at) === version(cursor.accepted_at) && record.comment_id > cursor.comment_id))
    .sort((a, b) => version(b.accepted_at).localeCompare(version(a.accepted_at)) || a.comment_id.localeCompare(b.comment_id))
    .slice(0, request.limit).map(record => ({ ...record, relevance: null, matches: [] as string[] }));
  const byId = new Map(eligible.map(record => [record.comment_id, record]));
  const index = new EvidenceIndex(eligible.map(record => ({ id: record.comment_id,
    content: [record.note.summary, record.note.conditions, record.note.component, record.stage, record.next_stage ?? "", record.outcome].join("\n") })));
  const terms = request.query.toLocaleLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  return index.search(request.query, request.limit).map(result => {
    const record = byId.get(result.id)!;
    const fields = { summary: record.note.summary, conditions: record.note.conditions, component: record.note.component,
      stage: record.stage + " " + (record.next_stage ?? ""), outcome: record.outcome };
    const matches = Object.entries(fields).filter(([, value]) => terms.some(term => value.toLocaleLowerCase().includes(term))).map(([key]) => key);
    return { ...record, relevance: result.score, matches };
  });
}

export const experienceFunction = "mem::pdlc-experience";
type ExperienceOperation = { corpus: Corpus; request?: ExperienceRequest; reconcile?: boolean; scanStarted?: string };
export function registerExperience(sdk: IIIClient, kv: StateKV) {
  sdk.registerFunction(experienceFunction, async (operation: ExperienceOperation) => {
    const { corpus } = operation;
    const scope = scopeFor(corpus.instance, corpus.project);
    const records = z.array(experience).parse(corpus.records);
    return withKeyedLock(scope, async () => {
      const verified: Experience[] = [];
      for (const record of records) {
        const current = await getWorkspaceRow<StoredExperience>(kv, scope, record.comment_id);
        if (current && version(current.updatedAt) > version(record.updated_at)) continue;
        if (current && version(current.updatedAt) === version(record.updated_at)) {
          if (current.sourceHash !== record.source_sha256) throw new Error("Conflicting experience source version");
          if (!current.record) continue;
        } else {
          await writeWorkspaceRow(kv, scope, { id: record.comment_id, updatedAt: record.updated_at,
            sourceHash: record.source_sha256, record } satisfies StoredExperience);
        }
        // Rank only freshly admitted owner records; no cached hidden records participate.
        verified.push(record);
      }
      if (operation.reconcile) {
        if (!operation.scanStarted) throw new Error("Reconciliation requires the complete scan start");
        const selected = new Set(records.map(record => record.comment_id));
        for (const current of await listWorkspaceRows<StoredExperience>(kv, scope)) {
          if (current.record && !selected.has(current.id) && version(current.updatedAt) <= version(operation.scanStarted)) {
            await writeWorkspaceRow(kv, scope, { ...current, record: null,
              removedAt: operation.scanStarted });
          }
        }
      }
      if (!operation.request) return { stored: verified.length };
      const request = operation.request;
      const chronological = !request.query.trim();
      const ranked = rankExperience(verified, { ...request, limit: request.limit + (chronological ? 1 : 0) });
      const pageRecords = ranked.slice(0, request.limit);
      const last = pageRecords.at(-1);
      const next_cursor = chronological && ranked.length > request.limit && last
        ? { accepted_at: last.accepted_at, comment_id: last.comment_id } : null;
      return { records: pageRecords, next_cursor };
    });
  });
}

export async function lookupExperience(config: PdlcConfig, sdk: Pick<IIIClient, "trigger">, token: string, input: ExperienceRequest) {
  if (input.historyCursor && input.query.trim()) throw new AdmissionError(400, "History cursor requires chronological results");
  const corpus = await readAuthorizedExperience(config, token, input.project, input.task);
  const result = await sdk.trigger({ function_id: experienceFunction, payload: { corpus, request: input } });
  const response = z.strictObject({ records: z.array(experience.extend({ relevance: z.number().nullable(), matches: z.array(z.string()) })).max(30),
    next_cursor: historyCursor.nullable() }).parse(result);
  const records = response.records.map(record => ({ ...record,
    source_url: new URL(`/tracker/issues/${record.task_key}#comment-${record.comment_id}`, config.publicOrigin).href,
  }));
  return { tracker_instance_id: corpus.instance, project_id: corpus.project, records, next_cursor: response.next_cursor };
}

const directoryPage = z.strictObject({ contract_version: z.literal(1), tracker_instance_id: z.string().min(1),
  projects: z.array(z.object({ id: z.uuid(), key: z.string(), name: z.string() })).max(100), next_cursor: z.uuid().nullable() });
export async function readProjectDirectory(config: PdlcConfig, token: string) {
  const projects = new Map<string, z.infer<typeof directoryPage>["projects"][number]>();
  let after: string | null = null;
  let instance: string | null = null;
  const started = Date.now();
  do {
    const query = new URLSearchParams({ limit: "100" });
    if (after) query.set("after", after);
    const reply = await readOwnerJson(config.trackerOrigin, "/api/v1/sdlc/project-directory?" + query, {
      headers: { Authorization: "Bearer " + token },
    }, 256000);
    const page = directoryPage.parse(reply.body);
    if ((instance !== null && instance !== page.tracker_instance_id) ||
        (after && page.next_cursor && page.next_cursor <= after)) throw new Error("Invalid project directory");
    instance = page.tracker_instance_id;
    for (const project of page.projects) {
      if (projects.has(project.id)) throw new Error("Duplicate project directory entry");
      projects.set(project.id, project);
    }
    after = page.next_cursor;
    if (Date.now() - started > 20000) throw new Error("Project directory unavailable");
  } while (after);
  return [...projects.values()];
}

/** The owner ledger is durable before polling. A failed scan never removes a record
 * or advances a cursor; the next scan converges from the same authoritative source. */
export function startExperienceSync(config: PdlcConfig, sdk: Pick<IIIClient, "trigger">) {
  const token = config.experienceToken;
  if (!token) return () => {};
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const scan = async () => {
    let projects: string[];
    try { projects = (await readProjectDirectory(config, token)).map(project => project.id); }
    catch {
      console.warn("[agentmemory] PDLC project directory unavailable; retry scheduled");
      if (!stopped) timer = setTimeout(() => { void scan(); }, 60000);
      return;
    }
    for (const project of projects) {
      if (stopped) return;
      const scanStarted = new Date().toISOString();
      try {
        const corpus = await readAuthorizedExperience(config, token, project);
        if (stopped) return;
        await sdk.trigger({ function_id: experienceFunction, payload: { corpus, reconcile: true, scanStarted } });
        console.info(`[agentmemory] PDLC experience sync: project=${project} completed_at=${new Date().toISOString()} duration_ms=${Date.now() - Date.parse(scanStarted)}`);
      } catch {
        console.warn(`[agentmemory] PDLC experience sync: project=${project} unavailable; retry scheduled`);
      }
    }
    if (!stopped) timer = setTimeout(() => { void scan(); }, 60000);
  };
  timer = setTimeout(() => { void scan(); }, 1000);
  return () => { stopped = true; if (timer) clearTimeout(timer); };
}
