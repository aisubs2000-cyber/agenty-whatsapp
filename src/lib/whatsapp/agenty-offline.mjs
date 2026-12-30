import { tick, webhook } from "./agenty-runtime.ts";
import {
  classifier,
  enqueue,
  reservations,
  unpublishedBookingLink,
} from "./agenty-candidates.ts";
import { publicAnswer } from "./agenty-knowledge.ts";
let checks = 0;
Deno.test("booking link is optional, origin-bound and unpublished", () => {
  const approvedOrigin = "https://calendar.invalid";
  eq(unpublishedBookingLink(), null);
  for (
    const url of [
      "http://calendar.invalid/slot",
      "https://wrong.invalid/slot",
      approvedOrigin + "/slot?data=sample",
      approvedOrigin + "/slot#part",
      "invalid",
    ]
  ) {
    eq(unpublishedBookingLink({ url, approvedOrigin }), null);
  }
  const url = approvedOrigin + "/slot";
  eq(unpublishedBookingLink({ url, approvedOrigin }), {
    url,
    published: false,
  });
});
function eq(x, y) {
  checks++;
  if (JSON.stringify(x) !== JSON.stringify(y)) {
    throw Error(
      "assertion " + checks + " expected " + JSON.stringify(y) + " got " +
        JSON.stringify(x),
    );
  }
}
const binding = {
  tenant: "sample",
  source: "ycloud",
  phone: "+12025550111",
  waba: "100",
};
const tenant = binding.tenant,
  peer = "+12025550135",
  businessKey = "10000000-0000-4000-8000-000000000001";
const scope = { tenant, thread: "mock-thread", businessKey };
const now = () => Date.now(),
  after = now() - 7200000,
  route = {
    ...binding,
    after,
    evidence: "synthetic",
    ingest: true,
    drafts: true,
    dispatch: true,
  };
const policy = { enabled: true, binding, read: async () => route, now };
const hand = { kind: "handoff" };
const ok = (topic = "whatsapp", finish_reason = "stop", extra = {}) => ({
  status: 200,
  body: {
    choices: [{
      finish_reason,
      message: {
        role: "assistant",
        content: JSON.stringify({ topic }),
        ...extra,
      },
    }],
  },
});
const ai = {
  enabled: true,
  model: "synthetic-model",
  minimize: () => "WhatsApp services",
  post: async () => ok(),
};
Deno.test("denied network, default gates and minimum OpenAI request", async () => {
  eq((await Deno.permissions.query({ name: "net" })).state, "denied");
  eq((await Deno.permissions.query({ name: "env" })).state, "denied");
  eq(await tick(), "disabled");
  eq((await webhook()(new Request("https://example.invalid"))).status, 503);
  eq(await classifier(binding).draft(scope, "test"), hand);
  eq(await reservations(binding).lookup(scope), { state: "unavailable" });
  eq(await enqueue(binding).send({}), { outcome: "rejected" });
  let wire, calls = 0;
  const draft = classifier(binding, {
    ...ai,
    post: async (url, body) => {
      calls++;
      wire = { url, body };
      return ok();
    },
  });
  eq(await draft.draft({ ...scope, tenant: "other" }, "fake"), hand);
  eq(
    await draft.draft(scope, "sample-name +12025550135 fake@example.invalid"),
    { kind: "answer", topic: "whatsapp" },
  );
  eq(calls, 1);
  eq(wire.url, "https://api.openai.com/v1/chat/completions");
  eq(Object.keys(wire.body).sort(), [
    "max_completion_tokens",
    "messages",
    "model",
    "response_format",
    "store",
  ]);
  eq(wire.body.store, false);
  eq(wire.body.response_format.json_schema.strict, true);
  eq(wire.body.messages[1], { role: "user", content: "WhatsApp services" });
  for (
    const token of [
      businessKey,
      peer,
      "sample-name",
      "fake@example.invalid",
      scope.thread,
    ]
  ) eq(JSON.stringify(wire).includes(token), false);
});
Deno.test("model failures and business rules hand off without arbitrary output", async () => {
  for (
    const result of [
      ok("whatsapp", "stop", { refusal: "no" }),
      ok("whatsapp", "length"),
      ok("whatsapp", "content_filter"),
      ok("whatsapp", "tool_calls"),
      ok("whatsapp", "stop", { content: "arbitrary text" }),
      ok("whatsapp", "stop", {
        content: '{"topic":"whatsapp","reply":"made up"}',
      }),
      ok("unexpected"),
      ok("__proto__"),
      ok("constructor"),
      ok(null),
      ok(["whatsapp"]),
      ok("handoff"),
      { status: 200, body: { ...ok().body, status: "incomplete" } },
      { status: 200, body: { ...ok().body, error: {} } },
      { status: 429, body: ok().body },
      { status: 500, body: {} },
      { status: 200, body: { choices: [] } },
      null,
    ]
  ) {
    eq(
      await classifier(binding, {
        ...ai,
        post: async () => {
          if (!result) throw Error();
          return result;
        },
      }).draft(scope, "test"),
      hand,
    );
  }
  for (
    const value of [
      null,
      "human please",
      "STOP",
      "fake@example.invalid",
      "123456",
      "https://example.invalid",
      "توقف",
    ]
  ) {
    eq(
      await classifier(binding, { ...ai, minimize: () => value }).draft(
        scope,
        "sample",
      ),
      hand,
    );
  }
  eq(
    await classifier(binding, { ...ai, post: async () => ok("booking") }).draft(
      scope,
      "sample",
    ),
    { kind: "booking" },
  );
});
const start = new Date(now() + 86400000).toISOString();
const ev = {
  ...scope,
  verified: true,
  calendar: "fixture",
  reservationId: "fake-event",
  state: "confirmed",
  checkedAt: now(),
  start,
};
const calendar = {
  enabled: true,
  calendar: "fixture",
  now,
  lookup: async () => ev,
};
Deno.test("read-only reservation evidence must match every binding", async () => {
  eq((await reservations(binding, calendar).lookup(scope)).state, "confirmed");
  for (
    const patch of [
      { tenant: "other" },
      { thread: "other" },
      { businessKey: "other" },
      { calendar: "other" },
      { reservationId: "" },
      { state: "cancelled" },
      { verified: false },
      { start: "bad" },
      { start: new Date(0).toISOString() },
      { checkedAt: now() - 40000 },
      { checkedAt: now() + 60000 },
    ]
  ) {
    eq(
      (await reservations(binding, {
        ...calendar,
        lookup: async () => ({ ...ev, ...patch }),
      }).lookup(scope)).state,
      "pending",
    );
  }
});
const signing = "public-test-material", enc = new TextEncoder();
async function signed(data, delta = 0, corrupt = false) {
  const t = Math.floor(now() / 1000) + delta, raw = JSON.stringify(data);
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(signing),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const tag = Array.from(
    new Uint8Array(
      await crypto.subtle.sign("HMAC", key, enc.encode(t + "." + raw)),
    ),
    (x) => x.toString(16).padStart(2, "0"),
  ).join("");
  return new Request("https://example.invalid", {
    method: "POST",
    body: raw + (corrupt ? " " : ""),
    headers: { "ycloud-signature": "t=" + t + ",s=" + tag },
  });
}
Deno.test("signed ingress, strict global status routing, replay and suppression", async () => {
  let saved = [], seen = new Set();
  const store = async (op, v) => {
    if (seen.has(v.delivery)) return "duplicate";
    seen.add(v.delivery);
    saved.push({ ...v, op });
    return "held";
  };
  const config = { ...policy, inbox: store, status: store, signing };
  const h = webhook(config);
  const msg = {
    from: peer,
    to: binding.phone,
    wabaId: binding.waba,
    type: "text",
    id: "m",
    text: { body: "test" },
    sendTime: new Date(now() - 5000).toISOString(),
  };
  const inbound = {
    id: "in",
    type: "whatsapp.inbound_message.received",
    whatsappInboundMessage: msg,
  };
  eq((await h(await signed(inbound, -7200))).status, 401);
  eq((await h(await signed(inbound, 0, true))).status, 401);
  eq(
    (await h(
      await signed({
        ...inbound,
        whatsappInboundMessage: { ...msg, wabaId: "200" },
      }),
    )).status,
    403,
  );
  eq(
    (await h(
      await signed({
        id: "h",
        type: "whatsapp.smb.history",
        whatsappInboundMessage: msg,
      }),
    )).status,
    200,
  );
  eq(saved.length, 0);
  eq(
    (await webhook({
      ...config,
      inbox: async () => {
        throw Error();
      },
    })(await signed(inbound))).status,
    503,
  );
  for (let i = 0; i < 2; i++) eq((await h(await signed(inbound))).status, 200);
  eq(saved.length, 1);
  eq(saved[0].customerAt, msg.sendTime);
  const status = {
    id: "s",
    type: "whatsapp.message.updated",
    whatsappMessage: {
      id: "provider-id",
      externalId: businessKey,
      wamid: "w",
      status: "sent",
    },
  };
  for (
    const patch of [{}, { from: binding.phone }, { wabaId: binding.waba }, {
      from: peer,
      wabaId: binding.waba,
    }]
  ) {
    eq(
      (await h(
        await signed({
          ...status,
          whatsappMessage: { ...status.whatsappMessage, ...patch },
        }),
      )).status,
      403,
    );
  }
  eq(
    (await h(
      await signed({
        ...status,
        whatsappMessage: {
          ...status.whatsappMessage,
          from: binding.phone,
          wabaId: binding.waba,
        },
      }),
    )).status,
    200,
  );
  eq(saved[1].op, "reconcile");
  eq(saved[1].external, businessKey);
  eq(saved[1].outcome, "sent");
  await webhook({ ...config, read: async () => ({ ...route, evidence: "" }) })(
    await signed({
      ...inbound,
      id: "stop",
      whatsappInboundMessage: { ...msg, text: { body: "STOP" } },
    }),
  );
  eq(saved[2].kind, "stop");
  eq(saved[2].customerAt, undefined);
  await h(
    await signed({
      id: "echo",
      type: "whatsapp.smb.message.echoes",
      whatsappMessage: { ...msg, from: binding.phone, to: peer },
    }),
  );
  eq(saved[3].kind, "echo");
  eq(saved[3].customerAt, undefined);
});
const task = {
  id: businessKey,
  thread: scope.thread,
  lease: "lease",
  tenant,
  peer,
  input: "test",
  response: publicAnswer("whatsapp"),
  expires: now() + 600000,
  reservation: null,
};
const receipt = {
  status: 200,
  body: {
    id: "provider-id",
    from: binding.phone,
    to: peer,
    wabaId: binding.waba,
    status: "accepted",
    wamid: "w",
  },
};
function fixture(patch = {}, overrides = {}) {
  let calls = [], finished = [], taken = false;
  const p = {
    ...policy,
    phase: "dispatch",
    ai,
    calendar,
    storage: async (op, v) => {
      if (op === "take") {
        if (taken) return null;
        taken = true;
        return { ...task, ...patch };
      }
      if (op === "finish") {
        finished.push(v);
        return v.state;
      }
      throw Error();
    },
    sender: {
      enabled: true,
      check: async () => true,
      post: async (url, body) => {
        calls.push({ url, body });
        return receipt;
      },
    },
    ...overrides,
  };
  return { p, calls, finished };
}
Deno.test("worker gates, dispatch expiry and final authorization", async () => {
  for (
    const patch of [
      { tenant: "other" },
      { phone: peer },
      { waba: "999" },
      { ingest: false },
      { drafts: false },
      { dispatch: false },
      { after: null },
      { after: now() + 30000 },
      { evidence: "" },
    ]
  ) {
    const f = fixture({}, { read: async () => ({ ...route, ...patch }) });
    eq(await tick(f.p), "disabled");
    eq(f.calls.length, 0);
  }
  for (
    const changed of [{ evidence: "revoked" }, { after: after + 1 }, {
      dispatch: false,
    }]
  ) {
    let n = 0;
    const f = fixture({}, {
      read: async () => ++n === 1 ? route : { ...route, ...changed },
    });
    eq(await tick(f.p), "rejected");
    eq(f.calls.length, 0);
  }
  const expired = fixture({ expires: now() - 1 });
  eq(await tick(expired.p), "window_expired");
  eq(expired.calls.length, 0);
  const late = fixture();
  let time = now();
  late.p.now = () => time;
  late.p.sender.check = async () => {
    time = task.expires;
    return true;
  };
  eq(await tick(late.p), "rejected");
  eq(late.calls.length, 0);
  const hold = fixture();
  hold.p.sender.check = async () => false;
  eq(await tick(hold.p), "rejected");
  eq(hold.calls.length, 0);
  const invalid = fixture({ response: "Unsupported answer" });
  eq(await tick(invalid.p), "rejected");
  eq(invalid.calls.length, 0);
  const lost = fixture({
    reservation: "fake-event",
    response: "Your reservation is confirmed for " + start + ".",
  }, { calendar: { ...calendar, lookup: async () => null } });
  eq(await tick(lost.p), "rejected");
  eq(lost.calls.length, 0);
});
Deno.test("one submission, accepted is not delivery, uncertainty never auto-resubmitted", async () => {
  const f = fixture();
  eq(await tick(f.p), "accepted");
  eq(f.finished[0].remote, "provider-id");
  eq(f.finished[0].wamid, "w");
  eq(f.calls, [{
    url: "https://api.ycloud.com/v2/whatsapp/messages",
    body: {
      from: binding.phone,
      to: peer,
      type: "text",
      text: { body: task.response },
      externalId: businessKey,
    },
  }]);
  eq(await tick(f.p), "idle");
  eq(f.calls.length, 1);
  for (
    const result of [
      null,
      { status: 503, body: {} },
      { status: 429, body: {} },
      { status: 200, body: {} },
      ...Object.entries({
        to: binding.phone,
        from: peer,
        wabaId: "200",
        externalId: "other",
        status: "failed",
        id: "",
      }).map(([k, v]) => ({ status: 200, body: { ...receipt.body, [k]: v } })),
    ]
  ) {
    const g = fixture();
    let n = 0;
    g.p.sender.post = async () => {
      n++;
      if (!result) throw Error("timeout");
      return result;
    };
    eq(await tick(g.p), "unknown");
    eq(await tick(g.p), "idle");
    eq(n, 1);
  }
});
Deno.test("draft through worker uses approved public answer or evidence or staff", async () => {
  const plain = fixture({}, { phase: "draft" });
  eq(await tick(plain.p), "draft");
  eq(plain.finished[0].response, publicAnswer("whatsapp"));
  const fail = fixture({}, {
    phase: "draft",
    ai: { ...ai, post: async () => ok("invalid") },
  });
  eq(await tick(fail.p), "handoff");
  eq(fail.finished[0].response, undefined);
  const yes = fixture({}, {
    phase: "draft",
    ai: { ...ai, post: async () => ok("booking") },
  });
  eq(await tick(yes.p), "draft");
  eq(yes.finished[0].reservation, ev.reservationId);
  const no = fixture({}, {
    phase: "draft",
    calendar: undefined,
    ai: { ...ai, post: async () => ok("booking") },
  });
  eq(await tick(no.p), "draft");
  eq(no.finished[0].reservation, undefined);
  eq(no.finished[0].response.includes("is confirmed"), false);
  eq(
    no.finished[0].response,
    "I can’t access the calendar. A team member can help you check availability for a free 30-minute consultation.",
  );
  for (
    const [idx, lookup] of [
      async () => null,
      async () => ({ ...ev, start: "invalid" }),
      async () => ({ ...ev, state: "pending" }),
      async () => {
        throw Error("calendar unavailable");
      },
    ].entries()
  ) {
    const x = fixture({}, {
      phase: "draft",
      ai: { ...ai, post: async () => ok("booking") },
      calendar: { ...calendar, lookup },
    });
    eq(await tick(x.p), "draft");
    eq(x.finished[0].reservation, undefined);
    eq(
      x.finished[0].response,
      idx === 3
        ? "I can’t access the calendar. A team member can help you check availability for a free 30-minute consultation."
        : "I can’t verify a reservation. A team member can help you request a free 30-minute consultation.",
    );
    eq(x.calls.length, 0);
  }
  console.log("Total assertions in ordered suite:", checks);
});
