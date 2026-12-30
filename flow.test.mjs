import { test } from "node:test";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { allowed, firstSlot, openFixture } from "./inbox.mjs";
import { fixture } from "./fixture.mjs";
import assert from "node:assert/strict";
const other = "+12025550131";
async function deliver(app, id, text, opts = {}, fail = false, status = 200) {
  assert.equal(
    (await app.receive(await fixture(id, text, opts), fail)).status,
    status,
  );
}
function check(name, fn) {
  test(name, async () => {
    const dir = mkdtempSync("./state/test-");
    const old = process.cwd();
    process.chdir(dir);
    mkdirSync("state");
    const handles = new Set();
    function open(id = "alpha") {
      const db = openFixture(id);
      handles.add(db);
      const close = db.close;
      db.close = () => {
        handles.delete(db);
        close();
      };
      return db;
    }
    try {
      await fn(open);
    } finally {
      for (const db of handles) db.close();
      process.chdir(old);
      rmSync(dir, { recursive: true });
    }
  });
}
check(
  "Cannot cross tenant boundary even with shared message IDs and customer numbers",
  async (open) => {
    const a = open(), b = open("beta");
    assert.throws(() => open("../alpha"));
    await deliver(b, "a", "foreign", {}, false, 401);
    await deliver(a, "a", "altered", { tamper: true }, false, 401);
    assert.deepEqual(b.inbox(), []);
    assert.deepEqual(a.inbox(), []);
    await deliver(a, "a", "STOP");
    await deliver(b, "a", "CRM", { account: "beta" });
    assert.equal(a.step(), false);
    assert.equal(b.step(), true);
    assert.equal(b.inbox()[0].stopped, false);
    assert.match(b.inbox()[0].messages[1].content_text, /Systems integration/);
    assert.equal(a.inbox()[0].messages.length, 1);
  },
);
check(
  "Receipt and work survive restart, storage failure rolls back, redelivery creates one draft",
  async (open) => {
    let a = open();
    await deliver(a, "a", "WhatsApp", {}, true, 503);
    assert.deepEqual(a.inbox(), []);
    await Promise.all([
      deliver(a, "a", "WhatsApp"),
      deliver(a, "a", "WhatsApp"),
      deliver(a, "a", "WhatsApp", { event: "second" }),
    ]);
    a.close();
    a = open();
    assert.equal(a.inbox()[0].messages.length, 1);
    assert.throws(() => a.step(true));
    a.close();
    a = open();
    assert.ok(a.step());
    assert.equal(a.step(), false);
    assert.match(a.inbox()[0].messages[1].content_text, /WhatsApp AI/);
  },
);
check(
  "App echo cancels pending job, appears once as agent and never triggers draft",
  async (open) => {
    const a = open();
    await deliver(a, "a", "Book a consultation");
    for (let i = 0; i < 2; i++) {
      await deliver(a, "b", "Book a consultation", { echo: true });
    }
    assert.equal(a.step(), false);
    assert.deepEqual(a.inbox()[0].messages.map((m) => m.sender_type), [
      "customer",
      "agent",
    ]);
    assert.equal(a.inbox()[0].conversation.status, "pending");
  },
);
check(
  "Staff takeover and opt-out survive restart without reactivation",
  async (open) => {
    let a = open();
    await deliver(a, "a", "Human please");
    await deliver(a, "b", "Book a consultation");
    assert.equal(a.step(), false);
    assert.equal(a.inbox()[0].conversation.assigned_agent_id, "alpha-staff");
    await deliver(a, "c", "توقف", { customer: other });
    a.close();
    a = open();
    await deliver(a, "d", "START", { customer: other });
    assert.equal(a.step(), false);
    assert.equal(a.inbox()[1].stopped, true);
  },
);
check(
  "Booking requires an offer, confirmation and an available slot, retry cannot double book",
  async (open) => {
    const a = open(), confirm = "CONFIRM " + firstSlot;
    await deliver(a, "early", confirm);
    a.step();
    assert.equal(a.inbox()[0].booking, null);
    for (const [i, opts] of [{}, { customer: other }].entries()) {
      await deliver(a, "book" + i, "Book a consultation", opts);
      a.step();
      assert.equal(a.inbox()[i].booking, null);
    }
    await deliver(a, "yes", confirm);
    assert.throws(() => a.step(true));
    assert.equal(a.inbox()[0].booking, null);
    a.step();
    await deliver(a, "yes", confirm);
    await deliver(a, "late", confirm, { customer: other });
    a.step();
    assert.equal(a.inbox()[0].booking, firstSlot);
    assert.equal(a.inbox()[1].booking, null);
    assert.equal(a.step(), false);
  },
);
check(
  "Opt-out before queued confirmation prevents reservation",
  async (open) => {
    const a = open();
    await deliver(a, "book", "Book");
    a.step();
    await deliver(a, "ok", "CONFIRM " + firstSlot);
    await deliver(a, "no", "STOP");
    assert.equal(a.step(), false);
    assert.equal(a.inbox()[0].booking, null);
  },
);
check(
  "Qatar calendar boundaries, Arabic and French consultation information",
  async (open) => {
    for (const slot of [firstSlot, "2027-01-07 15:30"]) {
      assert.equal(
        allowed(slot),
        true,
      );
    }
    for (
      const slot of [
        "2027-01-01 10:00",
        "2027-01-08 10:00",
        "2027-01-09 10:00",
        "2027-01-03 16:00",
        "2027-01-03 09:30",
        "2027-01-03 12:15",
        "2027-04-01 11:30",
      ]
    ) assert.equal(allowed(slot), false);
    const a = open();
    await deliver(a, "a", "كم مدة الاستشارة؟");
    a.step();
    await deliver(a, "b", "Combien coûte la consultation ?");
    a.step();
    assert.match(a.inbox()[0].messages[1].content_text, /مجانية/);
    assert.match(a.inbox()[0].messages[3].content_text, /gratuite/);
  },
);
