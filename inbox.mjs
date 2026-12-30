// Synthetic staging only. No network clients, environment access or arbitrary tenant paths.
import { DatabaseSync } from "node:sqlite";
import { ycloud } from "../staging/supabase/functions/agenty-inbound/ycloud.ts";
import { normalizeConversation } from "../src/lib/inbox/conversations.ts";
import { applyRealtimeInsert } from "../src/lib/inbox/optimistic-messages.ts";
import { bookingIntent, consultation } from "../src/lib/ai/agenty.ts";
import { agentyFacts } from "../src/lib/ai/agenty-facts.ts";
import { draftOnly } from "../src/lib/ai/agenty-policy.ts";
const accounts = new Map([["alpha", "+12025550101"], ["beta", "+12025550102"]]);
const clock = Date.parse("2027-01-03T06:00:00+03:00");
export const firstSlot = "2027-01-03 10:00";
export function allowed(slot) {
  if (!/^\d{4}-\d\d-\d\d 1[0-5]:(00|30)$/.test(slot)) return false;
  const t = Date.parse(slot.replace(" ", "T") + "+03:00");
  return t >= clock + 4 * 3600000 && t <= clock + 60 * 86400000 &&
    new Date(t).getUTCDay() <= 4 &&
    new Date(t).toISOString().slice(0, 10) === slot.slice(0, 10);
}
function mockAI(text) {
  const match = [
    [/whatsapp/i, "WhatsApp AI"],
    [/invoices?|automation/i, "Business automation"],
    [/reception|calls/i, "Receptionist AI"],
    [/integrat|CRM/i, "Systems integration"],
    [/visibility|AEO/i, "AI search visibility"],
    [/custom/i, "Custom AI development"],
    [/training|workshop/i, "AI enablement"],
  ].find(([re]) => re.test(text));
  if (!match) {
    return "Agenty helps teams with AI agents, business automation, systems integration and AI enablement. Which workflow takes the most time?";
  }
  const service = agentyFacts.split("\n").find((l) =>
    l.startsWith("* " + match[1])
  );
  return service.slice(2).split(". ").slice(0, 3).join(". ") + ".";
}
export function openFixture(account) {
  if (!accounts.has(account) || !draftOnly()) {
    throw Error("Unknown fixture or unsafe policy");
  }
  const destination = accounts.get(account);
  const cfg = {
    destination,
    waba: destination.slice(1),
    signing: "offline-only-" + account,
  };
  const db = new DatabaseSync("./state/" + account + ".sqlite");
  db.exec(`
 PRAGMA foreign_keys=ON;
 PRAGMA journal_mode=WAL;
 PRAGMA synchronous=FULL;
 PRAGMA busy_timeout=2500;
 CREATE TABLE IF NOT EXISTS contacts(id TEXT PRIMARY KEY,staff INTEGER DEFAULT 0,stopped INTEGER DEFAULT 0,offered TEXT);
 CREATE TABLE IF NOT EXISTS deliveries(id TEXT PRIMARY KEY,mid TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS messages(seq INTEGER PRIMARY KEY,mid TEXT UNIQUE,contact TEXT REFERENCES contacts(id),sender TEXT,body TEXT,queued INTEGER);
 CREATE TABLE IF NOT EXISTS calendar(slot TEXT PRIMARY KEY,contact TEXT UNIQUE REFERENCES contacts(id));
 `);
  const run = (s, ...a) => db.prepare(s).run(...a);
  const get = (s, ...a) => db.prepare(s).get(...a);
  const all = (s, ...a) => db.prepare(s).all(...a);
  const tx = (fn) => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const r = fn();
      db.exec("COMMIT");
      return r;
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  };
  const contact = (id) => get("SELECT * FROM contacts WHERE id=?", id);
  async function receive(req, fail = false) {
    const copy = req.clone();
    return await ycloud(req, cfg, async ([receipt]) => {
      // Only invoked after real signature, timestamp, account and direction validation.
      const e = await copy.json();
      const echo = receipt.category === "app_echo";
      const m = echo ? e.whatsappMessage : e.whatsappInboundMessage;
      const peer = echo ? m.to : m.from;
      if (
        !/^\+120255501[3-9]\d$/.test(peer) || m.type !== "text" ||
        typeof m.text?.body !== "string" || m.text.body.length > 4096
      ) return false;
      const text = m.text.body, mid = (echo ? "app:" : "in:") + m.id;
      return tx(() => {
        if (
          !run(
            "INSERT OR IGNORE INTO deliveries VALUES (?,?)",
            receipt.event_digest,
            mid,
          ).changes
        ) return true;
        run("INSERT OR IGNORE INTO contacts(id) VALUES (?)", peer);
        if (
          !run(
            "INSERT OR IGNORE INTO messages(mid,contact,sender,body,queued) VALUES (?,?,?,?,0)",
            mid,
            peer,
            echo ? "agent" : "customer",
            text,
          ).changes
        ) return true;
        if (fail) throw Error("Synthetic commit failure");
        const stop = !echo &&
          /\b(stop|unsubscribe|opt[ -]?out|do not contact|désabonner)\b|توقف|إلغاء الاشتراك/iu
            .test(text.normalize("NFKC"));
        if (stop || echo || bookingIntent(text).intent === "handoff") {
          run(
            "UPDATE contacts SET staff=1, stopped=max(stopped,?), offered=NULL WHERE id=?",
            Number(stop),
            peer,
          );
          run("UPDATE messages SET queued=0 WHERE contact=?", peer);
        } else if (!contact(peer).staff && !contact(peer).stopped) {
          run("UPDATE messages SET queued=1 WHERE mid=?", mid);
        }
        return true;
      });
    }, clock);
  }
  // Explicit local worker, disconnected from the webhook acknowledgement.
  function step(fail = false) {
    return tx(() => {
      const row = get(
        "SELECT * FROM messages WHERE queued=1 ORDER BY seq LIMIT 1",
      );
      if (!row) return false;
      const peer = row.contact, c = contact(peer);
      run("UPDATE messages SET queued=0 WHERE seq=?", row.seq);
      if (c.stopped || c.staff || row.sender !== "customer") return true;
      const text = row.body.trim(), kind = bookingIntent(text);
      let draft;
      if (/^confirm\b/i.test(text)) {
        const slot = text.slice(8);
        if (!allowed(slot) || slot !== c.offered) {
          draft = "Choose an offered time before confirming.";
        } else {
          const ok =
            run("INSERT OR IGNORE INTO calendar VALUES(?,?)", slot, peer)
              .changes;
          run("UPDATE contacts SET offered=NULL WHERE id=?", peer);
          draft = ok
            ? "Simulated Google Meet confirmed for " + slot +
              " Qatar time, 30 minutes. No invitation sent."
            : "Time unavailable or already booked. Ask for help.";
        }
      } else if (kind.intent === "book") {
        const slot = [firstSlot, "2027-01-03 10:30", "2027-01-03 15:30"].find(
          (s) => allowed(s) && !get("SELECT 1 FROM calendar WHERE slot=?", s),
        );
        run("UPDATE contacts SET offered=? WHERE id=?", slot ?? null, peer);
        draft = slot
          ? "Free 30-minute Google Meet, Qatar time. To simulate booking, type CONFIRM " +
            slot
          : "No sample times available. Please request a person.";
      } else draft = consultation(text, undefined)?.text || mockAI(text);
      if (fail) throw Error("Synthetic worker interruption");
      run(
        "INSERT INTO messages(mid,contact,sender,body,queued) VALUES(?,?,'bot',?,0)",
        "draft:" + row.seq,
        peer,
        draft,
      );
      return true;
    });
  }
  function inbox() {
    return all("SELECT * FROM contacts ORDER BY id").map((c) => {
      const id = account + "/" + c.id;
      const rows = all(
        "SELECT * FROM messages WHERE contact=? ORDER BY seq",
        c.id,
      );
      const messages = rows.reduce((prev, r) =>
        applyRealtimeInsert(prev, {
          id: account + "-" + r.seq,
          conversation_id: id,
          sender_type: r.sender,
          content_type: "text",
          content_text: r.body,
          status: r.sender === "bot" ? "sending" : "delivered",
          created_at: new Date(clock + Number(r.seq)).toISOString(),
          draft: r.sender === "bot",
        }), []);
      const conversation = normalizeConversation({
        id,
        user_id: account,
        contact_id: c.id,
        status: c.staff ? "pending" : "open",
        assigned_agent_id: c.staff ? account + "-staff" : undefined,
        ai_autoreply_disabled: true,
        unread_count: rows.filter((r) => r.sender === "customer").length,
        created_at: messages[0].created_at,
        updated_at: messages.at(-1).created_at,
        last_message_text: messages.at(-1).content_text,
      });
      return {
        conversation,
        messages,
        stopped: !!c.stopped,
        booking: get("SELECT slot FROM calendar WHERE contact=?", c.id)?.slot ??
          null,
      };
    });
  }
  return { receive, step, inbox, close: () => db.close() };
}
