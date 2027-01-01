import { createServer } from "./agenty-server.ts";
import { publicAnswer } from "./agenty-knowledge.ts";
import { lookupUnavailable, noEvidence } from "./agenty-transport.ts";
const eq = (x, y) => {
  if (x !== y) throw Error("unexpected synthetic result " + x + " vs " + y);
};
const binding = {
  source: "ycloud",
  tenant: "fake",
  phone: "+12025550111",
  waba: "100",
};
const id = "10000000-0000-4000-8000-000000000001", peer = "+12025550135";
const job = {
  id,
  tenant: "fake",
  thread: "thread",
  lease: "lease",
  input: "WhatsApp",
  peer,
  expires: Date.now() + 3600000,
  response: publicAnswer("whatsapp"),
};
const scope = { tenant: "fake", thread: "thread", businessKey: id };
const event = {
  id: "abcde",
  status: "confirmed",
  start: { dateTime: "2099-01-01T10:00:00+03:00" },
  end: { dateTime: "2099-01-01T10:30:00+03:00" },
  extendedProperties: { private: scope },
  conferenceData: { conferenceSolution: { key: { type: "hangoutsMeet" } } },
};
function fixture(topic = "whatsapp", e = event, allow = true) {
  const calls = [], sql = [];
  const processor = async (q, args) => {
    sql.push(q);
    const result = q.includes(".take(")
      ? job
      : q.includes(".preflight(")
      ? allow
      : JSON.parse(args[0]);
    return { rows: [{ result }] };
  };
  const p = {
    binding,
    processor,
    receiver: processor,
    reconciler: processor,
    read: async () => ({
      ...binding,
      after: job.expires - 3605000,
      evidence: "synthetic",
      ingest: true,
      drafts: true,
      dispatch: true,
    }),
    ai: {
      enabled: true,
      model: "mock",
      token: "test-ai",
      minimize: () => "WhatsApp",
    },
    sender: { enabled: true, token: "test-send" },
    google: {
      enabled: true,
      calendar: "mock@example.invalid",
      accessToken: async () => "test-calendar",
      resolve: async () => "abcde",
    },
  };
  const http = async (url, init) => {
    calls.push({ url, ...init });
    if (url.startsWith("https://api.openai.com/")) {
      return Response.json({
        choices: [{
          finish_reason: "stop",
          message: { role: "assistant", content: JSON.stringify({ topic }) },
        }],
      });
    }
    if (url.startsWith("https://www.googleapis.com/")) {
      return Response.json(e, { status: e ? 200 : 503 });
    }
    throw Error("simulated uncertain send");
  };
  return { p, sql, calls, http };
}
Deno.test("all gates off and missing cutoff", async () => {
  const { p, sql, http, calls } = fixture();
  const off = createServer({ ...p, ai: undefined, sender: undefined }, http);
  eq((await off.receive(new Request("https://test.invalid"))).status, 503);
  eq(await off.draft(), "disabled");
  eq(await off.dispatch(), "disabled");
  eq(
    await createServer({ ...p, read: async () => null }, http).draft(),
    "disabled",
  );
  eq(sql.length, 0);
  eq(calls.length, 0);
});
Deno.test("minimized request and allowlisted response", async () => {
  const { p, http, calls } = fixture();
  const result = await createServer(p, http).draft();
  eq(result.response, job.response);
  eq(calls.length, 1);
  eq(calls[0].url, "https://api.openai.com/v1/chat/completions");
  eq(calls[0].headers.get("Authorization"), "Bearer test-ai");
  eq(calls[0].headers.has("X-API-Key"), false);
  eq(JSON.parse(calls[0].body).store, false);
  eq(calls[0].body.includes(peer), false);
});
Deno.test("calendar GET only, scope and reservation evidence", async () => {
  for (
    const e of [
      event,
      null,
      { ...event, status: "cancelled" },
      { ...event, conferenceData: null },
      { ...event, end: event.start },
      {
        ...event,
        extendedProperties: { private: { ...scope, tenant: "foreign" } },
      },
    ]
  ) {
    const { p, http, calls } = fixture("booking", e);
    const r = await createServer(p, http).draft();
    eq(calls.length, 2);
    eq(calls[1].method, "GET");
    eq(calls[1].redirect, "error");
    eq(calls[1].headers.Authorization, "Bearer test-calendar");
    eq(
      r.response,
      e === event
        ? "Your reservation is confirmed for 2099-01-01T07:00:00.000Z."
        : e
        ? noEvidence
        : lookupUnavailable,
    );
    eq(r.reservation, e === event ? "abcde" : undefined);
  }
});
Deno.test("preflight denies or one uncertain POST", async () => {
  for (const allow of [false, true]) {
    const { p, http, calls, sql } = fixture("whatsapp", event, allow);
    const r = await createServer(p, http).dispatch();
    eq(r.state, allow ? "unknown" : "rejected");
    eq(calls.length, allow ? 1 : 0);
    eq(sql[1].includes(".preflight("), true);
    if (allow) {
      eq(calls[0].url, "https://api.ycloud.com/v2/whatsapp/messages");
      eq(calls[0].headers.get("X-API-Key"), "test-send");
      eq(calls[0].headers.has("Authorization"), false);
      eq(calls[0].redirect, "error");
      eq(JSON.parse(calls[0].body).externalId, id);
    }
  }
});
Deno.test("cutoff change during claim blocks external submission", async () => {
  const { p, http, calls } = fixture();
  const original = await p.read();
  let reads = 0;
  p.read = async () => ({ ...original, after: original.after + reads++ });
  eq((await createServer(p, http).dispatch()).state, "rejected");
  eq(reads, 2);
  eq(calls.length, 0);
});
import { serviceTerms } from "./agenty-minimize.ts";
Deno.test("only public terms pass the classifier boundary", () => {
  eq(
    serviceTerms("Jane Doe asks about WhatsApp automation"),
    "whatsapp automation",
  );
  eq(serviceTerms("حجز موعد"), "حجز موعد");
  for (
    const input of [
      "unknown topic",
      "book +12025550135",
      "book me@example.invalid",
      "WhatsApp STOP",
      "cancel booking",
      "حجز ١٢",
      "bank automation",
    ]
  ) eq(serviceTerms(input), null);
});
