import { createHash } from "node:crypto";

export const applicationKey = "agentmemory";
const fields = [
  "PDLC_AUTH_ISSUER", "PDLC_AUTH_INTERNAL_ORIGIN", "PDLC_PUBLIC_ORIGIN",
  "PDLC_ADMIN_INTERNAL_ORIGIN", "PDLC_TRACKER_INTERNAL_ORIGIN", "PDLC_OIDC_CLIENT_ID",
  "PDLC_SESSION_KEY", "PDLC_BASE_PATH", "PDLC_SKILLS_SUBJECT", "PDLC_SKILLS_REVISION",
  "PDLC_EXPERIENCE_SYNC_TOKEN", "PDLC_EXPERIENCE_SINCE",
] as const;

function origin(value: string | undefined, field: string, internal = false): string {
  if (!value) throw new Error(field + " is required for PDLC");
  const url = new URL(value);
  const local = /^(localhost|127(?:\.\d{1,3}){3}|\[::1\])$/.test(url.hostname);
  const internalDns = internal && /^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)*$/i.test(url.hostname);
  if (url.username || url.password || url.search || url.hash || url.pathname !== "/" ||
      (url.protocol !== "https:" && !(url.protocol === "http:" && (local || internalDns)))) {
    throw new Error(field + " must be an HTTPS origin or allowed internal origin");
  }
  return url.origin;
}

export function pdlcConfig(env: NodeJS.ProcessEnv = process.env) {
  const mode = env.PDLC_MODE;
  if (!mode && !fields.some(field => Boolean(env[field]))) return null;
  if (mode !== "1") throw new Error("PDLC_MODE=1 is required for PDLC configuration");
  const issuer = origin(env.PDLC_AUTH_ISSUER, "PDLC_AUTH_ISSUER");
  const publicOrigin = origin(env.PDLC_PUBLIC_ORIGIN, "PDLC_PUBLIC_ORIGIN");
  const authOrigin = env.PDLC_AUTH_INTERNAL_ORIGIN
    ? origin(env.PDLC_AUTH_INTERNAL_ORIGIN, "PDLC_AUTH_INTERNAL_ORIGIN", true) : issuer;
  const adminOrigin = origin(env.PDLC_ADMIN_INTERNAL_ORIGIN, "PDLC_ADMIN_INTERNAL_ORIGIN", true);
  const trackerOrigin = origin(env.PDLC_TRACKER_INTERNAL_ORIGIN, "PDLC_TRACKER_INTERNAL_ORIGIN", true);
  const clientId = env.PDLC_OIDC_CLIENT_ID;
  if (!clientId || !/^[a-zA-Z0-9-]{1,64}$/.test(clientId)) {
    throw new Error("PDLC_OIDC_CLIENT_ID must be a registered client ID");
  }
  const basePath = env.PDLC_BASE_PATH ?? "/memory";
  if (!/^\/[a-z\d-]+(?:\/[a-z\d-]+)*$/.test(basePath)) throw new Error("Invalid PDLC_BASE_PATH");
  const key = Buffer.from(env.PDLC_SESSION_KEY ?? "", "base64url");
  if (key.length !== 32 || key.toString("base64url") !== env.PDLC_SESSION_KEY) {
    throw new Error("PDLC_SESSION_KEY must encode 32 random bytes as base64url");
  }
  const skillsSubject = env.PDLC_SKILLS_SUBJECT || null;
  const skillsRevision = env.PDLC_SKILLS_REVISION || null;
  if ((skillsSubject !== null || skillsRevision !== null) &&
      (!skillsSubject || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(skillsSubject) ||
       skillsSubject === "00000000-0000-0000-0000-000000000000" || !skillsRevision || !/^[a-f0-9]{40}$/.test(skillsRevision))) {
    throw new Error("PDLC skill publisher and selected release must be configured together");
  }
  const experienceToken = env.PDLC_EXPERIENCE_SYNC_TOKEN || null;
  const experienceSince = env.PDLC_EXPERIENCE_SINCE || null;
  if ((experienceToken || experienceSince) &&
      (!experienceToken || !experienceSince ||
       !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(experienceSince) ||
       !Number.isFinite(Date.parse(experienceSince)))) {
    throw new Error("PDLC experience synchronization requires an explicit source token and activation time");
  }
  const binding = createHash("sha256").update(JSON.stringify([issuer, publicOrigin, clientId, basePath])).digest("hex");
  const secure = publicOrigin.startsWith("https:");
  const prefix = (secure ? "__Host-" : "") + "pdlc-memory-" + binding.slice(0, 20);
  return {
    issuer, publicOrigin, authOrigin, adminOrigin, trackerOrigin, clientId, basePath, key,
    skillsSubject, skillsRevision, experienceToken, experienceSince,
    binding, secure, callback: publicOrigin + basePath + "/sso/callback",
    sessionCookie: prefix + "-session", loginCookie: prefix + "-login",
  };
}

export type PdlcConfig = NonNullable<ReturnType<typeof pdlcConfig>>;
