import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer, type Server } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { startViewerServer } from "../src/viewer/server.js";
import { pdlcConfig } from "../src/pdlc/config.js";
import type { Experience } from "../src/pdlc/experience.js";

const subject = "b830a9de-5c53-4d3c-99b7-b733fa462ac7";
const client = "agentmemory";
const projectId = "983dbe28-1003-4f4a-ae06-ee38947e7db8";
let upstream: Server, viewer: Server;
let issuer: string, browser: string;
let challenge: string, nonce: string, state: string;
let admitted: boolean;
let serviceAllowed: boolean;
let agentAllowed: boolean;
let changeScopeOnSecondPage: boolean;
let visibleNotes: Experience[];
const assignmentTask = "ebf62982-7fd6-40ff-96fd-53f1ecf5f588";
let sdkCalls: number;
let tokenCalls: number, privateCalls: number;

function addresses(server: Server) {
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Missing test listener");
  return { port: addr.port, origin: "http://127.0.0.1:" + addr.port };
}
function setCookie(response: Response, prefix: string) {
  const header = response.headers.getSetCookie().find(value => value.startsWith(prefix));
  if (!header) throw new Error("Cookie absent: " + prefix);
  return header.split(";")[0];
}

beforeEach(async () => {
  admitted = true;
  serviceAllowed = true;
  agentAllowed = true;
  changeScopeOnSecondPage = false;
  visibleNotes = [];
  sdkCalls = 0;
  tokenCalls = 0;
  privateCalls = 0;
  const { privateKey, publicKey } = await generateKeyPair("ES256");
  const jwk = { ...await exportJWK(publicKey), kid: "test-key", alg: "ES256" };
  upstream = createServer(async (req, res) => {
    res.setHeader("Content-Type", "application/json");
    res.setHeader("Cache-Control", "no-store");
    const path = new URL(req.url!, issuer).pathname;
    const respond = (status: number, body: unknown) => res.writeHead(status).end(JSON.stringify(body));
    if (path === "/oidc/jwks") return respond(200, { keys: [jwk] });
    if (path === "/oidc/token") {
      tokenCalls++;
      let input = "";
      for await (const chunk of req) input += chunk;
      const body = new URLSearchParams(input);
      if (body.get("code") !== "test-code" || body.get("client_id") !== client ||
          body.get("redirect_uri") !== "https://pdlc.test/memory/sso/callback" ||
          createHash("sha256").update(body.get("code_verifier") ?? "").digest("base64url") !== challenge) {
        return respond(401, { error: "bad code" });
      }
      const access = await new SignJWT({ sid: "session" }).setProtectedHeader({ alg: "ES256", kid: "test-key" })
        .setIssuer(issuer).setAudience("pdlc").setSubject(subject).setIssuedAt().setExpirationTime("5m").sign(privateKey);
      const id = await new SignJWT({ nonce }).setProtectedHeader({ alg: "ES256", kid: "test-key" })
        .setIssuer(issuer).setAudience(client).setSubject(subject).setIssuedAt().setExpirationTime("5m").sign(privateKey);
      return respond(200, { access_token: access, id_token: id });
    }
    if (path === "/auth/tokens/introspect") {
      const token = req.headers.authorization;
      if (token === "Bearer pdlc_pat_agent" && agentAllowed) return respond(200, {
        sub: subject, subject_kind: "agent", subject_role: "service_account", scopes: ["task-tracker:read", "task-tracker:write"],
        observed_at: new Date().toISOString(), expires_at: new Date(Date.now() + 60000).toISOString(),
      });
      if (!serviceAllowed || token !== "Bearer pdlc_pat_publisher") return respond(401, {});
      return respond(200, { sub: subject, subject_kind: "service", scopes: ["agentmemory:read", "agentmemory:write"],
        observed_at: new Date().toISOString(), expires_at: null });
    }
    if (path === "/auth/me") {
      if (!req.headers.authorization?.startsWith("Bearer ")) return respond(401, {});
      return respond(200, { id: subject, email: "tester@example.test", display_name: "Tester",
        application_access: {
          schema_version: 1, issuer, subject, role: "user", applications: admitted ? [client,"task-tracker"] : ["task-tracker"],
          revision: admitted ? 1 : 2, enforced: true,
          observed_at: new Date().toISOString(), expires_at: new Date(Date.now() + 55_000).toISOString(),
        },
      });
    }
    if (path === "/auth/v2/account/presentation") return respond(200, { id: subject, avatar_png: null });
    if (path === "/api/v1/runtime/services") return respond(200, { services: [{ key: client }, { key: "task-tracker" }, { key: "admin" }] });
    if (path === "/api/v1/runtime/branding") return respond(200, { branding: { product_short_name: "PDLC", design: { version: 1 } } });
    if (path === "/api/v1/sdlc/project-directory") return respond(200, { contract_version: 1, tracker_instance_id: "fixture", projects: [{ id: projectId, key: "MARKET", name: "Marketplace" }], next_cursor: null });
    if (path.endsWith("/sdlc/experience")) {
      const search = new URL(req.url!, issuer).searchParams;
      const task = search.get("assignment_task");
      if (path !== `/api/v1/projects/${projectId}/sdlc/experience` ||
          (req.headers.authorization === "Bearer pdlc_pat_agent" ? task !== assignmentTask : task !== null || !admitted)) {
        return respond(403, {});
      }
      const assignment = task ? { task_id: assignmentTask, assignment_id: projectId, assignment_version: 1,
        role: "developer", stage: "Development", title: "Retry receipt", component: "tracker", requirement_revision: null, goal: null } : null;
      const after = search.get("after");
      return respond(200, { tracker_instance_id: "fixture", project_id: projectId,
        access_scope_sha256: (changeScopeOnSecondPage && after ? "b" : "a").repeat(64),
        assignment, records: after ? [] : visibleNotes,
        next_after: changeScopeOnSecondPage && !after ? (visibleNotes.at(-1)?.comment_id ?? subject) : null });
    }

    if (path === "/agentmemory/health") return respond(200, { status: "healthy" });
    privateCalls++;
    return respond(200, { secret: "global memory must not be forwarded" });
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  issuer = addresses(upstream).origin;
  vi.stubEnv("PDLC_MODE", "1");
  vi.stubEnv("PDLC_AUTH_ISSUER", issuer);
  vi.stubEnv("PDLC_AUTH_INTERNAL_ORIGIN", issuer);
  vi.stubEnv("PDLC_ADMIN_INTERNAL_ORIGIN", issuer);
  vi.stubEnv("PDLC_TRACKER_INTERNAL_ORIGIN", issuer);
  vi.stubEnv("PDLC_PUBLIC_ORIGIN", "https://pdlc.test");
  vi.stubEnv("PDLC_OIDC_CLIENT_ID", client);
  vi.stubEnv("PDLC_SESSION_KEY", randomBytes(32).toString("base64url"));
  vi.stubEnv("PDLC_BASE_PATH", "/memory");
  vi.stubEnv("AGENTMEMORY_VIEWER_HOST", "127.0.0.1");
  vi.stubEnv("PDLC_SKILLS_SUBJECT", subject);
  vi.stubEnv("PDLC_SKILLS_REVISION", "a".repeat(40));
  const sdk = { trigger: async ({ payload, function_id }: { payload: { op: string }; function_id: string }) => {
    sdkCalls++;
    if (function_id === "mem::pdlc-experience") return { records: visibleNotes.map(note => ({ ...note, relevance: 1, matches: ["summary"] })), next_cursor: null };
    return payload.op === "read" ? { status: 200, package: { revision: "a".repeat(40) } } : { status: 201 };
  } };
  viewer = startViewerServer(0, null, sdk, "internal daemon secret", addresses(upstream).port);
  await once(viewer, "listening");
  browser = addresses(viewer).origin;
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all([viewer, upstream].filter(Boolean).map(s => new Promise<void>(resolve => s.close(() => resolve()))));
});

async function begin() {
  const login = await fetch(browser + "/memory/login?return=/memory/%3Fproject%3Dtest", { redirect: "manual" });
  expect(login.status).toBe(303);
  const target = new URL(login.headers.get("location")!);
  expect(target.origin).toBe(issuer);
  expect(target.searchParams.get("code_challenge_method")).toBe("S256");
  expect(target.searchParams.get("redirect_uri")).toBe("https://pdlc.test/memory/sso/callback");
  challenge = target.searchParams.get("code_challenge")!;
  nonce = target.searchParams.get("nonce")!;
  state = target.searchParams.get("state")!;
  const cfg = pdlcConfig()!;
  const loginCookie = setCookie(login, cfg.loginCookie);
  expect(login.headers.getSetCookie()[0]).toContain("HttpOnly");
  expect(login.headers.getSetCookie()[0]).toContain("Secure");
  return loginCookie;
}

async function login() {
  const tx = await begin();
  const callback = await fetch(browser + "/memory/sso/callback?code=test-code&state=" + state, {
    headers: { Cookie: tx }, redirect: "manual",
  });
  expect(callback.status).toBe(303);
  expect(callback.headers.get("location")).toBe("/memory/?project=test");
  const session = setCookie(callback, pdlcConfig()!.sessionCookie);
  expect(session).not.toContain("Bearer");
  return session;
}

describe("PDLC Central Auth viewer", () => {
  it("uses PKCE, verified Central identity and admitted catalog; denies the personal APIs and revokes access", async () => {
    expect((await fetch(browser + "/memory/", { redirect: "manual" })).status).toBe(303);
    expect((await fetch(browser + "/memory/api/pdlc/session")).status).toBe(401);
    expect((await fetch(browser + "/agentmemory/viewer/snapshot", { headers: { Authorization: "Bearer internal daemon secret" } })).status).toBe(404);
    const session = await login();
    const headers = { Cookie: session };
    const shell = await fetch(browser + "/memory/", { headers });
    expect(shell.status).toBe(200);
    expect(shell.headers.get("cache-control")).toBe("private, no-store");
    expect(await shell.text()).toContain("/memory/assets/pdlc.js");
    const bundle = await fetch(browser + "/memory/assets/pdlc.js", { headers });
    expect(bundle.status).toBe(200);
    expect((await bundle.arrayBuffer()).byteLength).toBeGreaterThan(1000);
    expect((await fetch(browser + "/memory/assets/pdlc.js")).status).toBe(401);
    const identity = await fetch(browser + "/memory/api/pdlc/session", { headers });
    expect(await identity.json()).toEqual({ id: subject, name: "Tester", email: "tester@example.test", avatarPng: null });
    const catalog = await fetch(browser + "/memory/api/pdlc/catalog", { headers });
    expect(await catalog.json()).toEqual({ services: [{ key: client }, { key: "task-tracker" }] });
    expect((await fetch(browser + "/memory/api/pdlc/projects", { headers })).status).toBe(200);
    expect((await fetch(browser + "/memory/agentmemory/viewer/snapshot", { headers })).status).toBe(404);
    expect(privateCalls).toBe(0);
    admitted = false;
    expect((await fetch(browser + "/memory/api/pdlc/session", { headers })).status).toBe(403);
    expect((await fetch(browser + "/memory/api/pdlc/catalog", { headers })).status).toBe(403);
  });

  it("rejects state mismatch before exchange and denies login without application permission", async () => {
    const tx = await begin();
    const mismatch = await fetch(browser + "/memory/sso/callback?code=test-code&state=wrong", { headers: { Cookie: tx }, redirect: "manual" });
    expect(mismatch.status).toBe(401);
    expect(tokenCalls).toBe(0);
    admitted = false;
    const denied = await fetch(browser + "/memory/sso/callback?code=test-code&state=" + state, { headers: { Cookie: tx }, redirect: "manual" });
    expect(denied.status).toBe(403);
    expect(denied.headers.getSetCookie().some(c => c.startsWith(pdlcConfig()!.sessionCookie + "="))).toBe(false);
  });

  it("requires same-origin logout and clears the local binding", async () => {
    const session = await login();
    const url = browser + "/memory/sso/logout";
    const rejected = await fetch(url, { method: "POST", headers: { Cookie: session, Origin: "https://evil.test" }, redirect: "manual" });
    expect(rejected.status).toBe(403);
    const out = await fetch(url, { method: "POST", headers: { Cookie: session, Origin: "https://pdlc.test" }, redirect: "manual" });
    expect(out.status).toBe(303);
    expect(out.headers.get("location")).toBe(issuer + "/oidc/logout?client_id=agentmemory");
    expect(out.headers.getSetCookie().filter(c => c.includes("Max-Age=0"))).toHaveLength(2);
  });

  it("admits only the current explicitly bound skill publisher PAT", async () => {
    const path = browser + "/memory/api/pdlc/skill-packages/" + "a".repeat(40);
    expect((await fetch(path)).status).toBe(401);
    expect((await fetch(path, { headers: { Cookie: await login() } })).status).toBe(401);
    expect((await fetch(path, { headers: { Authorization: "Bearer internal daemon secret" } })).status).toBe(401);
    const headers = { Authorization: "Bearer pdlc_pat_publisher" };
    expect((await fetch(path, { headers })).status).toBe(200);
    expect(sdkCalls).toBe(1);
    const invalid = await fetch(path, { method: "PUT", headers: { ...headers, "Content-Type": "application/json" }, body: "{}" });
    expect(invalid.status).toBe(422);
    expect(sdkCalls).toBe(1);
    serviceAllowed = false;
    expect((await fetch(path, { headers })).status).toBe(401);
    expect(sdkCalls).toBe(1);
  });

  it("uses the same current Tracker assignment for REST and MCP and never exposes upstream tools", async () => {
    const headers = { Authorization: "Bearer pdlc_pat_agent", "Content-Type": "application/json" };
    const rest = browser + "/memory/api/pdlc/experience";
    const body = { project: projectId, task: assignmentTask, query: "retry" };
    const read = await fetch(rest, { method: "POST", headers, body: JSON.stringify(body) });
    expect(read.status).toBe(200);
    expect(await read.json()).toEqual({ tracker_instance_id: "fixture", project_id: projectId, records: [], next_cursor: null });
    const comment = "fb6347d2-59de-4e31-b3b2-e773cf1b0fdf";
    visibleNotes = [{ comment_id: comment, task_id: subject, task_key: "MARKET-7", stage: "Testing", next_stage: "Development", role: "tester", author_subject: subject,
      source_kind: "delivery", source_id: comment, previous_result_id: null, outcome: "rework", accepted_at: "2026-12-27T06:00:00Z", updated_at: "2026-12-27T06:00:00Z",
      source_sha256: "a".repeat(64), note: { kind: "observation", topic: "defect_resolution", summary: "Retry preserves receipt", reason: "Retry may duplicate a committed write", conditions: "Lost response", component: "tracker" } }];
    const found = await (await fetch(rest, { method: "POST", headers, body: JSON.stringify(body) })).json();
    expect(found.records[0].source_url).toBe(`https://pdlc.test/tracker/issues/MARKET-7#comment-${comment}`);
    expect((await fetch(rest, { method: "POST", headers, body: JSON.stringify({ ...body, task: projectId }) })).status).toBe(403);
    expect((await fetch(rest, { method: "POST", headers, body: JSON.stringify({ ...body, filters: { role: "project_manager" } }) })).status).toBe(400);
    const mcp = browser + "/memory/mcp";
    const rpc = (method: string, params = {}) => fetch(mcp, { method: "POST", headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
    const tools = await (await rpc("tools/list")).json();
    expect(tools.result.tools.map((tool: {name: string}) => tool.name)).toEqual(["project_experience_search"]);
    const search = await (await rpc("tools/call", { name: "project_experience_search", arguments: body })).json();
    expect(search.result.isError).toBe(false);
    expect(JSON.parse(search.result.content[0].text)).toEqual(found);
    const hidden = await (await rpc("tools/call", { name: "project_experience_search", arguments: { ...body, task: projectId } })).json();
    expect(hidden.result.isError).toBe(true);
    agentAllowed = false;
    expect((await rpc("tools/list")).status).toBe(401);
  });

  it("rejects an incomplete PDLC configuration instead of falling back to the personal viewer", () => {
    expect(() => pdlcConfig({ PDLC_AUTH_ISSUER: "https://pdlc.test" })).toThrow();
    expect(pdlcConfig({})).toBeNull();
  });
  it("discards a paginated projection when its authorized spaces change", async () => {
    changeScopeOnSecondPage = true;
    visibleNotes = [{ comment_id: subject, task_id: projectId, task_key: "MARKET-7", stage: "Testing", next_stage: null,
      role: "tester", author_subject: subject, source_kind: "manual", source_id: "old-space", previous_result_id: null,
      outcome: "Completed", accepted_at: "2026-12-27T06:00:00Z", updated_at: "2026-12-27T06:00:00Z",
      source_sha256: "a".repeat(64), note: { kind: "observation", topic: "regression", summary: "Retry preserves receipt",
        reason: "Retry may duplicate a committed write", conditions: "Lost response", component: "tracker" } }];
    const calls = sdkCalls;
    const response = await fetch(browser + "/memory/api/pdlc/experience", { method: "POST",
      headers: { Authorization: "Bearer pdlc_pat_agent", "Content-Type": "application/json" },
      body: JSON.stringify({ project: projectId, task: assignmentTask, query: "retry" }) });
    expect(response.status).toBe(503);
    expect(sdkCalls).toBe(calls);
  });
});
