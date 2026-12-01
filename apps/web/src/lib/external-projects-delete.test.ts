import { afterEach, describe, expect, it, vi } from "vitest";
import { deleteProject, ProjectRequestError } from "./external-projects";

vi.mock("./author-session", () => ({
  authorHeaders: () => ({ "X-Author-CSRF": "csrf" }),
  observeAuthorResponse: () => {},
}));

const answer = (status: number, body: unknown) => vi.fn(async () => new Response(JSON.stringify(body), { status }));

afterEach(() => { vi.unstubAllGlobals(); });

describe("deleting a website", () => {
  it("sends an authorized DELETE for that row", async () => {
    const fetch = answer(200, { deleted: 7 });
    vi.stubGlobal("fetch", fetch);
    await deleteProject(7);
    expect(fetch).toHaveBeenCalledOnce();
    const [url, options] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/external-projects/7");
    expect(options.method).toBe("DELETE");
    expect(options.headers).toMatchObject({ "X-Author-CSRF": "csrf" });
  });

  it("treats a row that is already gone as deleted", async () => {
    vi.stubGlobal("fetch", answer(404, { error: "网站不存在。" }));
    await expect(deleteProject(7)).resolves.toBeUndefined();
  });

  it("rejects every other failure with its status, so the card stays", async () => {
    for (const status of [401, 403, 500, 503]) {
      vi.stubGlobal("fetch", answer(status, { error: "x" }));
      const failure = deleteProject(7);
      await expect(failure).rejects.toBeInstanceOf(ProjectRequestError);
      await expect(failure).rejects.toMatchObject({ status });
    }
  });
});
