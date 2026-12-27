import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";

const subject = "7d411b66-940a-4aac-b832-72ff1dc7e92b";
const project = "b830a9de-5c53-4d3c-99b7-b733fa462ac7";
const assignment = "e51e10cd-1f54-44cc-a5a2-fdf997555d33";
const comment = "983dbe28-1003-4f4a-ae06-ee38947e7db8";
const revision = "a".repeat(40);
const publisherToken = "pdlc_pat_ci_fixture_publisher";
const agentToken = "pdlc_pat_ci_fixture_agent";
const origin = "http://127.0.0.1:3113/memory";
const ownerOrigin = "http://127.0.0.1:3771";
const skillPath = "skills/fixture/SKILL.md";
const skill = "---\nname: fixture\n---\nSynthetic release check.\n";
const skillHash = createHash("sha256").update(skill).digest("hex");
const pkg = {
  revision,
  catalog: {
    schema: "pdlc-skill-catalog/v1", sourceFingerprint: "a".repeat(64),
    inputFiles: { [skillPath]: skillHash }, entries: [{ name: "fixture", scope: "runtime" }],
  },
  files: { [skillPath]: skill },
};
const record = {
  comment_id: comment, task_id: subject, task_key: "QA-1", stage: "Testing", next_stage: "Development",
  role: "tester", author_subject: subject, source_kind: "manual", source_id: "fixture",
  previous_result_id: null, outcome: "rework", accepted_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z", source_sha256: "b".repeat(64),
  note: { kind: "observation", topic: "defect_resolution", summary: "Retry preserves receipt", reason: "Retry may duplicate a committed write", conditions: "Lost response", component: "fixture" },
};

function startOwner() {
  createServer((request, response) => {
    const url = new URL(request.url, ownerOrigin);
    const auth = request.headers.authorization;
    const reply = (status, data) => {
      response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      response.end(JSON.stringify(data));
    };
    if (url.pathname === "/ready") return reply(200, {});
    if (url.pathname === "/auth/tokens/introspect") {
      const observed_at = new Date().toISOString();
      if (auth === "Bearer " + publisherToken) return reply(200, {
        sub: subject, subject_kind: "service", scopes: ["agentmemory:read", "agentmemory:write"],
        observed_at, expires_at: null,
      });
      if (auth === "Bearer " + agentToken) return reply(200, {
        sub: subject, subject_kind: "agent", subject_role: "service_account",
        scopes: ["task-tracker:read", "task-tracker:write"], observed_at,
        expires_at: new Date(Date.now() + 60000).toISOString(),
      });
      return reply(401, {});
    }
    if (url.pathname === `/api/v1/projects/${project}/sdlc/experience`
        && url.searchParams.get("assignment_task") === assignment && auth === "Bearer " + agentToken) {
      return reply(200, { tracker_instance_id: "fixture", project_id: project,
        access_scope_sha256: "a".repeat(64),
        assignment: { task_id: assignment, assignment_id: comment, assignment_version: 1, role: "developer",
          stage: "Development", title: "Retry receipt", component: "fixture", requirement_revision: null, goal: null },
        records: [record], next_after: null });
    }
    return reply(403, {});
  }).listen(3771, "127.0.0.1");
}

async function waitForOwner() {
  for (let attempt = 0; attempt < 20; attempt++) {
    if (await fetch(ownerOrigin + "/ready").then(r => r.ok).catch(() => false)) return;
    await delay(500);
  }
  throw new Error("Synthetic owner did not start");
}

async function request(path, token, method = "GET", body) {
  const response = await fetch(origin + path, {
    method, headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  assert.ok(response.ok, `${method} ${path} failed with status ${response.status}`);
  return response.json();
}

async function check(publish) {
  await waitForOwner();
  const route = `/api/pdlc/skill-packages/${revision}`;
  if (publish) await request(route, publisherToken, "PUT", pkg);
  const saved = await request(route, publisherToken);
  assert.equal(saved.package.revision, revision);
  assert.deepEqual(saved.package.files, pkg.files);
  assert.match(saved.package.fingerprint, /^[0-9a-f]{64}$/);
  const evidence = await request("/api/pdlc/experience", agentToken, "POST", {
    project, task: assignment, query: "retry receipt", limit: 3,
  });
  assert.equal(evidence.tracker_instance_id, "fixture");
  assert.equal(evidence.project_id, project);
  assert.equal(evidence.records.length, 1);
  assert.equal(evidence.records[0].source_url, `https://pdlc.test/tracker/issues/QA-1#comment-${comment}`);
  console.log(publish ? "Published package and admitted experience verified" : "Persisted package and admitted experience verified after restart");
}

switch (process.argv[2]) {
  case "owner": startOwner(); break;
  case "publish": await check(true); break;
  case "read": await check(false); break;
  default: throw new Error("Expected owner, publish or read");
}
