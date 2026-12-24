// The parts of GitHub webhook deliveries that orchestration reads. A delivery
// is cut down to them as soon as it arrives, so that what is stored and tried
// again is small whatever GitHub sent: a pull request's description, a
// comment thread or a large repository object never reaches storage.

/** GitHub's own limit on the length of a comment. */
const COMMENT_MAX = 65_536;

type Obj = Record<string, unknown>;

const obj = (v: unknown): Obj | null => (v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : null);
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === "number" ? v : undefined);

/** A repository as the payload names it, or null. */
function repo(v: unknown, withDefault = false): Obj | null {
  const r = obj(v);
  if (!r) return null;
  const out: Obj = { full_name: str(r.full_name), id: num(r.id) };
  if (withDefault) out.default_branch = str(r.default_branch);
  return out;
}

/** Returns the fields of a delivery's payload that are read, and only those. */
export function slimPayload(p: Obj): Obj {
  const out: Obj = { action: str(p.action) };
  const inst = obj(p.installation);
  if (inst) out.installation = { id: num(inst.id) };
  if (p.repository !== undefined) out.repository = repo(p.repository, true);
  const pr = obj(p.pull_request);
  if (pr) {
    const head = obj(pr.head);
    const base = obj(pr.base);
    const mergedBy = obj(pr.merged_by);
    const author = obj(pr.user);
    out.pull_request = {
      number: num(pr.number),
      title: str(pr.title),
      user: author ? { login: str(author.login) } : null,
      state: str(pr.state),
      merged: pr.merged === true,
      merged_by: mergedBy ? { login: str(mergedBy.login) } : null,
      merge_commit_sha: str(pr.merge_commit_sha) ?? null,
      merged_at: str(pr.merged_at) ?? null,
      head: head ? { sha: str(head.sha), ref: str(head.ref), repo: repo(head.repo) } : null,
      base: base ? { ref: str(base.ref), repo: repo(base.repo) } : null,
    };
  }
  const issue = obj(p.issue);
  if (issue) out.issue = { number: num(issue.number), ...(issue.pull_request ? { pull_request: {} } : {}) };
  const comment = obj(p.comment);
  if (comment) {
    const user = obj(comment.user);
    out.comment = { body: (str(comment.body) ?? "").slice(0, COMMENT_MAX), user: { login: str(user?.login) ?? "", type: str(user?.type) ?? "" } };
  }
  const w = obj(p.workflow_run);
  if (w) {
    out.workflow_run = {
      id: num(w.id),
      event: str(w.event),
      head_branch: str(w.head_branch) ?? null,
      head_repository: repo(w.head_repository),
      path: str(w.path),
      display_title: str(w.display_title),
      conclusion: str(w.conclusion) ?? null,
      html_url: str(w.html_url),
    };
  }
  return out;
}
