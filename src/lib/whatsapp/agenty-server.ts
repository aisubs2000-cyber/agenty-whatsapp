// Server-only. No environment reads or active listeners on import.
import { serviceTerms } from "./agenty-minimize.ts";
import { type Route, type Tick, tick, webhook } from "./agenty-runtime.ts";
import type { Evidence, Post, Scope } from "./agenty-candidates.ts";
import { type Binding, postgres } from "./agenty-transport.ts";

type Sql = (
  sql: string,
  args: string[],
) => Promise<{ rows: { result: unknown }[] }>;
type Ports = {
  binding: Binding;
  read: () => Promise<Route | null>;
  receiver: Sql;
  reconciler: Sql;
  processor: Sql;
  ingress?: { enabled: boolean; signing: string };
  ai?: {
    enabled: boolean;
    token: string;
    model: string;
    // The server always uses a fixed public vocabulary.
  };
  google?: {
    enabled: boolean;
    calendar: string;
    accessToken: () => Promise<string>;
    resolve: (scope: Scope) => Promise<string | null>;
  };
  sender?: { enabled: boolean; token: string };
};
const aiUrl = "https://api.openai.com/v1/chat/completions";
const sendUrl = "https://api.ycloud.com/v2/whatsapp/messages";
type Http = (url: string, init: RequestInit) => Promise<Response>;
async function request(http: Http, url: string, init: RequestInit) {
  const res = await http(url, {
    ...init,
    redirect: "error",
    credentials: "omit",
    cache: "no-store",
    signal: AbortSignal.timeout(8000),
  });
  if (res.status !== 200) {
    await res.body?.cancel();
    throw Error("Provider unavailable");
  }
  return await res.json();
}
function client(
  http: Http,
  url: typeof aiUrl | typeof sendUrl,
  token: string,
): Post {
  return async (target, body) => {
    if (
      target !== url || !token.trim() || (url === aiUrl && body.store !== false)
    ) throw Error("Disabled");
    const headers = new Headers({ "Content-Type": "application/json" });
    if (url === aiUrl) headers.set("Authorization", "Bearer " + token);
    else headers.set("X-API-Key", token);
    return {
      status: 200,
      body: await request(http, url, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      }),
    };
  };
}
function calendarLookup(http: Http, g: NonNullable<Ports["google"]>) {
  return async (s: Scope): Promise<Evidence | null> => {
    const id = await g.resolve({ ...s });
    if (!id) return null;
    if (
      !/^[a-v0-9]{5,1024}$/.test(id) || !g.calendar.trim() ||
      g.calendar === "primary" || !g.calendar.includes("@")
    ) return null;
    const url = "https://www.googleapis.com/calendar/v3/calendars/" +
      encodeURIComponent(g.calendar) + "/events/" + id +
      "?fields=id,status,start,end,extendedProperties(private),conferenceData(conferenceSolution(key(type)),createRequest(status(statusCode)))";
    const token = await g.accessToken();
    if (!token.trim()) throw Error("Calendar unavailable");
    const e = await request(http, url, {
      method: "GET",
      headers: { Authorization: "Bearer " + token },
    });
    const m = e?.extendedProperties?.private;
    const times = [e?.start?.dateTime, e?.end?.dateTime];
    if (
      e?.id !== id || e.status !== "confirmed" || m?.tenant !== s.tenant ||
      m?.thread !== s.thread ||
      m?.businessKey !== s.businessKey ||
      e.conferenceData?.conferenceSolution?.key?.type !== "hangoutsMeet" ||
      (e.conferenceData.createRequest &&
        e.conferenceData.createRequest.status?.statusCode !== "success") ||
      !times.every((t) =>
        typeof t === "string" &&
        /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(t)
      ) ||
      Date.parse(times[1]) - Date.parse(times[0]) !== 1800000
    ) return null;
    return {
      ...s,
      calendar: g.calendar,
      reservationId: id,
      start: new Date(times[0]).toISOString(),
      state: "confirmed",
      checkedAt: Date.now(),
      verified: true,
    };
  };
}
// Call from trusted server code only. Mount receive separately from private worker.
// Each Sql executor must have the corresponding dedicated role and commit before resolving.
export function createServer(p: Ports, http: Http = fetch) {
  const base = { binding: { ...p.binding }, read: p.read, now: Date.now };
  const receive = webhook({
    ...base,
    enabled: p.ingress?.enabled === true,
    signing: p.ingress?.signing ?? "",
    inbox: postgres(p.receiver),
    status: postgres(p.reconciler),
  });
  async function work(phase: Tick["phase"]) {
    const { ai, google: g, sender } = p;
    const drafts = ai?.enabled === true && !!ai.token.trim() &&
      !!ai.model.trim();
    const dispatch = sender?.enabled === true && !!sender.token.trim();
    return tick({
      ...base,
      phase,
      enabled: phase === "draft" ? drafts : dispatch,
      storage: postgres(p.processor),
      ai: drafts
        ? {
          enabled: true,
          model: ai.model,
          minimize: serviceTerms,
          post: client(http, aiUrl, ai.token),
        }
        : undefined,
      calendar: g?.enabled === true
        ? {
          enabled: true,
          calendar: g.calendar,
          lookup: calendarLookup(http, g),
        }
        : undefined,
      sender: dispatch
        ? {
          enabled: true,
          post: client(http, sendUrl, sender.token),
          check: async (j, r) => {
            const { rows } = await p.processor(
              "select agenty_bridge.preflight($1::jsonb,$2::jsonb) as result",
              [JSON.stringify(j), JSON.stringify(r)],
            );
            return rows.length === 1 && rows[0].result === true;
          },
        }
        : undefined,
    });
  }
  return {
    receive,
    draft: () => work("draft"),
    dispatch: () => work("dispatch"),
  };
}
