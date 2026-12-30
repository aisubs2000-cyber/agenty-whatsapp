import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { execFileSync } from "node:child_process";
import { createHmac } from "node:crypto";
assert.match(process.env.PGHOST, /^\/tmp\/agenty-bridge\.[A-Za-z0-9]+$/);
globalThis.fetch = () => {
  throw Error("network disabled");
};
const lib = "../../src/lib/whatsapp/",
  action = "../../src/app/(dashboard)/inbox/simulation-action.ts";
const allowed = new Set(
  [
    action,
    ...["transport", "receiver", "knowledge"].map((n) =>
      lib + "agenty-" + n + ".ts"
    ),
  ].map((p) => new URL(p, import.meta.url).href),
);
registerHooks({
  resolve(s, context, next) {
    if (s === "@/lib/auth/account") {
      return {
        shortCircuit: true,
        url:
          "data:text/javascript,export const requireRole=globalThis.mockRole",
      };
    }
    if (s === "node:crypto") return next(s);
    const u = s === "@/lib/whatsapp/agenty-transport.ts"
      ? new URL(lib + "agenty-transport.ts", import.meta.url)
      : new URL(s, context.parentURL);
    assert(allowed.has(u.href), "unexpected module");
    return { shortCircuit: true, url: u.href };
  },
});
function sql(input) {
  return execFileSync("psql", ["-XqAt", "-v", "ON_ERROR_STOP=1"], {
    input,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
  }).trim();
}
const id = (n) => "10000000-0000-4000-8000-" + String(n).padStart(12, "0");
const A = id(1), B = id(2), C = id(3), agent = id(4), viewer = id(5);
for (const [i, a] of [A, B, C].entries()) {
  sql(
    `insert into accounts values('${a}','${a}');insert into profiles values('${a}','${a}','owner');
 insert into agenty_bridge.routes(tenant,source,waba,phone,ingest,drafts) values('${a}','${
      a === C ? "synthetic" : "mock"
    }','50${i}','+1202555010${i}',true,true)`,
  );
}
sql(
  `insert into profiles values('${agent}','${A}','agent'),('${viewer}','${A}','viewer')`,
);
sql("update agenty_bridge.routes set verified_after=now()-interval '2 days',cutoff_evidence='synthetic only' where source='mock'");
const as = (u, q) =>
  sql(`set role authenticated;set request.jwt.claim.sub='${u}';` + q);
const json = (x) =>
  `convert_from(decode('${
    Buffer.from(JSON.stringify(x)).toString("hex")
  }','hex'),'UTF8')::jsonb`;
const call = (u, op, p) =>
  JSON.parse(
    as(u, `select public.agenty_mock_bridge('${op}',${json(p)})`) || "null",
  );
let user = null, failLookup = false;
globalThis.mockRole = async (role) => {
  if (!user || user === viewer || (user === agent && role === "admin")) {
    throw Error("denied");
  }
  const accountId = user === agent ? A : user;
  return {
    accountId,
    supabase: {
      rpc(name, { op, payload }) {
        assert.equal(name, "agenty_mock_bridge");
        if (op === "calendar" && failLookup) throw Error("mock outage");
        return { data: call(user, op, payload) };
      },
      from(table) {
        assert.equal(table, "conversations");
        const values = {};
        return {
          select() {
            return this;
          },
          eq(k, v) {
            values[k] = v;
            return this;
          },
          maybeSingle() {
            assert.equal(values.account_id, accountId);
            return {
              data: as(
                user,
                `select id from conversations where id='${values.id}' and account_id='${accountId}'`,
              ) || null,
            };
          },
        };
      },
    },
  };
};
const { simulate } = await import(action);
const { callback, ycloudCandidate, runOne } = await import(
  lib + "agenty-transport.ts"
);
const { services, publicAnswer } = await import(lib + "agenty-knowledge.ts");
const run = async (u, cmd) => {
  user = u;
  return simulate(cmd);
};
const gates = {
  AGENTY_SIMULATION: "isolated",
  NEXT_PUBLIC_AGENTY_SIMULATION: "isolated",
  AGENTY_CRM_BRIDGE: "mock-only",
  NEXT_PUBLIC_SUPABASE_URL: "http://127.0.0.1:54321",
};
Object.assign(process.env, gates);
for (const key in gates) {
  process.env[key] = "invalid";
  assert.equal(await run(A, "start"), null);
  process.env[key] = gates[key];
}
for (const u of [null, viewer, agent]) {
  assert.equal(await run(u, "start"), null);
}
assert.equal(await run(A, "arbitrary"), null);
assert.throws(() =>
  sql("set role anon;select public.agenty_mock_bridge('snapshot','{}')")
);
assert.throws(() => call(viewer, "snapshot", { tenant: A }));
assert.throws(() => call(A, "snapshot", { tenant: B }));
assert.throws(() => call(A, "take", { tenant: A, phase: "dispatch" }));
assert.throws(() => as(A, "select * from agenty_mock.calendar"));
assert.throws(() => sql("update agenty_bridge.routes set dispatch=true"));
assert.equal(sql("select count(*) from messages"), "0");
console.log(
  "PASS gates, anonymous, viewer, agent consent, forged tenant, calendar ACL, no dispatch",
);
const ta = (await run(A, "start")).thread, tb = (await run(B, "start")).thread;
assert(ta && tb && ta !== tb);
assert.equal(
  as(A, `select count(*) from messages where conversation_id='${tb}'`),
  "0",
);
assert.equal(as(B, `select count(*) from conversations where id='${ta}'`), "0");
const bots = (t) =>
  Number(
    sql(
      `select count(*) from messages where conversation_id='${t}' and ai_generated`,
    ),
  );
for (
  const [i, cmd] of [
    "ask",
    "reception",
    "integration",
    "automation",
    "custom",
    "search",
    "later",
  ].entries()
) {
  const res = await run(agent, cmd);
  assert.equal(res.queued, 0);
  assert.equal(bots(ta), i + 1);
  assert.equal(
    sql(
      `select response from agenty_bridge.outbox where tenant='${A}' and mid='${cmd}'`,
    ),
    publicAnswer(Object.keys(services)[i]),
  );
}
assert.equal((await run(A, "ask")).duplicate, true);
assert.equal(bots(ta), 7);
assert.equal((await run(B, "ask")).duplicate, false);
assert.equal(bots(tb), 1);
console.log(
  "PASS seven public topics, duplicate suppression, same IDs across accounts, synthetic RLS",
);
failLookup = true;
assert.equal((await run(A, "book")).queued, 1);
failLookup = false;
sql(
  `update agenty_bridge.outbox set next_at=now() where tenant='${A}' and mid='book'`,
);
assert.equal((await run(A, "retry")).booking, "Awaiting reservation evidence");
assert.equal(bots(ta), 8);
sql(
  `insert into agenty_mock.calendar values('${A}','${ta}','mock-only',now()+interval '1 day',true)`,
);
await run(B, "book");
assert.equal(
  (await run(B, "confirm")).booking,
  "Awaiting reservation evidence",
);
assert.equal((await run(A, "confirm")).booking, "Confirmed in mock calendar");
assert.equal((await run(A, "confirm")).duplicate, true);
assert.equal(bots(ta), 9);
assert.equal((await run(A, "read")).booking, "Confirmed in mock calendar");
assert.equal((await run(agent, "human")).state, "Staff in control");
assert.equal(
  sql(`select assigned_agent_id from conversations where id='${ta}'`),
  agent,
);
await run(A, "after");
assert.equal(bots(ta), 9);
assert.equal((await run(B, "echo")).state, "Staff in control");
assert.equal(bots(tb), 3);
assert.equal((await run(B, "stop")).state, "Opted out");
await run(B, "after");
assert.equal((await run(B, "start")).state, "Opted out");
assert.equal(bots(tb), 3);
assert.equal(
  sql(
    "select count(*) from agenty_bridge.outbox where state in ('draft','sending','accepted','sent')",
  ),
  "0",
);
console.log(
  "PASS calendar failure/retry, pending vs confirmed, cross-tenant evidence, reread, takeover, echo, STOP",
);
// Direct signed candidate callbacks against synthetic SQL, with a fake dispatch adapter.
const binding = {
  tenant: C,
  source: "ycloud",
  waba: "502",
  phone: "+12025550102",
};
const onboardedAtMs = Date.now() - 48 * 3600000,
  signing = "public-test-material";
const storage = async (op, x) => {
  assert(["receive", "take", "finish"].includes(op));
  return JSON.parse(
    sql(`select agenty_bridge.${op}(${json({ ...x, source: "synthetic" })})`) ||
      "null",
  );
};
let seq = 0, calls = 0;
const history = "whatsapp.smb.history",
  echo = "whatsapp.smb.message.echoes",
  incoming = "whatsapp.inbound_message.received";
async function event(type, peer, epoch, cut = onboardedAtMs) {
  const id = "e" + (++seq), outbound = type === echo;
  const m = {
    id,
    wabaId: binding.waba,
    from: outbound ? binding.phone : peer,
    to: outbound ? peer : binding.phone,
    type: "text",
    text: { body: "Synthetic" },
    sendTime: new Date(epoch).toISOString(),
  };
  const body = JSON.stringify({
    type,
    id,
    ...(type === history
      ? { history: [m], whatsappInboundMessage: m }
      : outbound
      ? { whatsappMessage: m }
      : { whatsappInboundMessage: m }),
  });
  const t = Math.floor(Date.now() / 1000);
  const mac = createHmac("sha256", signing).update(t + "." + body).digest(
    "hex",
  );
  const response = await callback({
    enabled: true,
    binding,
    provider: ycloudCandidate({
      destination: binding.phone,
      waba: binding.waba,
      signing,
      onboardedAtMs: cut,
    }),
    inbox: (op, x) => {
      calls++;
      return storage(op, x);
    },
    status: async () => {
      throw Error();
    },
  })(
    new Request("https://fixture.invalid/", {
      method: "POST",
      body,
      headers: { "ycloud-signature": "t=" + t + ",s=" + mac },
    }),
  );
  assert.equal(response.status, 200);
}
const last = (p) =>
  sql(
    `select last_customer_at from agenty_bridge.controls where tenant='${C}' and peer='${p}'`,
  );
const empty = "+12025550141", open = "+12025550142", edge = "+12025550143";
await event(history, empty, Date.now());
assert.equal(calls, 0);
assert.equal(last(empty), "");
await event(echo, empty, Date.now());
assert.equal(calls, 1);
assert.equal(last(empty), "");
await event(incoming, open, onboardedAtMs - 1);
assert.equal(last(open), "");
await event(incoming, open, onboardedAtMs);
assert.equal(last(open), "");
await event(incoming, open, Date.now() - 5000, null);
assert.equal(last(open), "");
await event(incoming, open, Date.now() - 80000);
assert.equal(last(open),"");
sql(`update agenty_bridge.routes set verified_after=to_timestamp(${onboardedAtMs}/1000.0) where tenant='${C}'`);
await event(incoming, open, Date.now() - 70000);
assert.equal(last(open),"");
sql(`update agenty_bridge.routes set cutoff_evidence='synthetic only' where tenant='${C}'`);
await event(incoming, open, Date.now() - 60000);
const before = last(open);
assert(before);
await event(history, open, Date.now());
assert.equal(last(open), before);
assert.equal(calls, 7);
await event(echo, open, Date.now());
assert.equal(last(open), before);
assert.equal(calls, 8);
console.log(
  "PASS history ignored and app echoes logged without opening or extending window, missing/equal/pre-onboarding excluded, new inbound opens",
);
await event(incoming, edge, Date.now() - 26 * 3600000);
assert.equal(
  sql(
    `select state from agenty_bridge.outbox where tenant='${C}' and mid='e${seq}'`,
  ),
  "window_expired",
);
sql(
  `update agenty_bridge.controls set permission=true, proof='sample' where tenant='${C}' and peer='${edge}'`,
);
sql(
  `update agenty_bridge.routes set dispatch=true where source='synthetic' and tenant='${C}'`,
);
const end = Date.now() + 3500;
await event(incoming, edge, end - 86400000);
let sends = 0;
const worker = {
  binding,
  storage,
  drafts: true,
  dispatch: true,
  ai: {
    async draft() {
      return { kind: "answer", topic: "whatsapp" };
    },
  },
  delivery: {
    binding,
    async send() {
      sends++;
      throw Error();
    },
  },
};
assert.equal(await runOne(worker, "draft"), "draft");
await new Promise((resolve) =>
  setTimeout(resolve, Math.max(0, end - Date.now() + 100))
);
assert.equal(await runOne(worker, "dispatch"), "idle");
assert.equal(sends, 0);
assert.equal(
  sql(
    `select state from agenty_bridge.outbox where tenant='${C}' and mid='e${seq}'`,
  ),
  "window_expired",
);
console.log(
  "PASS delayed inbound closed, drafted inside window then expired before claim, zero fake sends",
);
