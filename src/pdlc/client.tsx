import { createRoot } from "react-dom/client";
import { useEffect, useRef, useState } from "react";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { pdlcLocales } from "@pdlc/ui/i18n";
import { PlatformProvider, ThemeProvider } from "@pdlc/ui/lib";
import {
  Button, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger,
  PlatformHeader, PlatformMark, PlatformServicesProvider, ThemeMenuItems, UserAvatar,
} from "@pdlc/ui/ui";
import { z } from "zod";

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

function Header({ account }: { account: Account | null }) {
  const form = useRef<HTMLFormElement>(null);
  return <PlatformHeader
    currentServiceKey="agentmemory"
    leading={<a href={basePath + "/"} aria-label="PDLC AgentMemory" className="shrink-0"><PlatformMark size="shell" withName={false} /></a>}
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
          setAccount(accountShape.parse(session));
          setProjects(projectShape.parse(list).projects);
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
    <Header account={account} />
    <main className="pdlc-main">
      <h1 className="text-2xl font-semibold">AgentMemory</h1>
      <h2 className="text-lg font-medium mt-6">Доступные проекты</h2>
      {error ? <p role="alert" className="text-danger mt-3">{error}</p> : projects === null
        ? <p role="status" className="text-text-muted mt-3">Загрузка проектов…</p>
        : projects.length === 0 ? <p className="text-text-muted mt-3">Нет доступных проектов.</p>
        : <ul className="project-list">{projects.map(project => <li key={project.id}><span className="project-key">{project.key}</span><span>{project.name}</span></li>)}</ul>}
    </main>
  </>;
}

createRoot(root).render(<I18nextProvider i18n={labels}><ThemeProvider><PlatformProvider configUrl={basePath + "/api/pdlc/branding"} serviceName="AgentMemory"><PlatformServicesProvider catalogUrl={basePath + "/api/pdlc/catalog"}><App /></PlatformServicesProvider></PlatformProvider></ThemeProvider></I18nextProvider>);
