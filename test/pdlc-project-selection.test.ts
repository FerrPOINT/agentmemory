import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initialProjectId, rememberProject } from "../src/pdlc/project-selection.js";

const projects = [{ id: "one", key: "PDLC" }, { id: "two", key: "MARKET" }];
const params = (search = "") => new URLSearchParams(search);

describe("Viewer project preference", () => {
  beforeEach(() => {
    const storage = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("restores the latest explicit selection independently for each account", () => {
    expect(initialProjectId("first", projects, params())).toBeNull();
    rememberProject("first", "one");
    rememberProject("second", "two");
    expect(initialProjectId("first", projects, params())).toBe("one");
    expect(initialProjectId("second", projects, params())).toBe("two");
    expect(initialProjectId("third", projects, params())).toBeNull();
    rememberProject("first", "two");
    expect(initialProjectId("first", projects, params())).toBe("two");
  });

  it("prefers direct links without overwriting the remembered choice", () => {
    rememberProject("first", "one");
    expect(initialProjectId("first", projects, params("project=two"))).toBe("two");
    expect(initialProjectId("first", projects, params("project_key=MARKET&task=task-id"))).toBe("two");
    expect(initialProjectId("first", projects, params())).toBe("one");
    expect(initialProjectId("first", projects, params("project=missing"))).toBeNull();
    expect(initialProjectId("first", projects, params("project_key=MISSING"))).toBeNull();
    expect(initialProjectId("first", projects, params("task=task-id"))).toBeNull();
  });

  it("never restores a project that is absent from the authorized catalog", () => {
    rememberProject("first", "two");
    expect(initialProjectId("first", [projects[0]], params())).toBeNull();
    expect(initialProjectId("first", [], params())).toBeNull();
    expect(initialProjectId("first", [projects[0]], params("project=two"))).toBeNull();
  });

  it("supports direct links and selection when storage is denied", () => {
    vi.stubGlobal("localStorage", {
      getItem: () => { throw new Error("Unavailable"); },
      setItem: () => { throw new Error("Unavailable"); },
    });
    expect(initialProjectId("first", projects, params())).toBeNull();
    expect(initialProjectId("first", projects, params("project=one"))).toBe("one");
    expect(() => rememberProject("first", "one")).not.toThrow();
  });
});
