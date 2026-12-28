import type { IncomingMessage } from "node:http";
import { z } from "zod";
import type { PdlcConfig } from "./config.js";
import { AdmissionError, readOwnerJson } from "./auth.js";

const commonIdentity = {
  sub: z.uuid(), scopes: z.array(z.string()), observed_at: z.iso.datetime({ offset: true }),
  expires_at: z.iso.datetime({ offset: true }).nullable(),
};
const serviceIdentity = z.discriminatedUnion("subject_kind", [
  z.strictObject({ ...commonIdentity, subject_kind: z.literal("service") }),
  z.looseObject({ ...commonIdentity, subject_kind: z.literal("agent"), subject_role: z.literal("service_account") }),
]);
/** Technical callers use the issuer's current opaque-token proof. A service's
 * application scope is independent of the human application-access decision. */
export async function requireService(config: PdlcConfig, req: IncomingMessage, scope: "agentmemory:read" | "agentmemory:write" | "task-tracker:read", subject?: string) {
  const match = /^Bearer ((?:pdlc|sdlc)_pat_[A-Za-z0-9_-]+)$/.exec(req.headers.authorization ?? "");
  if (!match) throw new AdmissionError(401, "Service PAT required");
  return verifyScopedMachine(config, match[1], scope, subject);
}

export async function verifyScopedMachine(config: PdlcConfig, token: string, scope: "agentmemory:read" | "agentmemory:write" | "task-tracker:read", subject?: string) {
  const started = Date.now();
  const reply = await readOwnerJson(config.authOrigin, "/auth/tokens/introspect?include_lifetime=true", {
    headers: { Authorization: "Bearer " + token, Accept: "application/json" },
  });
  const principal = serviceIdentity.safeParse(reply.body);
  if (!principal.success) throw new AdmissionError(403, "Service authority required");
  const value = principal.data;
  const observed = Date.parse(value.observed_at);
  const expires = value.expires_at === null ? Number.POSITIVE_INFINITY : Date.parse(value.expires_at);
  const now = Date.now();
  if (observed < started - 5000 || observed > now + 5000 || expires <= now || expires <= observed) {
    throw new AdmissionError(401, "Service token expired or invalid");
  }
  if (!value.scopes.includes(scope) || (subject !== undefined && value.sub.toLowerCase() !== subject)) {
    throw new AdmissionError(403, "Service authority denied");
  }
  return { subject: value.sub, token, scopes: value.scopes, kind: value.subject_kind, deadline: Math.min(expires, started + 30_000) };
}

export function requireCurrent(deadline: number) {
  if (deadline <= Date.now()) throw new AdmissionError(401, "Service admission expired");
}
