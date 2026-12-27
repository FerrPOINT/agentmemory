import type { IncomingMessage, ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { IIIClient } from "iii-sdk";
import { requireService, requireCurrent } from "./service-auth.js";
import { readJsonBody } from "./request.js";
import { experienceRequest, lookupExperience } from "./experience.js";
import { handlePdlcMcp } from "./mcp.js";
import { skillFunction, skillRevision, validatePackage } from "./skill-package.js";
import { permitsApplication } from "@pdlc/ui/application-access";
import { applicationKey, type PdlcConfig } from "./config.js";
import { AdmissionError, readOwnerJson } from "./auth.js";
import { authFailure, beginLogin, completeLogin, logout, privateHeaders, redirect, requireAdmission } from "./session.js";

const catalogShape = z.object({ services: z.array(z.looseObject({ key: z.string().min(1) })) });
const projectShape = z.object({ projects: z.array(z.object({ id: z.uuid(), key: z.string(), name: z.string() })) });

function json(res: ServerResponse, data: unknown, status = 200) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" }).end(JSON.stringify(data));
}

function html(res: ServerResponse, value: string) {
  res.setHeader("Content-Security-Policy", [
    "default-src 'none'", "frame-ancestors 'self'", "base-uri 'none'", "form-action 'self'",
    "script-src 'self'", "style-src 'self' 'unsafe-inline'", "connect-src 'self'",
    "img-src 'self' data:", "font-src 'self' data:",
  ].join("; "));
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(value);
}

function shell(config: PdlcConfig) {
  return `<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>AgentMemory — PDLC</title><link rel="stylesheet" href="${config.basePath}/assets/pdlc.css"></head><body><div id="pdlc-root" data-base-path="${config.basePath}"></div><script type="module" src="${config.basePath}/assets/pdlc.js"></script></body></html>`;
}

async function asset(name: "pdlc.js" | "pdlc.css") {
  const relative = import.meta.url.endsWith(".ts") ? "../../dist/viewer/" : "./viewer/";
  return readFile(fileURLToPath(new URL(relative + name, import.meta.url)));
}

/** Platform mode owns every external viewer route. Never forward a browser session to the
 * privileged personal REST API. Only explicit PDLC routes can read or mutate project data. */
export function createPdlcViewerHandler(config: PdlcConfig, restPort: number, secret?: string, sdk?: Pick<IIIClient, "trigger">) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    privateHeaders(res);
    try {
      const raw = req.url ?? "/";
      if (!raw.startsWith("/") || raw.startsWith("//") || raw.includes("\\")) {
        return json(res, { error: "Invalid request path" }, 400);
      }
      const target = new URL(raw, config.publicOrigin);
      const path = target.pathname;
      const root = config.basePath + "/";
      const method = req.method ?? "GET";
      if (method === "GET" && path === config.basePath) return redirect(res, root);
      if (method === "GET" && path === "/health") {
        const response = await fetch(`http://127.0.0.1:${restPort}/agentmemory/health`, {
          headers: secret ? { Authorization: "Bearer " + secret } : {},
          redirect: "error", signal: AbortSignal.timeout(3000),
        });
        await response.body?.cancel();
        return json(res, { status: response.ok ? "ready" : "unavailable" }, response.ok ? 200 : 503);
      }
      if (method === "GET" && path === root + "login") {
        if (target.searchParams.get("logged_out") === "1") {
          return html(res, `<!doctype html><html lang="ru"><title>AgentMemory — PDLC</title><main><h1>Вы вышли из системы</h1><a href="${root}login">Войти через PDLC</a></main></html>`);
        }
        return await beginLogin(config, res, target.searchParams.get("return"));
      }
      if (method === "GET" && path === root + "sso/callback") {
        return await completeLogin(config, req, res, target.searchParams);
      }
      if (method === "POST" && path === root + "sso/logout") {
        return logout(config, req, res);
      }

      // No cookies, global secret, opaque bearer, or URL alias is accepted as
      // an alternative principal. Non-PDLC endpoints stay out of the platform surface.
      if (!path.startsWith(root)) return json(res, { error: "Not found" }, 404);
      if (method === "GET" && path === root) {
        try {
          await requireAdmission(config, req);
        } catch (error) {
          if (error instanceof AdmissionError && error.status === 401) {
            return redirect(res, root + "login?return=" + encodeURIComponent(path + target.search));
          }
          throw error;
        }
        return html(res, shell(config));
      }

      const skillPrefix = root + "api/pdlc/skill-packages/";
      if (path.startsWith(skillPrefix) && (method === "PUT" || method === "GET")) {
        const revision = skillRevision.safeParse(path.slice(skillPrefix.length));
        if (!revision.success) return json(res, { error: "Invalid package revision" }, 400);
        if (!config.skillsSubject || !sdk) return json(res, { error: "Skill publication unavailable" }, 503);
        const actor = await requireService(config, req, method === "PUT" ? "agentmemory:write" : "agentmemory:read", config.skillsSubject);
        if (actor.kind !== "service") throw new AdmissionError(403, "Publisher service required");
        let operation: unknown = { op: "read", revision: revision.data };
        if (method === "PUT") {
          if (revision.data !== config.skillsRevision) return json(res, { error: "Release not selected" }, 409);
          const value = await readJsonBody(req);
          let verified;
          try { verified = validatePackage(value); }
          catch { return json(res, { error: "Invalid skill package" }, 422); }
          if (verified.package.revision !== revision.data) return json(res, { error: "Revision mismatch" }, 409);
          operation = { op: "publish", value: verified.package };
        }
        requireCurrent(actor.deadline);
        const result = await sdk.trigger({ function_id: skillFunction, payload: operation }) as { status: number; package?: unknown };
        requireCurrent(actor.deadline);
        if (![200, 201, 404, 409].includes(result.status)) throw new AdmissionError(503, "Skill package unavailable");
        return json(res, result, result.status);
      }
      if (method === "POST" && path === root + "mcp") {
        if (!sdk) throw new AdmissionError(503, "Project experience unavailable");
        return await handlePdlcMcp(config, sdk, req, res);
      }
      if (method === "POST" && path === root + "api/pdlc/experience") {
        if (!sdk) throw new AdmissionError(503, "Project experience unavailable");
        const input = experienceRequest.safeParse(await readJsonBody(req, 8192));
        if (!input.success) return json(res, { error: "Invalid experience request" }, 400);
        if (req.headers.authorization) {
          const actor = await requireService(config, req, "task-tracker:read");
          if (actor.kind !== "agent" || !input.data.task) throw new AdmissionError(403, "Current assignment required");
          const result = await lookupExperience(config, sdk, actor.token, input.data);
          requireCurrent(actor.deadline);
          return json(res, result);
        }
        if (req.headers.origin !== config.publicOrigin || input.data.task) throw new AdmissionError(403, "Invalid browser experience request");
        const admission = await requireAdmission(config, req);
        const result = await lookupExperience(config, sdk, admission.accessToken, input.data);
        if (!permitsApplication(admission.access, [applicationKey])) throw new AdmissionError(403, "Admission expired");
        return json(res, result);
      }
      const admission = await requireAdmission(config, req);
      if (method === "GET" && (path === root + "assets/pdlc.js" || path === root + "assets/pdlc.css")) {
        const name = path.endsWith(".js") ? "pdlc.js" : "pdlc.css";
        const bytes = await asset(name);
        if (!permitsApplication(admission.access, [applicationKey])) throw new AdmissionError(403, "Admission expired");
        res.writeHead(200, { "Content-Type": name.endsWith(".js") ? "text/javascript; charset=utf-8" : "text/css; charset=utf-8" });
        res.end(bytes);
        return;
      }
      if (method === "GET" && path === root + "api/pdlc/session") {
        const avatarPng = await admission.accountAvatar();
        if (!permitsApplication(admission.access, [applicationKey])) throw new AdmissionError(403, "Admission expired");
        return json(res, { ...admission.account, avatarPng });
      }
      if (method === "GET" && path === root + "api/pdlc/catalog") {
        const reply = await readOwnerJson(config.adminOrigin, "/api/v1/runtime/services", {}, 256_000);
        const catalog = catalogShape.parse(reply.body);
        if (!permitsApplication(admission.access, [applicationKey])) throw new AdmissionError(403, "Admission expired");
        return json(res, { services: catalog.services.filter(s => permitsApplication(admission.access, [s.key])) });
      }
      if (method === "GET" && path === root + "api/pdlc/branding") {
        const reply = await readOwnerJson(config.adminOrigin, "/api/v1/runtime/branding", {}, 256_000);
        if (!permitsApplication(admission.access, [applicationKey])) throw new AdmissionError(403, "Admission expired");
        return json(res, reply.body);
      }
      if (method === "GET" && path === root + "api/pdlc/projects") {
        const reply = await readOwnerJson(config.trackerOrigin, "/api/v1/projects", {
          headers: { Authorization: "Bearer " + admission.accessToken, Accept: "application/json" },
        }, 256_000);
        const projects = projectShape.parse(reply.body);
        if (!permitsApplication(admission.access, [applicationKey])) throw new AdmissionError(403, "Admission expired");
        return json(res, projects);
      }
      return json(res, { error: "Not found" }, 404);
    } catch (error) {
      if (!res.headersSent) authFailure(res, error);
      else res.destroy();
    }
  };
}
