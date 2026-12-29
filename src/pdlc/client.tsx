import { createRoot } from "react-dom/client";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { pdlcLocales } from "@pdlc/ui/i18n";
import { PlatformProvider, ThemeProvider } from "@pdlc/ui/lib";
import {
  Button, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger,
  PlatformHeader, PlatformMark, PlatformServicesProvider, ProjectPicker, ThemeMenuItems, UserAvatar,
} from "@pdlc/ui/ui";
import { z } from "zod";
import { experienceFilters, experienceNote, experienceRole, experienceTopic } from "./experience-contract.js";
import { initialProjectId, rememberProject } from "./project-selection.js";

const root = document.getElementById("pdlc-root")!;
const basePath = root.dataset.basePath!;
const labels = createInstance();
void labels.init({
  lng: "ru", fallbackLng: "ru", resources: { ru: { translation: pdlcLocales.ru } },
  initAsync: false, interpolation: { escapeValue: false },
});
const accountShape = z.object({ id: z.string(), name: z.string(), email: z.string(), avatarPng: z.string().nullable() });
const projectShape = z.object({ projects: z.array(z.object({ id: z.string(), key: z.string(), name: z.string() })) });
type Account = z.infer<typeof accountShape>;
type Projects = z.infer<typeof projectShape>["projects"];
const cursorShape = z.object({ accepted_at: z.string(), comment_id: z.uuid() });
type HistoryCursor = z.infer<typeof cursorShape>;
const resultShape = z.object({ records: z.array(z.object({
  comment_id: z.string(), task_key: z.string(), stage: z.string(), next_stage: z.string().nullable(), role: z.string(), outcome: z.string(),
  source_kind: z.enum(["manual", "delivery", "requirements"]),
  source_url: z.url().refine(value => new URL(value).origin === location.origin),
  accepted_at: z.string(), relevance: z.number().nullable(), matches: z.array(z.string()),
  note: experienceNote,
})), next_cursor: cursorShape.nullable() });
type Results = z.infer<typeof resultShape>["records"];
type Filters = z.infer<typeof experienceFilters>;
const fields: Record<string, string> = { summary: "вывод", reason: "обоснование", conditions: "условия", component: "компонент", profession: "профессия", current_stage: "текущая стадия" };
const kinds = { observation: "Наблюдение", hypothesis: "Гипотеза", confirmed_decision: "Подтверждённое решение" };
const sources = { manual: "Ручной результат", delivery: "Принятый результат SDLC", requirements: "Подтверждённые требования" };
const topics: Record<z.infer<typeof experienceTopic>, string> = {
  business_rule: "Бизнес-правило", domain_finding: "Предметная область",
  architecture_decision: "Архитектурное решение", implementation_pattern: "Решение в реализации",
  defect_resolution: "Причина и исправление дефекта", review_finding: "Вывод ревью",
  regression: "Регрессия", operational_lesson: "Эксплуатация",
};
const roles: Record<z.infer<typeof experienceRole> | "human", string> = {
  project_manager: "PM", analyst: "Аналитик", architect: "Архитектор", developer: "Разработчик",
  reviewer: "Ревьюер", tester: "Тестировщик", devops: "DevOps", human: "Ручная работа",
};
const stages: Record<string, string> = { Draft: "Черновик", Backlog: "Бэклог", Analysis: "Анализ", Architecture: "Архитектура", Development: "Разработка", Rework: "Доработка", Review: "Ревью", Testing: "Тестирование", Deployment: "Развёртывание" };


async function owner(path: string, signal?: AbortSignal): Promise<unknown> {
  const response = await fetch(basePath + "/api/pdlc/" + path, { cache: "no-store", signal });
  if (path === "session" && (response.status === 401 || response.status === 403)) {
    document.body.hidden = true;
    location.assign(basePath + "/");
    throw new Error("Access denied");
  }
  if (!response.ok) throw new Error("PDLC service unavailable");
  return response.json();
}

function Header({ account, context }: { account: Account | null; context: ReactNode }) {
  const form = useRef<HTMLFormElement>(null);
  return <PlatformHeader
    currentServiceKey="agentmemory"
    leading={<a href={basePath + "/"} aria-label="PDLC AgentMemory" className="shrink-0"><PlatformMark size="shell" withName={false} /></a>}
    context={context}
    actions={<DropdownMenu modal={false}>
      <form ref={form} action={basePath + "/sso/logout"} method="post" hidden />
      <DropdownMenuTrigger asChild>
        <Button size="icon" variant="ghost" aria-label="Аккаунт">
          {account?.avatarPng
            ? <img className="h-8 w-8 rounded-full object-cover" alt={account.name} src={"data:image/png;base64," + account.avatarPng} />
            : account ? <UserAvatar name={account.name} userId={account.id} size="md" /> : null}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-56">
        {account && <div className="px-2 py-1.5"><div className="font-medium">{account.name}</div><div className="text-xs text-text-muted">{account.email}</div></div>}
        <ThemeMenuItems />
        <DropdownMenuItem onSelect={() => form.current?.requestSubmit()}>Выйти</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>}
  />;
}

function App() {
  const [account, setAccount] = useState<Account | null>(null);
  const [projects, setProjects] = useState<Projects | null>(null);
  const [error, setError] = useState<string | null>(null);
  const params = new URLSearchParams(location.search);
  const [selected, setSelected] = useState<{ accountId: string; projectId: string | null } | null>(null);
  const [historyTask, setHistoryTask] = useState<string | undefined>(() => {
    const result = z.uuid().safeParse(params.get("task"));
    return result.success ? result.data : undefined;
  });
  const [searchText, setSearchText] = useState("");
  const [query, setQuery] = useState("");
  const [draftFilters, setDraftFilters] = useState<Filters>({});
  const [filters, setFilters] = useState<Filters>({});
  const [historyPages, setHistoryPages] = useState<HistoryCursor[]>([]);
  const [page, setPage] = useState<{ accountId: string; projectId: string; records: Results; nextCursor: HistoryCursor | null } | null>(null);
  const [searchError, setSearchError] = useState(false);
  const project = account && selected?.accountId === account.id
    ? projects?.find(item => item.id === selected.projectId)
    : undefined;
  const selectedProjectId = project?.id;
  const currentPage = page && page.accountId === account?.id && page.projectId === selectedProjectId ? page : null;
  const results = currentPage?.records ?? null;
  const nextCursor = currentPage?.nextCursor ?? null;
  const cursor = historyPages.at(-1);

  useEffect(() => {
    setPage(null);
    setSearchError(false);
    if (!project || !account) return;
    let controller: AbortController | null = null;
    const load = () => {
      if (controller || document.visibilityState !== "visible") return;
      const current = new AbortController();
      controller = current;
      void fetch(basePath + "/api/pdlc/experience", {
        method: "POST", cache: "no-store", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ project: project.id, query, historyTask, historyCursor: cursor, filters, limit: 20 }),
        signal: AbortSignal.any([current.signal, AbortSignal.timeout(25000)]),
      }).then(async response => {
        if (!response.ok) throw new Error("Experience unavailable");
        return resultShape.parse(await response.json());
      }).then(page => { if (!current.signal.aborted) { setPage({ accountId: account.id, projectId: project.id, records: page.records, nextCursor: page.next_cursor }); setSearchError(false); } })
        .catch(() => { if (!current.signal.aborted) { setPage(null); setSearchError(true); } })
        .finally(() => { if (controller === current) controller = null; });
    };
    load();
    const timer = window.setInterval(load, 30000);
    document.addEventListener("visibilitychange", load);
    return () => { controller?.abort(); clearInterval(timer); document.removeEventListener("visibilitychange", load); };
  }, [selectedProjectId, account?.id, query, historyTask, cursor, filters]);
  useEffect(() => {
    let current: AbortController | null = null;
    const load = () => {
      if (current || document.visibilityState !== "visible") return;
      const request = new AbortController();
      current = request;
      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(6000)]);
      void Promise.all([owner("session", signal), owner("projects", signal)])
        .then(([session, list]) => {
          if (request.signal.aborted) return;
          const nextAccount = accountShape.parse(session);
          const nextProjects = projectShape.parse(list).projects;
          const restored = initialProjectId(nextAccount.id, nextProjects, params);
          setSelected(current => current?.accountId === nextAccount.id ? current : { accountId: nextAccount.id, projectId: restored });
          setAccount(nextAccount);
          setProjects(nextProjects);
          setError(null);
        })
        .catch(() => {
          if (!request.signal.aborted) {
            setAccount(null);
            setProjects(null);
            setError("Не удалось подтвердить доступ к проектам PDLC.");
          }
        })
        .finally(() => { if (current === request) current = null; });
    };
    load();
    const timer = window.setInterval(load, 30000);
    window.addEventListener("pageshow", load);
    document.addEventListener("visibilitychange", load);
    return () => { current?.abort(); clearInterval(timer); window.removeEventListener("pageshow", load); document.removeEventListener("visibilitychange", load); };
  }, []);
  return <>
    <Header account={account} context={<div className="flex min-w-0 items-center" data-namespace-picker>
      <ProjectPicker
        aria-label="Проект"
        value={selectedProjectId ?? ""}
        options={(projects ?? []).map(item => ({ value: item.id, label: item.name, projectKey: item.key }))}
        placeholder={projects === null && !error ? "Загрузка…" : "Выберите проект"}
        allowEmpty={false}
        disabled={!account || !projects?.length}
        className="max-w-52"
        onChange={id => {
          if (!account || !projects?.some(item => item.id === id)) return;
          rememberProject(account.id, id);
          if (id === selectedProjectId) return;
          setSelected({ accountId: account.id, projectId: id });
          setHistoryTask(undefined);
          setHistoryPages([]);
          setPage(null);
          setSearchError(false);
        }}
      />
    </div>} />
    <main className="pdlc-main">
      <h1 className="text-2xl font-semibold">Опыт проекта{project ? ` · ${project.name}` : ""}{project && historyTask ? " · задача" : ""}</h1>
      {error ? <p role="alert" className="text-danger mt-3">{error}</p> : projects === null
        ? <p role="status" className="text-text-muted mt-3">Загрузка проектов…</p>
        : projects.length === 0 ? <p className="text-text-muted mt-3">Нет доступных проектов.</p>
        : !project || !account ? <p className="text-text-muted mt-3">Выберите проект в верхней панели.</p>
        : <section className="experience-panel">
            <form className="experience-search" onSubmit={event => { event.preventDefault(); setHistoryPages([]); setQuery(searchText.trim()); setFilters(draftFilters); }}>
              <input aria-label="Поиск опыта" placeholder="Решение, ошибка или компонент" value={searchText} onChange={event => setSearchText(event.target.value)} maxLength={512} />
              <Button type="submit">Найти</Button>
              <Button type="button" variant="outline" onClick={() => { setSearchText(""); setQuery(""); setDraftFilters({}); setFilters({}); setHistoryTask(undefined); setHistoryPages([]); }}>История</Button>
              <div className="flex flex-wrap gap-2 w-full">
                <select aria-label="Роль автора" value={draftFilters.role ?? ""} onChange={event => setDraftFilters(value => ({ ...value, role: (event.target.value || undefined) as Filters["role"] }))}>
                  <option value="">Все роли</option>{Object.entries(roles).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                </select>
                <select aria-label="Стадия" value={draftFilters.stage ?? ""} onChange={event => setDraftFilters(value => ({ ...value, stage: event.target.value || undefined }))}>
                  <option value="">Все стадии</option>{Object.entries(stages).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                </select>
                <select aria-label="Тема опыта" value={draftFilters.topic ?? ""} onChange={event => setDraftFilters(value => ({ ...value, topic: (event.target.value || undefined) as Filters["topic"] }))}>
                  <option value="">Все темы</option>{Object.entries(topics).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                </select>
                <input aria-label="Компонент" placeholder="Компонент" value={draftFilters.component ?? ""} maxLength={256} onChange={event => setDraftFilters(value => ({ ...value, component: event.target.value || undefined }))} />
              </div>
            </form>
            {searchError ? <p role="alert" className="text-danger">Не удалось получить подтверждённый опыт проекта.</p> : results === null
              ? <p role="status" className="text-text-muted">Загрузка опыта…</p> : results.length === 0
              ? <p className="text-text-muted">Нет подходящих записей.</p>
              : <ul className="experience-list">{results.map(record => <li key={record.comment_id}>
                <div className="experience-meta"><span>{topics[record.note.topic]} · {kinds[record.note.kind]}</span><span>{stages[record.stage] ?? record.stage}{record.next_stage && record.next_stage !== record.stage ? " → " + (stages[record.next_stage] ?? record.next_stage) : ""} · {roles[record.role as keyof typeof roles] ?? record.role}</span><time dateTime={record.accepted_at}>{new Date(record.accepted_at).toLocaleDateString("ru-RU")}</time></div>
                <h3 className="font-medium">{record.note.summary}</h3>
                <p className="text-text-muted mt-2"><strong>Обоснование:</strong> {record.note.reason}</p>
                <p className="text-text-muted mt-2"><strong>Применимо:</strong> {record.note.conditions}</p>
                {record.relevance !== null && <p className="text-xs text-text-muted mt-2">Совпадение по {record.matches.length ? record.matches.map(field => fields[field] ?? field).join(", ") : "содержанию результата"}</p>}
                <div className="experience-meta mt-3"><span>{record.note.component}</span><span>{sources[record.source_kind]}</span><a href={record.source_url}>Запись {record.task_key} и источник</a></div>
              </li>)}</ul>}
            {!query && (historyPages.length > 0 || nextCursor) && <div className="flex justify-between gap-2 mt-4">
              <Button variant="outline" disabled={!historyPages.length} onClick={() => setHistoryPages(pages => pages.slice(0, -1))}>Предыдущая</Button>
              <Button variant="outline" disabled={!nextCursor} onClick={() => { if (nextCursor) setHistoryPages(pages => [...pages, nextCursor]); }}>Следующая</Button>
            </div>}
          </section>}
    </main>
  </>;
}

createRoot(root).render(<I18nextProvider i18n={labels}><ThemeProvider><PlatformProvider configUrl={basePath + "/api/pdlc/branding"} serviceName="AgentMemory"><PlatformServicesProvider catalogUrl={basePath + "/api/pdlc/catalog"}><App /></PlatformServicesProvider></PlatformProvider></ThemeProvider></I18nextProvider>);
