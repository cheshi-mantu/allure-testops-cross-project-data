/** Minimal Allure TestOps REST client. */

const PAGE_SIZE = 1000;
const MAX_PARALLEL_REQUESTS = 8;
const REQUEST_TIMEOUT_MS = 60_000;

export interface Page<T> {
  content: T[];
  totalElements: number;
  totalPages: number;
  last?: boolean;
}

export interface ApiProject {
  id: number;
  name: string;
}

export interface ApiLaunch {
  id: number;
  name: string;
  projectId: number;
  closed: boolean;
  tags?: { id: number; name: string }[];
  environment?: { id: number; name: string; variable?: { id: number; name: string } }[];
  createdBy?: string;
  createdDate?: number;
  /** Result counts by status; a null status means the result is still in progress. */
  statistic?: ApiStatusCount[] | null;
  newDefectsCount?: number;
  knownDefectsCount?: number;
}

export interface ApiStatusCount {
  status: string | null;
  count: number;
}

export interface ApiIssue {
  id: number;
  name: string;
  url?: string;
  summary?: string;
  closed?: boolean;
}

export interface ApiDefect {
  id: number;
  name: string;
  closed: boolean;
  issue?: ApiIssue | null;
  /** Affected test cases. */
  count?: number;
  /** Not returned by the API at the moment; used if present. */
  createdBy?: string;
  createdDate?: number;
}

export interface ApiDefectMatcher {
  id: number;
  name: string;
  messageRegex?: string | null;
  traceRegex?: string | null;
  createdBy?: string | null;
  createdDate?: number | null;
}

export class TestOpsError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

class Semaphore {
  private active = 0;
  private readonly queue: (() => void)[] = [];
  constructor(private readonly limit: number) {}

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.limit) await new Promise<void>((r) => this.queue.push(r));
    this.active++;
    try {
      return await fn();
    } finally {
      this.active--;
      this.queue.shift()?.();
    }
  }
}

type Auth = { header: string; expiresAt: number };

export class TestOpsClient {
  private auth: Auth | null = null;
  private authPending: Promise<Auth> | null = null;
  private readonly slots = new Semaphore(MAX_PARALLEL_REQUESTS);

  constructor(
    readonly endpoint: string,
    private readonly token: string,
  ) {}

  async projects(): Promise<ApiProject[]> {
    return this.all<ApiProject>("/api/rs/project", { sort: "id,asc" });
  }

  async openLaunches(projectId: number): Promise<ApiLaunch[]> {
    const launches = await this.launchPreviews(projectId, [{ id: "close", type: "boolean", value: false }]);
    return launches.filter((l) => !l.closed);
  }

  async closedLaunchesSince(projectId: number, since: number): Promise<ApiLaunch[]> {
    const launches = await this.launchPreviews(projectId, [
      { id: "close", type: "boolean", value: true },
      { id: "createdAfter", type: "long", value: since },
    ]);
    // Filters are checked again as a safeguard.
    return launches.filter((l) => l.closed && (l.createdDate ?? since) >= since);
  }

  async launchStatistic(launchId: number): Promise<ApiStatusCount[]> {
    return this.get<ApiStatusCount[]>(`/api/rs/launch/${launchId}/statistic`);
  }

  /**
   * The preview flavour returns tags, environment and defect counts with each
   * launch, so one request per page is enough.
   */
  private async launchPreviews(projectId: number, criteria: object[]): Promise<ApiLaunch[]> {
    return this.all<ApiLaunch>("/api/rs/launch", {
      projectId: String(projectId),
      preview: "true",
      search: Buffer.from(JSON.stringify(criteria)).toString("base64"),
      sort: "created_date,desc",
    });
  }

  async defects(projectId: number): Promise<ApiDefect[]> {
    return this.all<ApiDefect>("/api/rs/defect", { projectId: String(projectId), sort: "id,desc" });
  }

  /** Total of a paginated sub-collection, e.g. `/api/rs/defect/1/launch`. */
  async count(path: string): Promise<number> {
    const page = await this.get<Page<unknown>>(path, { page: "0", size: "1" });
    return page.totalElements;
  }

  async all<T>(path: string, params: Record<string, string>): Promise<T[]> {
    const result: T[] = [];
    for (let page = 0; ; page++) {
      const p = await this.get<Page<T>>(path, { ...params, page: String(page), size: String(PAGE_SIZE) });
      result.push(...p.content);
      if (p.last ?? page + 1 >= p.totalPages) return result;
      if (p.content.length === 0) return result;
    }
  }

  async get<T>(path: string, params: Record<string, string> = {}): Promise<T> {
    const url = new URL(this.endpoint + path);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    const res = await this.send("GET", url);
    return (await res.json()) as T;
  }

  /** Sends a JSON body; the response body, if any, is ignored. */
  async post(path: string, body: unknown): Promise<void> {
    await this.send("POST", new URL(this.endpoint + path), body);
  }

  private send(method: "GET" | "POST", url: URL, body?: unknown): Promise<Response> {
    return this.slots.run(async () => {
      let res = await this.fetchWithAuth(method, url, body);
      if (res.status === 401) {
        this.auth = null;
        res = await this.fetchWithAuth(method, url, body);
      }
      if (!res.ok) {
        throw new TestOpsError(`${res.status} ${res.statusText} for ${method} ${url.pathname}${await errorDetails(res)}`, res.status);
      }
      return res;
    });
  }

  private async fetchWithAuth(method: string, url: URL, body?: unknown): Promise<Response> {
    const auth = await this.authorize();
    const headers: Record<string, string> = { Authorization: auth.header, Accept: "application/json" };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    return timedFetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  }

  private async authorize(): Promise<Auth> {
    if (this.auth && this.auth.expiresAt > Date.now()) return this.auth;
    this.authPending ??= this.login().finally(() => (this.authPending = null));
    this.auth = await this.authPending;
    return this.auth;
  }

  /**
   * Exchanges the API token for a JWT. If the exchange fails with anything
   * but an authentication error, the token is sent as is.
   */
  private async login(): Promise<Auth> {
    const res = await timedFetch(new URL(this.endpoint + "/api/uaa/oauth/token"), {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({ grant_type: "apitoken", scope: "openid", token: this.token }),
    });
    if (res.ok) {
      const body = (await res.json()) as { access_token?: string; expires_in?: number };
      if (body.access_token) {
        const ttl = Math.max(60, (body.expires_in ?? 3600) - 60);
        return { header: `Bearer ${body.access_token}`, expiresAt: Date.now() + ttl * 1000 };
      }
    }
    if (res.status === 400 || res.status === 401) {
      throw new TestOpsError(`Allure TestOps rejected the API token (${res.status})${await errorDetails(res)}`, res.status);
    }
    return { header: `Api-Token ${this.token}`, expiresAt: Number.MAX_SAFE_INTEGER };
  }
}

/** Redirects are reported, not followed: a request carries the token, and it belongs to the configured address only. */
async function timedFetch(url: URL, init: RequestInit): Promise<Response> {
  let res: Response;
  try {
    res = await fetch(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  } catch (e) {
    const cause = e instanceof Error && e.cause instanceof Error ? `: ${e.cause.message}` : "";
    throw new TestOpsError(`Cannot reach ${url.origin}${cause || (e instanceof Error ? `: ${e.message}` : "")}`);
  }
  if (res.status >= 300 && res.status < 400) {
    throw new TestOpsError(`${url.origin} answers with a redirect: enter the final address of Allure TestOps, including https://`, res.status);
  }
  return res;
}

async function errorDetails(res: Response): Promise<string> {
  const text = await res.text().catch(() => "");
  if (!text) return "";
  try {
    const body = JSON.parse(text) as { message?: string; error_description?: string; error?: string };
    const msg = body.message ?? body.error_description ?? body.error;
    return msg ? `: ${msg}` : "";
  } catch {
    return " (the answer is not JSON)";
  }
}
