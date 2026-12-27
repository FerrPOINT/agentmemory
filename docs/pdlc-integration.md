# PDLC integration — Central Auth and platform shell

Task [PDLC-TASK-112](https://pdlc.azhukov-dev.ru/tracker/issues/PDLC-TASK-112). The FerrPOINT fork uses the same Central Auth and shared Base UI contracts as [OpenDesign](https://github.com/FerrPOINT/open-design/blob/main/docs/pdlc-integration.md) and [PDLC Diagrams](https://github.com/FerrPOINT/next-ai-draw-io/blob/main/docs/pdlc-integration.md). Apache-2.0 upstream attribution is retained.

## Configuration

Platform mode is explicitly enabled with `PDLC_MODE=1`. Partial configuration fails before registration of the application's workers. Standalone upstream use remains an explicit separate operating mode when no PDLC configuration is supplied.

| Environment | Meaning |
| --- | --- |
| PDLC_MODE | `1` for the platform integration |
| PDLC_AUTH_ISSUER | Exact public Central Auth issuer |
| PDLC_AUTH_INTERNAL_ORIGIN | Optional internal Auth transport origin |
| PDLC_PUBLIC_ORIGIN | Exact browser HTTPS origin |
| PDLC_ADMIN_INTERNAL_ORIGIN | Admin API origin |
| PDLC_TRACKER_INTERNAL_ORIGIN | Tracker API origin |
| PDLC_OIDC_CLIENT_ID | Registered OIDC client, use `agentmemory` in PDLC |
| PDLC_SESSION_KEY | 32 random bytes, base64url, stored in the operator's secret store |
| PDLC_BASE_PATH | Application path, default `/memory` |
| VIEWER_ALLOWED_HOSTS | Exact gateway Host and health-probe Host values |
| AGENTMEMORY_SECRET | Internal daemon secret |

Register the authorization-code client with the exact callback `<public-origin><base-path>/sso/callback` and post-logout return `<public-origin><base-path>/login?logged_out=1`. Register the application key `agentmemory` in Central Auth and Admin; the Admin declaration must expose `ui.render` and `health.read`. Use a gateway route for the application path. Worker Compose binds REST to loopback in platform mode; publish only the viewer's protected entry point. The engine is private. Never publish secrets in the fork or browser.

## Session and access

The server uses PKCE S256, state and nonce, verifies ES256/JWKS and checks the access token audience `pdlc` plus the ID token's client audience. The browser session is encrypted with an HttpOnly SameSite=Lax cookie, Secure on HTTPS, and bounded by the access token's expiry. Each protected request obtains a current decision from Central Auth `/auth/me` and uses the shared `@pdlc/ui/application-access` verifier. Logout clears local cookies and redirects to Central Auth only from the same origin. Static JS and CSS under the platform route require admission.

The registered application shell uses the Base `PlatformProvider`, `PlatformMark`, `PlatformHeader`, service switcher, theme menu and Central Auth profile. The server filters the published Admin catalog by the same access decision. The project list comes from Tracker under the current user's bearer. The browser never receives bearer credentials or the daemon secret.

The platform handler owns the external viewer route. It returns an error for unregistered routes, including all personal/global memory APIs and the unrestricted upstream Viewer snapshot. The application shell does not claim that project-memory indexing or skill publication is already operational. These are separate remaining parts of PDLC-TASK-112 and need explicit source access, versioned data, and backend endpoints before production acceptance.

## Checks

```sh
npm run build:pdlc-viewer
npm run typecheck
npx vitest run test/pdlc-auth.test.ts test/viewer-host.test.ts test/viewer-security.test.ts test/viewer-proxy-body.test.ts test/viewer-sse-proxy.test.ts
```

The HTTP test exercises the actual viewer entry point with a local Central Auth fixture: state and PKCE, JWT verification, secure cookie flags, permitted and denied admission, filtered catalog, revocation on the next request, rejection of the privileged upstream API and same-origin logout. Production registration, live SSO, owner-scoped project-memory/skills, and Kubernetes acceptance follow the integrated candidate.
