# PDLC integration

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
| PDLC_SKILLS_SUBJECT | Exact Central Auth installation service UUID allowed to publish and read private packages |
| PDLC_SKILLS_REVISION | Selected Base Git SHA, 40 lowercase hex digits |
| PDLC_EXPERIENCE_SYNC_TOKEN | Dedicated Central Auth service token scoped to `task-tracker:read`, stored in the production secret store |
| PDLC_EXPERIENCE_SINCE | UTC activation timestamp; only explicitly shared result notes from this time enter the initial corpus |
| VIEWER_ALLOWED_HOSTS | Exact gateway Host and health-probe Host values |
| AGENTMEMORY_SECRET | Internal daemon secret |

Register the authorization-code client with the exact callback `<public-origin><base-path>/sso/callback` and post-logout return `<public-origin><base-path>/login?logged_out=1`. Register the application key `agentmemory` in Central Auth and Admin; the Admin declaration must expose `ui.render` and `health.read`. Use a gateway route for the application path. Worker Compose binds REST to loopback in platform mode; publish only the viewer's protected entry point. The engine is private. The image includes the pinned state and HTTP worker artifacts and their lock. Platform startup verifies them using a frozen offline build. The internal health endpoint is `GET /health`; the gateway maps `/memory/health` to that endpoint. Never publish secrets in the fork or browser.

## Session and access

The server uses PKCE S256, state and nonce, verifies ES256/JWKS and checks the access token audience `pdlc` plus the ID token's client audience. The browser session is encrypted with an HttpOnly SameSite=Lax cookie, Secure on HTTPS, and bounded by the access token's expiry. Each protected request obtains a current decision from Central Auth `/auth/me` and uses the shared `@pdlc/ui/application-access` verifier. Logout clears local cookies and redirects to Central Auth only from the same origin. Static JS and CSS under the platform route require admission.

The registered application shell uses the Base `PlatformProvider`, `PlatformMark`, `PlatformHeader`, service switcher, theme menu and Central Auth profile. The server filters the published Admin catalog by the same access decision. The header's shared `ProjectPicker` receives the authorized project directory from Tracker under the current user's bearer. A selected project opens its full-width experience, including search, filters and history. The browser remembers the last explicit picker selection per authenticated account and restores it only if the current authorized directory includes it; an explicit project or task link takes precedence. The browser never receives bearer credentials or the daemon secret.

The platform handler owns the external viewer route and admits only the explicit PDLC API and MCP surface. Personal capture recovery is disabled in this mode. The upstream REST service and unrestricted Viewer are private.

## Versioned skills

The Base operator reads its selected private Git release, verifies the generated catalog and every required text/resource hash, and publishes the package through `PUT /memory/api/pdlc/skill-packages/{revision}`. The publisher PAT must carry `agentmemory:write` and identify the configured installation subject. `GET` requires the same subject and `agentmemory:read`. An exact duplicate publication succeeds, a conflicting immutable revision is rejected, and an uncertain response is reconciled by reading the selected revision. The currently selected revision is the only one that can be published; previous published versions remain readable by the installer.

The full package contains the runtime, library and background skill assets, metadata, source registry, and licenses. The installer sends Fleet only the Workflow-required skills and linked references, with a receipt containing the Git revision, fingerprint and hashes of the delivered files. Fleet validates those hashes and retains the receipt with the configuration revision. A started run retains its own configuration revision.

## Project experience

Tracker owns the source evidence, with accepted Workflow/Forge results referenced by existing stage receipts. The completion comment can contain an explicit `## Project experience` JSON section with `kind`, `topic`, `summary`, `reason`, `conditions` and `component`. A lesson describes a transferable conclusion, its verified rationale and actual applicability. The same structure is available in the manual task-control form, which links a selected author-owned comment to the saved stage-completion or return operation. Only accepted source records and explicitly selected complete lessons enter the project projection. Status reports, raw discussion, prompts, tool logs and secrets are excluded.

The sync worker queries Tracker's current project directory with a dedicated `subject_kind=service` read-only credential, then reads each admitted project's owner projection. The owner result is already durable when sync runs; the worker retries a failed scan and only reconciles missing notes after a complete scan. The AgentMemory state store keys records by Tracker instance, project and comment ID. Source timestamps retain original precision, equal revisions require equal content hashes, and removed notes retain a content-free tombstone. The projection is recoverable on a worker or container restart.

Search always obtains a current owner-authorized projection before constructing the evidence index. Human requests use the Central Auth browser session and Tracker project/space admission; agents use their existing Tracker PAT and an exact current assignment in the same project and execution space. Tracker supplies the assignment role, stage, component, title and confirmed requirement goal, and hashes the authorized space scope. The assignment and access scope must remain consistent across pages; a change invalidates the complete read. For automatic lookup, the task context provides the search terms; for a specific MCP query, the explicit query is primary and task context refines relevance. Topic and stage preferences adjust the rank of matching lessons across professions. Recommendations require up to two substantive query terms beyond the component name. Results below one quarter of the strongest weighted match are omitted so incidental matches do not fill the selection; human browsing retains broader search results. Hypotheses, the current task and unrelated results are excluded from agent recommendations. Hidden sources do not participate in ranking or direct history. A source outage returns unavailable; an authorized empty corpus returns an empty list. Fleet freezes a short selection with the normal dispatch input. Assigned agents can also ask targeted questions using the Task Tracker CLI MCP client. No additional Workflow phase is involved.

| Surface | Contract |
| --- | --- |
| `POST /memory/api/pdlc/experience` | Project, optional assigned task (agent) or history task (human), query and limit. Empty agent query performs automatic lookup from verified assignment context. Browser requests can filter by source role, stage, lesson topic or component. Chronological browser results return `next_cursor` with source timestamp and comment ID; pass it as `historyCursor` for the next page. Each record includes `source_url` and matching fields for the current Tracker comment. |
| `POST /memory/mcp` | Agent-only tool `project_experience_search`; permission and exact assignment are checked for every call |
| `/memory/` | Project search, filters and paginated chronological history with a finding, rationale, applicability, topic and the original Tracker comment |

The first production sync is bounded by the activation timestamp and the dedicated reader's project memberships. Historical tasks without an explicit source note are incomplete history; expanding the import requires a selected time range and source-owner review.

## Checks

```sh
npm run build:pdlc-viewer
npm run typecheck
npx vitest run test/pdlc-auth.test.ts test/pdlc-experience.test.ts test/pdlc-skill-package.test.ts test/viewer-host.test.ts test/viewer-security.test.ts test/viewer-proxy-body.test.ts test/viewer-sse-proxy.test.ts test/deploy-runtime.test.ts
```

The HTTP test exercises the actual viewer entry point with a local Central Auth fixture: state and PKCE, JWT verification, secure cookie flags, permitted and denied admission, filtered catalog, revocation on the next request, rejection of the privileged upstream API and same-origin logout. Scoped projection tests cover authorization before ranking, exact retries, corrections at sub-millisecond precision, tombstones and late replay. Production registration, live SSO, real source-owner readback and Kubernetes acceptance must be verified against the installed image.

The manual `PDLC qualification` CI workflow builds the exact Linux candidate, runs it without external network access under its production user and resource limits, and uses synthetic local owner responses to check package publication, authorized experience and persistence after restart. Start it with `workflow_dispatch` or apply the `pdlc-release-qualification` label to a pull request at its integrated qualification milestone.
