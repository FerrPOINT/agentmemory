import { z } from "zod";
import type { IIIClient } from "iii-sdk";
import type { StateKV } from "../state/kv.js";
import { EvidenceIndex } from "../state/evidence-index.js";
import { withKeyedLock } from "../state/keyed-mutex.js";
import { getWorkspaceRow, writeWorkspaceRow, listWorkspaceRows } from "../state/workspace-recovery.js";
import { AdmissionError, readOwnerJson } from "./auth.js";
import type { PdlcConfig } from "./config.js";
import { verifyScopedMachine } from "./service-auth.js";
import { experienceAssignment, experienceFilters, experienceNote, type ExperienceAssignment, type ExperienceRole, type ExperienceTopic } from "./experience-contract.js";

const timestamp = z.iso.datetime();
const experience = z.strictObject({
  comment_id: z.uuid(), task_id: z.uuid(), task_key: z.string().regex(/^[A-Z][A-Z0-9_-]*-[0-9]+$/),
  stage: z.string().min(1), next_stage: z.string().nullable(), role: z.string().min(1), author_subject: z.string().min(1),
  source_kind: z.enum(["delivery", "requirements", "manual"]), source_id: z.string().min(1),
  previous_result_id: z.uuid().nullable(), outcome: z.string(), accepted_at: timestamp, updated_at: timestamp,
  source_sha256: z.string().regex(/^[0-9a-f]{64}$/),
  note: experienceNote,
});
export type Experience = z.infer<typeof experience>;
const ownerPage = z.strictObject({ tracker_instance_id: z.string().min(1).max(128), project_id: z.uuid(),
  access_scope_sha256: z.string().regex(/^[0-9a-f]{64}$/),
  assignment: experienceAssignment.nullable(), records: z.array(experience).max(100), next_after: z.uuid().nullable() });
const historyCursor = z.strictObject({ accepted_at: timestamp, comment_id: z.uuid() });
export const experienceRequest = z.strictObject({
  project: z.uuid(), task: z.uuid().optional(), query: z.string().max(512).default(""),
  historyTask: z.uuid().optional(), historyCursor: historyCursor.optional(), filters: experienceFilters.optional(),
  limit: z.number().int().min(1).max(30).default(10),
});
export type ExperienceRequest = z.infer<typeof experienceRequest>;
type Corpus = { instance: string; project: string; assignment: ExperienceAssignment | null; records: Experience[] };
type StoredExperience = { id: string; updatedAt: string; sourceHash: string; record: Experience | null; removedAt?: string };
const scopeFor = (instance: string, project: string) => `mem:pdlc:experience:${encodeURIComponent(instance)}:${project}`;

export async function readAuthorizedExperience(config: PdlcConfig, token: string, project: string, assignmentTask?: string): Promise<Corpus> {
  const records = new Map<string, Experience>();
  let after: string | null = null;
  let instance: string | null = null;
  let accessScope: string | null = null;
  let assignment: ExperienceAssignment | null = null;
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
        (accessScope !== null && page.access_scope_sha256 !== accessScope) ||
        (assignmentTask ? page.assignment?.task_id !== assignmentTask : page.assignment !== null) ||
        (instance !== null && JSON.stringify(assignment) !== JSON.stringify(page.assignment)) ||
        (page.next_after && after && page.next_after <= after)) throw new AdmissionError(503, "Invalid source projection");
    instance = page.tracker_instance_id;
    accessScope = page.access_scope_sha256;
    assignment = page.assignment;
    for (const record of page.records) {
      if (records.has(record.comment_id) || (after && record.comment_id <= after) ||
          (page.next_after && record.comment_id > page.next_after)) throw new AdmissionError(503, "Invalid source cursor");
      records.set(record.comment_id, record);
    }
    after = page.next_after;
    if (Date.now() - started > 20000) throw new AdmissionError(503, "Project experience scan unavailable");
  } while (after);
  return { instance: instance!, project, assignment, records: [...records.values()].filter(record =>
    !config.experienceSince || version(record.accepted_at) >= version(config.experienceSince)) };
}

// UTC owner timestamps compare at their original precision. The content hash further
// distinguishes an exact duplicate from an inconsistent source revision.
function version(value: string) {
  const [whole, fraction = ""] = value.slice(0, -1).split(".");
  return whole + "." + fraction.padEnd(9, "0");
}

const preferredTopics: Record<ExperienceRole, readonly ExperienceTopic[]> = {
  project_manager: ["business_rule", "domain_finding", "regression"],
  analyst: ["business_rule", "domain_finding", "regression"],
  architect: ["architecture_decision", "domain_finding", "defect_resolution", "operational_lesson"],
  developer: ["implementation_pattern", "defect_resolution", "review_finding", "regression", "architecture_decision"],
  reviewer: ["review_finding", "defect_resolution", "architecture_decision", "regression"],
  tester: ["regression", "defect_resolution", "business_rule", "review_finding"],
  devops: ["operational_lesson", "defect_resolution", "regression", "architecture_decision"],
};
const stageTopics: Record<string, readonly ExperienceTopic[]> = {
  Draft: ["business_rule"], Analysis: ["domain_finding", "business_rule"], Architecture: ["architecture_decision"],
  Development: ["implementation_pattern", "defect_resolution"], Rework: ["defect_resolution", "review_finding", "regression"],
  Review: ["review_finding", "defect_resolution"], Testing: ["regression"], Deployment: ["operational_lesson"],
};

// Normalize ordinary Russian inflections without changing the engine's English
// search or expanding a query into unrelated synonyms. Preserve identifiers.
const russianStop = new Set("и в во на для по с со к из за от о об до при через это тот эта те эти как что чтобы если или а но не есть был была были уже новый новая задача задачах текущий текущая проверка проверить".split(" "));
function searchTerms(text: string): string[] {
  const words = text.normalize("NFC").toLocaleLowerCase().replaceAll("ё", "е").match(/[\p{L}\p{N}]+/gu) ?? [];
  return [...new Set(words.filter(word => word.length > 1 && !russianStop.has(word)).map(word => {
    if (!/^[а-я]+$/u.test(word) || word.length < 5) return word;
    const root = word.replace(/(?:иями|ями|ами|ого|ему|ому|ыми|ими|ою|ею|ией|ием|иях|ах|ях|ов|ев|ам|ям|ом|ем|ой|ый|ий|ая|яя|ое|ее|ые|ие|ую|юю|ия|ию|ии|а|я|у|ю|ы|и|е|о|ь)$/u, "");
    return root.length >= 3 ? root : word;
  }))];
}
const searchText = (text: string) => searchTerms(text).join(" ");

export function rankExperience(records: Experience[], request: ExperienceRequest, assignment: ExperienceAssignment | null = null) {
  if ((request.task && assignment?.task_id !== request.task) || (!request.task && assignment)) {
    throw new AdmissionError(403, "Current assignment required");
  }
  const matchingTask = request.historyTask
    ? records.filter(record => record.task_id === request.historyTask)
    : records.filter(record => record.task_id !== request.task);
  const filters = request.filters;
  const eligible = matchingTask.filter(record => (!assignment || record.note.kind !== "hypothesis") &&
    (!filters?.role || record.role === filters.role) && (!filters?.stage || record.stage === filters.stage) &&
    (!filters?.topic || record.note.topic === filters.topic) &&
    (!filters?.component || record.note.component.toLocaleLowerCase().includes(filters.component.toLocaleLowerCase())));
  const cursor = request.historyCursor;
  if (!assignment && !request.query.trim()) return eligible.filter(record => !cursor || version(record.accepted_at) < version(cursor.accepted_at) ||
    (version(record.accepted_at) === version(cursor.accepted_at) && record.comment_id > cursor.comment_id))
    .sort((a, b) => version(b.accepted_at).localeCompare(version(a.accepted_at)) || a.comment_id.localeCompare(b.comment_id))
    .slice(0, request.limit).map(record => ({ ...record, relevance: null, matches: [] as string[] }));
  const primary = request.query.trim() || (assignment ? [assignment.title, assignment.goal].filter(Boolean).join(" ") : "");
  const terms = searchTerms(primary);
  if (!terms.length || !eligible.length) return [];
  const componentTerms = new Set(searchTerms(assignment?.component ?? ""));
  const substantiveTerms = terms.filter(term => !componentTerms.has(term));
  if (assignment && !substantiveTerms.length) return [];
  const context = assignment ? searchTerms([assignment.component, assignment.goal].filter(Boolean).join(" ")) : [];
  const entries = eligible.map(record => {
    const fields = { summary: record.note.summary, reason: record.note.reason,
      conditions: record.note.conditions, component: record.note.component };
    const fieldTerms = Object.entries(fields).map(([field, value]) => ({ field, terms: searchTerms(value) }));
    const documentTerms = new Set(fieldTerms.flatMap(field => field.terms));
    const matched = terms.filter(term => documentTerms.has(term));
    const componentMatch = !!assignment?.component && searchText(assignment.component) === searchText(record.note.component);
    // Agent recommendations require a substantive primary match; context and
    // profession only improve the ranking of already applicable candidates.
    if (matched.length < (assignment && terms.length > 1 ? 2 : 1) ||
        (assignment && substantiveTerms.filter(term => documentTerms.has(term)).length < Math.min(2, substantiveTerms.length))) return null;
    const matches = fieldTerms.filter(field => field.terms.some(term => terms.includes(term))).map(field => field.field);
    const roleMatch = !!assignment && preferredTopics[assignment.role].includes(record.note.topic);
    if (roleMatch) matches.push("profession");
    const stageMatch = !!assignment && (stageTopics[assignment.stage]?.includes(record.note.topic) ?? false);
    if (stageMatch) matches.push("current_stage");
    if (componentMatch && !matches.includes("component")) matches.push("component");
    const contextMatches = context.filter(term => documentTerms.has(term)).length;
    const contextWeight = context.length ? 1 + 0.25 * contextMatches / context.length : 1;
    const weight = contextWeight * (roleMatch ? 1.5 : 1) * (stageMatch ? 1.2 : 1) * (componentMatch ? 1.25 : 1) *
      (record.note.kind === "confirmed_decision" ? 1.1 : 1);
    return { record, matches, weight, content: fieldTerms.map(field => field.terms.join(" ")).join("\n") };
  }).filter(entry => entry !== null);
  if (!entries.length) return [];
  const byId = new Map(entries.map(entry => [entry.record.comment_id, entry]));
  const index = new EvidenceIndex(entries.map(entry => ({ id: entry.record.comment_id, content: entry.content })));
  const ranked = index.search(terms.join(" "), entries.length).map(result => {
    const entry = byId.get(result.id)!;
    return { ...entry.record, relevance: result.score * entry.weight, matches: entry.matches };
  }).sort((a, b) => b.relevance - a.relevance || a.comment_id.localeCompare(b.comment_id));
  // Avoid filling the recommendation limit with incidental matches when the
  // same query has substantially stronger evidence. Human browsing stays broad.
  const minimum = assignment ? (ranked[0]?.relevance ?? 0) / 4 : 0;
  const seen = new Set<string>();
  return ranked.filter(record => {
    if (record.relevance < minimum) return false;
    const key = [record.note.component, record.note.summary, record.note.conditions].map(searchText).join("\n");
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).slice(0, request.limit);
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
      const chronological = !request.task && !request.query.trim();
      const ranked = rankExperience(verified, { ...request, limit: request.limit + (chronological ? 1 : 0) }, corpus.assignment);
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
  if (input.task && (input.filters || input.historyTask || input.historyCursor)) throw new AdmissionError(400, "Assignment searches use verified role and task context");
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
    try {
      const reader = await verifyScopedMachine(config, token, "task-tracker:read");
      if (reader.kind !== "service" || reader.scopes.length !== 1) {
        throw new AdmissionError(403, "Experience synchronization requires a read-only service identity");
      }
      projects = (await readProjectDirectory(config, token)).map(project => project.id);
    }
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
