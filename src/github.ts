export interface PullRequest {
  number: number;
  title: string;
  body: string;
  draft: boolean;
  state: string;
  author: string;
  baseSha: string;
  headSha: string;
}

export interface ReviewThread {
  id: string;
  isResolved: boolean;
  isOutdated: boolean;
  path: string;
  /** Line in the current head, or null when the code under the comment changed. */
  line: number | null;
  originalLine: number | null;
  author: string;
  body: string;
  commentId: number;
  /** Most recent comment in the thread. */
  lastAuthor: string;
  lastBody: string;
}

export interface ReviewComment {
  path: string;
  line: number;
  start_line?: number;
  side: "RIGHT";
  start_side?: "RIGHT";
  body: string;
}

export interface IssueComment {
  id: number;
  author: string;
  body: string;
}

export class GitHubError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

type FetchFn = typeof fetch;

/**
 * GraphQL reports an app's login without the "[bot]" suffix that REST (and
 * `viewer`) use. Without this, the reviewer would not recognise its own threads.
 */
function restLogin(author: { login: string; __typename: string } | null | undefined): string {
  if (!author) return "";
  return author.__typename === "Bot" && !author.login.endsWith("[bot]") ? `${author.login}[bot]` : author.login;
}

/** Minimal GitHub client: only the calls the reviewer makes. */
export class GitHub {
  private token: string;
  private api: string;
  private fetch: FetchFn;
  readonly owner: string;
  readonly repo: string;

  constructor(opts: { token: string; repository: string; apiUrl?: string; fetch?: FetchFn }) {
    const [owner, repo] = opts.repository.split("/");
    if (!owner || !repo) throw new Error(`invalid repository "${opts.repository}"`);
    this.owner = owner;
    this.repo = repo;
    this.token = opts.token;
    this.api = (opts.apiUrl ?? "https://api.github.com").replace(/\/+$/, "");
    this.fetch = opts.fetch ?? fetch;
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const url = path.startsWith("http") ? path : `${this.api}${path}`;
    for (let attempt = 0; ; attempt++) {
      const res = await this.fetch(url, {
        method,
        headers: {
          authorization: `Bearer ${this.token}`,
          accept: "application/vnd.github+json",
          "x-github-api-version": "2022-11-28",
          "user-agent": "micronit-review",
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(30_000),
      });
      const text = await res.text();
      if (res.ok) return (text ? JSON.parse(text) : undefined) as T;
      // Secondary rate limits and transient server errors are worth one or two retries.
      const retryable = res.status >= 500 || res.status === 429 || (res.status === 403 && /rate limit/i.test(text));
      if (retryable && attempt < 2) {
        const wait = Math.min(Number(res.headers.get("retry-after")) || 2 ** attempt * 2, 30);
        await new Promise((r) => setTimeout(r, wait * 1000));
        continue;
      }
      throw new GitHubError(res.status, `${method} ${path.split("?")[0]} -> ${res.status}: ${text.slice(0, 300)}`);
    }
  }

  private async graphql<T>(query: string, variables: Record<string, unknown>): Promise<T> {
    const url = this.api === "https://api.github.com" ? "https://api.github.com/graphql" : `${this.api.replace(/\/v3$/, "")}/graphql`;
    const res = await this.request<{ data?: T; errors?: { message: string }[] }>("POST", url, { query, variables });
    if (res.errors?.length) throw new GitHubError(200, `GraphQL: ${res.errors.map((e) => e.message).join("; ").slice(0, 300)}`);
    return res.data as T;
  }

  private get base(): string {
    return `/repos/${this.owner}/${this.repo}`;
  }

  async getPull(number: number): Promise<PullRequest> {
    const p = await this.request<{
      number: number;
      title: string;
      body: string | null;
      draft: boolean;
      state: string;
      user: { login: string } | null;
      base: { sha: string };
      head: { sha: string };
    }>("GET", `${this.base}/pulls/${number}`);
    return { number: p.number, title: p.title, body: p.body ?? "", draft: p.draft, state: p.state, author: p.user?.login ?? "", baseSha: p.base.sha, headSha: p.head.sha };
  }

  /**
   * Open pull request whose head is `sha`. Used for workflow_run events, whose
   * payload omits the pull request for forks. `headRepo` (owner/name) must match
   * too, so a commit pushed elsewhere cannot point the review at another PR.
   */
  async findPullByHead(sha: string, headRepo?: string): Promise<number | undefined> {
    for (let page = 1; page <= 5; page++) {
      const rows = await this.request<{ number: number; head: { sha: string; repo: { full_name: string } | null } }[]>(
        "GET",
        `${this.base}/pulls?state=open&sort=updated&direction=desc&per_page=100&page=${page}`,
      );
      const hit = rows.find((p) => p.head.sha === sha && (!headRepo || p.head.repo?.full_name === headRepo));
      if (hit) return hit.number;
      if (rows.length < 100) break;
    }
    return undefined;
  }

  /** The commit the PR diff is taken against. */
  async mergeBase(base: string, head: string): Promise<string> {
    const r = await this.request<{ merge_base_commit: { sha: string } }>("GET", `${this.base}/compare/${base}...${head}?per_page=1`);
    return r.merge_base_commit.sha;
  }

  /** Login this token acts as; comments by anyone else are never treated as ours. */
  async viewer(): Promise<string> {
    const r = await this.graphql<{ viewer: { login: string } }>("query { viewer { login } }", {});
    return r.viewer.login;
  }

  async listThreads(number: number): Promise<ReviewThread[]> {
    const out: ReviewThread[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 10; page++) {
      type Page = {
        repository: {
          pullRequest: {
            reviewThreads: {
              pageInfo: { hasNextPage: boolean; endCursor: string | null };
              nodes: {
                id: string;
                isResolved: boolean;
                isOutdated: boolean;
                path: string;
                line: number | null;
                originalLine: number | null;
                comments: { nodes: { databaseId: number; body: string; author: { login: string; __typename: string } | null }[] };
                latest: { nodes: { body: string; author: { login: string; __typename: string } | null }[] };
              }[];
            };
          };
        };
      };
      const r: Page = await this.graphql<Page>(
        `query($owner:String!,$repo:String!,$number:Int!,$cursor:String){repository(owner:$owner,name:$repo){pullRequest(number:$number){reviewThreads(first:100,after:$cursor){pageInfo{hasNextPage endCursor} nodes{id isResolved isOutdated path line originalLine comments(first:1){nodes{databaseId body author{login __typename}}} latest:comments(last:1){nodes{body author{login __typename}}}}}}}}`,
        { owner: this.owner, repo: this.repo, number, cursor },
      );
      const threads = r.repository.pullRequest.reviewThreads;
      for (const t of threads.nodes) {
        const first = t.comments.nodes[0];
        if (!first) continue;
        const last = t.latest.nodes[0];
        out.push({ lastAuthor: restLogin(last?.author ?? first.author), lastBody: last?.body ?? first.body, id: t.id, isResolved: t.isResolved, isOutdated: t.isOutdated, path: t.path, line: t.line, originalLine: t.originalLine, author: restLogin(first.author), body: first.body, commentId: first.databaseId });
      }
      if (!threads.pageInfo.hasNextPage) break;
      cursor = threads.pageInfo.endCursor;
    }
    return out;
  }

  async resolveThread(threadId: string): Promise<void> {
    await this.graphql("mutation($id:ID!){resolveReviewThread(input:{threadId:$id}){thread{id}}}", { id: threadId });
  }

  async replyToComment(number: number, commentId: number, body: string): Promise<void> {
    await this.request("POST", `${this.base}/pulls/${number}/comments/${commentId}/replies`, { body });
  }

  async createReview(number: number, commitId: string, body: string, comments: ReviewComment[]): Promise<void> {
    await this.request("POST", `${this.base}/pulls/${number}/reviews`, { commit_id: commitId, event: "COMMENT", body, comments });
  }

  /** Ids of the approvals that `login` gave and that are still in effect. */
  async approvalsBy(number: number, login: string): Promise<{ id: number; commitId: string }[]> {
    const rows = await this.request<{ id: number; state: string; commit_id: string; user: { login: string } | null }[]>("GET", `${this.base}/pulls/${number}/reviews?per_page=100`);
    return rows.filter((r) => r.user?.login === login && r.state === "APPROVED").map((r) => ({ id: r.id, commitId: r.commit_id }));
  }

  async approve(number: number, commitId: string, body: string): Promise<void> {
    await this.request("POST", `${this.base}/pulls/${number}/reviews`, { commit_id: commitId, event: "APPROVE", body });
  }

  async dismissReview(number: number, reviewId: number, message: string): Promise<void> {
    await this.request("PUT", `${this.base}/pulls/${number}/reviews/${reviewId}/dismissals`, { message });
  }

  async createReviewComment(number: number, commitId: string, c: ReviewComment): Promise<void> {
    await this.request("POST", `${this.base}/pulls/${number}/comments`, { commit_id: commitId, ...c });
  }

  async listIssueComments(number: number): Promise<IssueComment[]> {
    const out: IssueComment[] = [];
    for (let page = 1; page <= 10; page++) {
      const rows = await this.request<{ id: number; body: string | null; user: { login: string } | null }[]>(
        "GET",
        `${this.base}/issues/${number}/comments?per_page=100&page=${page}`,
      );
      for (const r of rows) out.push({ id: r.id, author: r.user?.login ?? "", body: r.body ?? "" });
      if (rows.length < 100) break;
    }
    return out;
  }

  async createIssueComment(number: number, body: string): Promise<void> {
    await this.request("POST", `${this.base}/issues/${number}/comments`, { body });
  }

  async updateIssueComment(id: number, body: string): Promise<void> {
    await this.request("PATCH", `${this.base}/issues/comments/${id}`, { body });
  }
}
