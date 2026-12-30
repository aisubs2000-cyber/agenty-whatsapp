import { execFile, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { createHmac } from "node:crypto";
import assert from "node:assert/strict";
import {
  callback,
  postgres,
  runOne,
  ycloudCandidate,
} from "../../src/lib/whatsapp/agenty-transport.ts";
assert.match(process.env.PGHOST, /^\/tmp\/agenty-bridge\.[A-Za-z0-9]+$/);
globalThis.fetch = () => {
  throw Error("No network allowed");
};
const psql = ["-XqAt", "-v", "ON_ERROR_STOP=1"];
function sql(q, deny = false) {
  const p = spawnSync("psql", psql, { input: q, encoding: "utf8" });
  if (deny) {
    assert.notEqual(p.status, 0);
    assert.match(
      p.stderr,
      /permission denied|insufficient_privilege|42501|no rows/,
    );
    return;
  }
  if (p.status) throw Error(p.stderr.slice(0, 480));
  return p.stdout.trim();
}
const roles = {
  receive: "agenty_receiver",
  take: "agenty_processor",
  finish: "agenty_processor",
  reconcile: "agenty_reconciler",
};
const store = postgres(async (q, [input]) => {
  const op = q.match(/bridge\.([a-z]+)\(/)[1];
  const encoded = Buffer.from(input).toString("hex");
  const statement = q.replace(
    "$1",
    "convert_from(decode('" + encoded + "','hex'),'UTF8')",
  );
  const { stdout } = await promisify(execFile)("psql", [
    ...psql,
    "-c",
    "set role " + roles[op] + "; " + statement,
  ]);
  return { rows: [{ result: JSON.parse(stdout.trim() || "null") }] };
});
const a = "10000000-0000-4000-8000-000000000001",
  b = "10000000-0000-4000-8000-000000000002";
const binding = (user, num) => ({
  source: "ycloud",
  tenant: sql("select account_id from profiles where user_id='" + user + "'"),
  waba: "50" + num,
  phone: "+1202555010" + num,
});
const A = binding(a, 1), B = binding(b, 2);
assert.ok(A.tenant && B.tenant && A.tenant !== B.tenant);
for (const r of [A, B]) {
  sql(
    "insert into agenty_bridge.routes(tenant,source,waba,phone) values('" +
      r.tenant + "','ycloud','" + r.waba + "','" + r.phone + "')",
  );
}
const peer = "+12025550135", t = 1800000000, fixture = "public-test-material";
const opts = (r, now = t) => ({
  enabled: true,
  binding: r,
  provider: ycloudCandidate({
    waba: r.waba,
    destination: r.phone,
    signing: fixture,
  }, () => now * 1000),
  inbox: store,
  status: store,
});
function sign(event, stamp = t) {
  const body = JSON.stringify(event),
    mac = createHmac("sha256", fixture).update(stamp + "." + body).digest(
      "hex",
    );
  return new Request("https://fixture.invalid/", {
    method: "POST",
    body,
    headers: { "ycloud-signature": "t=" + stamp + ",s=" + mac },
  });
}
function event(r, id, body = "What does Agenty do?", to = peer, echo = false) {
  return {
    id: "evt-" + id,
    type: echo
      ? "whatsapp.smb.message.echoes"
      : "whatsapp.inbound_message.received",
    [echo ? "whatsappMessage" : "whatsappInboundMessage"]: {
      id,
      wabaId: r.waba,
      from: echo ? r.phone : to,
      to: echo ? to : r.phone,
      type: "text",
      text: { body },
    },
  };
}
const recv = async (r, e, now = t, stamp = now) => {
  const resp = await callback(opts(r, now))(sign(e, stamp));
  assert.equal(resp.status, 200);
};
const scope = (id, q) =>
  "set role authenticated;set request.jwt.claim.sub='" + id + "';" + q;
const thread = (r, phone = peer) =>
  sql(
    "select thread from agenty_bridge.controls where peer='" + phone +
      "' and tenant='" + r.tenant + "'",
  );
const status = (id, col = "state") =>
  sql(
    "select " + col + " from agenty_bridge.outbox where tenant='" + A.tenant +
      "' and mid='" + id + "'",
  );
const control = (owner, th, op, deny = false) =>
  sql(
    scope(
      owner,
      "select public.agenty_control('" + th + "','" + op + "','fixture-proof')",
    ),
    deny,
  );
const inbound = event(A, "first");
assert.equal((await callback()(sign(inbound))).status, 503);
assert.equal((await callback(opts(A))(sign(inbound))).status, 503);
assert.equal((await callback(opts(B))(sign(inbound))).status, 403);
sql("update agenty_bridge.routes set ingest=true,drafts=true");
assert.equal((await callback(opts(A, t + 7200))(sign(inbound, t))).status, 401);
assert.equal(sql("select count(*) from public.messages"), "0");
await Promise.all(Array.from({ length: 6 }, () => recv(A, inbound, t + 7200)));
await recv(A, { ...inbound, id: "different-delivery" });
assert.equal(sql("select count(*) from public.messages"), "1");
assert.equal(status("first"), "held");
await recv(B, event(B, "first"));
assert.notEqual(thread(A), thread(B));
assert.equal(
  sql(
    scope(
      b,
      "select count(*) from messages where conversation_id='" + thread(A) + "'",
    ),
  ),
  "0",
);
assert.equal(
  sql(
    scope(
      a,
      "select count(*) from messages where conversation_id='" + thread(A) + "'",
    ),
  ),
  "1",
);
control(b, thread(A), "consent", true);
sql(
  "set role anon; select public.agenty_control('" + thread(A) + "','takeover')",
  true,
);
sql("set role authenticated;select * from agenty_bridge.outbox", true);
sql("set role authenticated;select agenty_bridge.take('{}')", true);
control(a, thread(A), "consent");
console.log(
  "PASS default off, fresh and stale two-hour retries, 6 concurrent deliveries, message dedupe, owner scope, anon denial and consent",
);
let calls = 0, latest, mode = "timeout", slot = false, model = "normal";
const worker = {
  binding: A,
  storage: store,
  drafts: true,
  dispatch: true,
  ai: {
    draft: async () => {
      if (model === "error") throw Error("busy");
      return { kind: "answer", topic: "whatsapp" };
    },
  },
  calendar: {
    lookup: async () =>
      slot
        ? {
          state: "confirmed",
          reservationId: "fake-id",
          start: "2027-01-03T10:00:00+03:00",
        }
        : { state: "pending" },
  },
  delivery: {
    binding: A,
    send: async (e) => {
      calls++;
      latest = e;
      if (mode === "timeout") throw Error("uncertain");
      return { outcome: "accepted", remote: "yc-" + calls };
    },
  },
};
const draft = () => runOne(worker, "draft"),
  send = () => runOne(worker, "dispatch");
assert.equal(await runOne({ ...worker, drafts: false }, "draft"), "disabled");
assert.equal(
  await runOne(
    { ...worker, delivery: { ...worker.delivery, binding: B } },
    "dispatch",
  ),
  "disabled",
);
await recv(A, event(A, "question"));
model = "error";
assert.equal(await draft(), "queued");
assert.equal(await draft(), "idle");
sql("update agenty_bridge.outbox set next_at=now() where mid='question'");
model = "normal";
assert.equal(await draft(), "draft");
assert.equal(await send(), "idle");
sql(
  "update agenty_bridge.routes set dispatch=true where tenant='" + A.tenant +
    "'",
);
await Promise.all(Array.from({ length: 5 }, () => send()));
assert.equal(calls, 1);
assert.equal(status("question"), "unknown");
assert.equal(latest.externalId, status("question", "id"));
assert.equal(await send(), "idle");
assert.equal(calls, 1);
const update = (
  id,
  remote,
  state,
  externalId = latest.externalId,
  wamid = "wamid.fixture",
) => ({
  id,
  createTime: "2026-12-30T06:00:00Z",
  type: "whatsapp.message.updated",
  whatsappMessage: { id: remote, status: state, externalId, wamid },
});
await recv(B, update("wrong", "yc-1", "delivered"));
assert.equal(status("question"), "unknown");
await recv(A, update("sent", "yc-1", "sent"));
assert.equal(status("question"), "sent");
assert.equal(status("question", "remote_id"), "yc-1");
assert.equal(status("question", "wamid"), "wamid.fixture");
assert.equal(await send(), "idle");
assert.equal(calls, 1);
await recv(A, update("conflict", "other", "delivered"));
assert.equal(status("question"), "sent");
await recv(A, update("delivery", "yc-1", "delivered"));
await recv(A, update("delivery", "yc-1", "delivered"));
await recv(A, update("delayed", "yc-1", "sent"));
assert.equal(status("question"), "delivered");
assert.equal(calls, 1);
assert.equal(await send(), "idle");
await recv(A, update("read", "yc-1", "read"));
await recv(A, update("old-delivery", "yc-1", "delivered"));
await recv(A, update("late-fail", "yc-1", "failed"));
assert.equal(status("question"), "read");
assert.equal(
  sql(
    "select count(*) from agenty_bridge.status_events where delivery='late-fail' and matched is null",
  ),
  "1",
);
assert.equal(await send(), "idle");
assert.equal(calls, 1);
console.log(
  "PASS model retry, worker binding, 5 concurrent send claims, single ambiguous submission, tenant-bound YCloud ID and wamid reconciliation, conflict quarantine and monotonic delivery",
);
mode = "ok";
await recv(A, event(A, "pending", "Book a consultation"));
assert.equal(await draft(), "draft");
assert.match(status("pending", "response"), /can’t verify/);
assert.equal(status("pending", "reservation_id"), "");
assert.equal(await send(), "accepted");
assert.equal(status("pending"), "accepted");
assert.equal(await send(), "idle");
assert.equal(await send(), "idle");
assert.equal(status("pending"), "accepted");
await recv(
  A,
  update("early-read", "yc-2", "read", latest.externalId, "wamid.2"),
);
assert.equal(status("pending"), "read");
await recv(
  A,
  update("out-of-order", "yc-2", "sent", latest.externalId, "wamid.2"),
);
assert.equal(status("pending"), "read");
assert.equal(calls, 2);
console.log(
  "PASS accepted without delivery update, sent without resend, duplicate delivery, missing intermediate events, direct read, stale sent/delivered and conflicting failure",
);
slot = true;
await recv(A, event(A, "confirmed", "Confirm my appointment"));
assert.equal(await draft(), "draft");
assert.equal(status("confirmed", "reservation_id"), "fake-id");
assert.match(status("confirmed", "response"), /07:00:00/);
const claim = await store("take", { ...A, phase: "dispatch" });
assert.equal(claim.id, status("confirmed", "id"));
sql(
  "update agenty_bridge.outbox set deadline=now()-interval '1 minute' where mid='confirmed'",
);
assert.equal(await send(), "idle");
assert.equal(status("confirmed"), "unknown");
await recv(A, event(A, "stop", "STOP"));
await recv(A, event(A, "later"));
assert.equal(status("later"), "suppressed");
control(a, thread(A), "consent", true);
assert.equal(status("confirmed"), "unknown");
const alt = "+12025550136", third = "+12025550137";
for (const [number, id] of [[alt, "staff"], [third, "manual"]]) {
  await recv(A, event(A, id + "-start", "hi", number));
  control(a, thread(A, number), "consent");
  await recv(A, event(A, id, "question", number));
  assert.equal(await draft(), "draft");
  if (number === alt) {
    await recv(A, event(A, "mirror", "question", number, true));
  } else control(a, thread(A, number), "takeover");
  assert.equal(status(id), "suppressed");
  assert.equal(await send(), "idle");
}
assert.equal(status("mirror"), "suppressed");
assert.equal(calls, 2);
assert.equal(
  sql(
    scope(
      b,
      "select count(*) from public.agenty_delivery_status('" + thread(A) + "')",
    ),
  ),
  "0",
);
console.log(
  "PASS pending vs confirmed reservation, crash after claim, sticky STOP, echo and staff takeover cancel drafts, status scope",
);
