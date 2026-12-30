import { ycloud } from "../supabase/functions/agenty-inbound/ycloud.ts";
import type { Receipt } from "../supabase/functions/agenty-inbound/handler.ts";
const cfg = {
  waba: "123",
  destination: "+12025550123",
  signing: "unsigned-fixture-material",
};
const now = 1800000000000;
const msg = {
  wabaId: cfg.waba,
  to: cfg.destination,
  id: "fixture-test",
  type: "text",
  text: { body: "أريد حجز موعد" },
};
const original = {
  id: "evt_in",
  type: "whatsapp.inbound_message.received",
  whatsappInboundMessage: msg,
};
const endpoint = "https://example.invalid/";
async function make(
  data: unknown = original,
  t = now,
  modified = false,
  extra = "",
) {
  const en = new TextEncoder();
  const body = JSON.stringify(data);
  const timestamp = Math.floor(t / 1000);
  const signer = await crypto.subtle.importKey(
    "raw",
    en.encode(cfg.signing),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign(
    "HMAC",
    signer,
    en.encode(timestamp + "." + body),
  );
  const hex = Array.from(
    new Uint8Array(mac),
    (v) => v.toString(16).padStart(2, "0"),
  ).join("");
  return new Request(endpoint, {
    method: "POST",
    body: body + (modified ? " " : ""),
    headers: { "ycloud-signature": "t=" + timestamp + ",s=" + hex + extra },
  });
}
function assert(cond: boolean) {
  if (!cond) throw Error("Fixture mismatch");
}
Deno.test("YCloud uses raw signed bytes; non-Latin text classified and discarded", async () => {
  const rows: Receipt[] = [];
  const save = async (xs: Receipt[]) => {
    rows.push(...xs);
    return true;
  };
  for (let i = 0; i < 2; i++) {
    assert((await ycloud(await make(), cfg, save, now)).status === 200);
  }
  assert(
    rows.length === 2 && rows[0].event_digest === rows[1].event_digest &&
      rows[0].category === "book",
  );
  assert(Object.keys(rows[0]).length === 2);
});
Deno.test("YCloud rejects altered bytes, multiple times, missing signatures and stale requests", async () => {
  for (
    const r of [
      await make(original, now, true),
      await make(original, now, false, ",t=1800000000"),
      new Request(endpoint, { method: "POST" }),
      await make(original, now - 301000),
      await make(original, now + 301000),
    ]
  ) {
    assert((await ycloud(r, cfg, async () => true, now)).status === 401);
  }
});
Deno.test("YCloud isolates both account and number; unsubscribed status events ignored", async () => {
  let writes = 0;
  const save = async () => {
    writes++;
    return true;
  };
  for (const patch of [{ to: "+12025550124" }, { wabaId: "999" }]) {
    assert(
      (await ycloud(
        await make({
          ...original,
          whatsappInboundMessage: { ...msg, ...patch },
        }),
        cfg,
        save,
        now,
      )).status === 403,
    );
  }
  assert(
    (await ycloud(
      await make({ ...original, type: "whatsapp.message.updated" }),
      cfg,
      save,
      now,
    )).status === 200,
  );
  assert(writes === 0);
});
Deno.test("YCloud storage unavailable returns retry status", async () => {
  assert(
    (await ycloud(await make(), cfg, async () => false, now)).status === 503,
  );
});
const echo = {
  id: "evt_echo",
  type: "whatsapp.smb.message.echoes",
  apiVersion: "v2",
  whatsappMessage: {
    ...msg,
    from: cfg.destination,
    to: "+12025550129",
    status: "sent",
  },
};
Deno.test("YCloud duplicate deliveries produce one receipt per event, identical booking text in staff echo never replies", async () => {
  const seen = new Map<string, string>();
  const record = async (rows: Receipt[]) => {
    for (const row of rows) {
      assert(
        Object.keys(row).length === 2 &&
          /^[a-f0-9]{64}$/.test(row.event_digest),
      );
      if (!seen.has(row.event_digest)) seen.set(row.event_digest, row.category);
    }
    return true;
  };
  const old = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = () => {
    calls++;
    throw Error("Unexpected outbound request");
  };
  try {
    for (const event of [echo, original, echo, original]) {
      const r = await ycloud(await make(event), cfg, record, now);
      assert(r.status === 200 && r.body === null);
    }
    assert(
      calls === 0 && seen.size === 2 &&
        [...seen.values()].join(",") === "app_echo,book",
    );
  } finally {
    globalThis.fetch = old;
  }
});
Deno.test("YCloud rejects unsigned, wrong signer, stale and modified echoes before storage", async () => {
  let writes = 0;
  const wrong = await make(echo);
  for (
    const req of [
      new Request(endpoint, { method: "POST", body: JSON.stringify(echo) }),
      await make(echo, now, true),
      await make(echo, now - 301000),
      wrong,
    ]
  ) {
    const res = await ycloud(
      req,
      req === wrong ? { ...cfg, signing: "mismatch-fixture" } : cfg,
      async () => {
        writes++;
        return true;
      },
      now,
    );
    assert(res.status === 401);
  }
  assert(writes === 0);
});
Deno.test("YCloud validates business origin and rejects crossed envelopes and absent delivery IDs", async () => {
  let writes = 0;
  for (
    const [event, status] of [
      [{ ...echo, id: "" }, 400],
      [{ ...original, id: null }, 400],
      [{ ...echo, whatsappInboundMessage: msg }, 400],
      [{ ...echo, type: original.type }, 400],
      [{
        ...echo,
        whatsappMessage: { ...echo.whatsappMessage, from: "+12025550124" },
      }, 403],
      [
        {
          ...echo,
          whatsappMessage: { ...echo.whatsappMessage, wabaId: "999" },
        },
        403,
      ],
      [{
        ...original,
        whatsappInboundMessage: { ...msg, from: cfg.destination },
      }, 403],
    ] as const
  ) {
    assert(
      (await ycloud(await make(event), cfg, async () => {
        writes++;
        return true;
      }, now)).status === status,
    );
  }
  assert(writes === 0);
});
Deno.test("YCloud waits for receipt persistence and signals failure before retry for either direction", async () => {
  for (const event of [echo, original]) {
    const entered = Promise.withResolvers<void>();
    const commit = Promise.withResolvers<boolean>();
    let done = false;
    const result = ycloud(await make(event), cfg, () => {
      entered.resolve();
      return commit.promise;
    }, now).then((r) => {
      done = true;
      return r;
    });
    await entered.promise;
    await Promise.resolve();
    assert(!done);
    commit.resolve(false);
    assert((await result).status === 503);
    assert(
      (await ycloud(await make(event), cfg, async () => true, now)).status ===
        200,
    );
  }
});
