import { createHash, randomBytes } from "node:crypto";
import { EncryptJWT, jwtDecrypt, type JWTPayload } from "jose";
import { z } from "zod";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { PdlcConfig } from "./config.js";
import { AdmissionError, readOwnerJson, verifyAdmission } from "./auth.js";

const random = () => randomBytes(32).toString("base64url");
const loginClaims = z.object({
  verifier: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  state: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  nonce: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  returnPath: z.string(),
});
const sessionClaims = z.object({ accessToken: z.string().min(1) });
const tokenResponse = z.object({ access_token: z.string().min(1), id_token: z.string().min(1) });

export function cookie(req: IncomingMessage, name: string): string | undefined {
  const values = (req.headers.cookie ?? "").split(";").map(v => v.trim()).filter(v => v.startsWith(name + "="));
  return values.length === 1 ? values[0].slice(name.length + 1) : undefined;
}

function seal(config: PdlcConfig, name: string, value: JWTPayload, expiresAt: number) {
  return new EncryptJWT(value)
    .setProtectedHeader({ alg: "dir", enc: "A256GCM" })
    .setAudience(name).setIssuer(config.binding).setExpirationTime(expiresAt).encrypt(config.key);
}

async function unseal(config: PdlcConfig, name: string, value?: string) {
  if (!value || value.length > 3900) return null;
  try {
    return (await jwtDecrypt(value, config.key, {
      issuer: config.binding, audience: name, keyManagementAlgorithms: ["dir"],
      contentEncryptionAlgorithms: ["A256GCM"], requiredClaims: ["exp"],
    })).payload;
  } catch {
    return null;
  }
}

function cookieHeader(config: PdlcConfig, name: string, value: string, maxAge: number): string {
  if (value.length > 3900) throw new AdmissionError(503, "PDLC session is too large");
  return `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${config.secure ? "; Secure" : ""}`;
}

export function privateHeaders(res: ServerResponse) {
  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Content-Security-Policy", "default-src 'none'; frame-ancestors 'self'; base-uri 'none'; form-action 'self'");
}

export function redirect(res: ServerResponse, target: string | URL, cookies: string[] = []) {
  res.setHeader("Location", target.toString());
  if (cookies.length) res.setHeader("Set-Cookie", cookies);
  res.writeHead(303).end();
}

export function authFailure(res: ServerResponse, error: unknown) {
  const status = error instanceof AdmissionError && [400, 401, 403, 413, 415, 429].includes(error.status) ? error.status : 503;
  const messages: Record<number, string> = {
    401: "Sign in with Central Auth to continue", 403: "Central Auth denied access",
    400: "Invalid request", 413: "Request too large", 415: "JSON content required",
    429: "PDLC owner is busy", 503: "PDLC owner temporarily unavailable",
  };
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" })
    .end(JSON.stringify({ error: messages[status] }));
}

export function localReturnPath(config: PdlcConfig, value: string | null): string {
  const root = config.basePath + "/";
  if (!value?.startsWith(root) || value.includes("\\") ||
      [...value].some(c => c.charCodeAt(0) < 32) || value.length > 1024) return root;
  const target = new URL(value, config.publicOrigin);
  return target.origin === config.publicOrigin && target.pathname === root
    ? target.pathname + target.search : root;
}

export async function beginLogin(config: PdlcConfig, res: ServerResponse, target: string | null) {
  const tx = { verifier: random(), state: random(), nonce: random(), returnPath: localReturnPath(config, target) };
  const url = new URL("/oidc/authorize", config.issuer);
  url.search = new URLSearchParams({
    response_type: "code", client_id: config.clientId, redirect_uri: config.callback,
    scope: "openid profile email", state: tx.state, nonce: tx.nonce,
    code_challenge: createHash("sha256").update(tx.verifier).digest("base64url"),
    code_challenge_method: "S256",
  }).toString();
  redirect(res, url, [
    cookieHeader(config, config.loginCookie, await seal(config, config.loginCookie, tx, Math.floor(Date.now() / 1000) + 600), 600),
  ]);
}

export async function completeLogin(config: PdlcConfig, req: IncomingMessage, res: ServerResponse, query: URLSearchParams) {
  const clearLogin = cookieHeader(config, config.loginCookie, "", 0);
  res.setHeader("Set-Cookie", clearLogin);
  const tx = loginClaims.safeParse(await unseal(config, config.loginCookie, cookie(req, config.loginCookie)));
  const code = query.get("code");
  if (!tx.success || !code || query.get("state") !== tx.data.state) throw new AdmissionError(401, "Invalid OIDC transaction");
  const reply = await readOwnerJson(config.authOrigin, "/oidc/token", {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "authorization_code", client_id: config.clientId, redirect_uri: config.callback,
      code, code_verifier: tx.data.verifier,
    }),
  });
  const tokens = tokenResponse.safeParse(reply.body);
  if (!tokens.success) throw new AdmissionError(503, "Invalid OIDC token response");
  const admission = await verifyAdmission(config, tokens.data.access_token, { idToken: tokens.data.id_token, nonce: tx.data.nonce });
  const maxAge = Math.max(0, admission.expiresAt - Math.floor(Date.now() / 1000));
  const session = await seal(config, config.sessionCookie, { accessToken: admission.accessToken }, admission.expiresAt);
  redirect(res, localReturnPath(config, tx.data.returnPath), [clearLogin, cookieHeader(config, config.sessionCookie, session, maxAge)]);
}

export async function requireAdmission(config: PdlcConfig, req: IncomingMessage) {
  const session = sessionClaims.safeParse(await unseal(config, config.sessionCookie, cookie(req, config.sessionCookie)));
  if (!session.success) throw new AdmissionError(401, "Sign in required");
  return verifyAdmission(config, session.data.accessToken);
}

export function logout(config: PdlcConfig, req: IncomingMessage, res: ServerResponse) {
  if (req.headers.origin !== config.publicOrigin) throw new AdmissionError(403, "Cross-origin logout");
  const url = new URL("/oidc/logout", config.issuer);
  url.searchParams.set("client_id", config.clientId);
  redirect(res, url, [cookieHeader(config, config.sessionCookie, "", 0), cookieHeader(config, config.loginCookie, "", 0)]);
}
