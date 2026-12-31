import type { StoreDeps, RecordLister } from "./load";
import type { GithubApi } from "../github/api";

/**
 * The data-repo lister over the GitHub API: ONE recursive tree listing
 * (ETag-cached by the api layer — the common case is a 304, costing
 * nothing against the rate limit), then blob reads per record file.
 */

const RECORD_NAMESPACES = ["icla/", "ocla/", "ocla-mod/", "revocation/", "attribution/", "role/", "link/", "third_party/", "email/"];

export function makeListRecords(api: GithubApi, installationId: number, dataRepo: string, namespaces: readonly string[] = RECORD_NAMESPACES): StoreDeps["listRecords"] {
  return async (): Promise<RecordLister> => {
    const tree = await api.request(installationId, "GET", `/repos/${dataRepo}/git/trees/HEAD?recursive=1`, { etagPath: `tree:${dataRepo}:HEAD` });
    if (tree.status !== 200) throw new Error(`data repo tree listing failed: ${tree.status}`);
    const parsed = JSON.parse(tree.body) as { tree?: Array<{ path?: string; type?: string }>; truncated?: boolean };
    // The trees API CAPS a recursive listing (entry and byte limits) and
    // says so with `truncated` — the response is then a listing with
    // holes, and a hole reads as "this person never signed". A partial
    // tree is never a snapshot: refuse it (issue #104).
    if (parsed.truncated === true) {
      throw new Error("data repo tree listing is truncated: refusing to evaluate an incomplete record set");
    }
    const paths = (parsed.tree ?? [])
      .filter((e) => e.type === "blob" && typeof e.path === "string" && e.path.endsWith(".json") && namespaces.some((ns) => e.path!.startsWith(ns)))
      .map((e) => e.path!);

    const blobs = new Map<string, string>();
    await Promise.all(
      paths.map(async (p) => {
        // Conditional: a 304 is free of the installation's GitHub API
        // rate limit (the rate limit exhaustion of 2026-12-31: every
        // evaluation re-read all ~115 records unconditionally, through
        // the one data installation token the whole estate shares). The
        // ETag-keyed response cache makes a warm re-read cost nothing.
        const res = await api.request(installationId, "GET", `/repos/${dataRepo}/contents/${p}`, { etagPath: `blob:${dataRepo}:${p}` });
        // A read that did not happen is NOT an invalid record: folding the
        // miss into `rejected` (as a vanished file would read downstream)
        // quietly deletes a signature's coverage — the false "outstanding"
        // gap of issue #104. Throw, so the caller fails honestly instead.
        if (res.status !== 200) throw new Error(`data repo record read failed: ${p} (${res.status})`);
        const j = JSON.parse(res.body) as { content?: string; encoding?: string };
        blobs.set(p, j.encoding === "base64" ? Buffer.from(j.content ?? "", "base64").toString("utf8") : (j.content ?? ""));
      }),
    );

    return {
      paths,
      read: async (p) => {
        const hit = blobs.get(p);
        if (hit === undefined) throw new Error(`record vanished mid-load: ${p}`);
        return hit;
      },
    };
  };
}
