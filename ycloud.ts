// Optional receive-only implementation for a YCloud endpoint, not credentials for their send API.
// https://docs.ycloud.com/en/api-reference/guides/api-fundamentals/implement-a-webhook-receiver
import { rawBody, type Store } from "./handler.ts";
import { bookingIntent } from "./booking.ts";
type Provider = { waba: string; destination: string; signing: string };
const encode = new TextEncoder();
function code(status: number) {
  return new Response(null, {
    status,
    headers: { "cache-control": "no-store" },
  });
}
export async function ycloud(
  req: Request,
  cfg: Provider,
  save: Store,
  now = Date.now(),
) {
  try {
    if (req.method !== "POST") return code(405);
    if (
      !/^\d+$/.test(cfg.waba) || !/^\+[1-9]\d{6,14}$/.test(cfg.destination) ||
      !cfg.signing
    ) return code(503);
    const header = req.headers.get("ycloud-signature") || "";
    if (header.length > 1024) return code(401);
    const parts = header.split(",").map((p) => p.trim());
    const times = parts.filter((p) => /^t=\d{10}$/.test(p));
    const tags = parts.filter((p) => /^s=[0-9A-Fa-f]{64}$/.test(p));
    if (
      times.length !== 1 || !tags.length || parts.length !== tags.length + 1
    ) return code(401);
    const stamp = times[0].slice(2);
    if (
      !Number.isFinite(now) ||
      Math.abs(Math.floor(now / 1000) - Number(stamp)) > 300
    ) return code(401);
    const body = await rawBody(req);
    if (!body) return code(413);
    const prefix = encode.encode(stamp + "."),
      payload = new Uint8Array(prefix.length + body.length);
    payload.set(prefix);
    payload.set(body, prefix.length);
    const signer = await crypto.subtle.importKey(
      "raw",
      encode.encode(cfg.signing),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["verify"],
    );
    const matches = await Promise.all(
      tags.map((tag) =>
        crypto.subtle.verify(
          "HMAC",
          signer,
          Uint8Array.from(tag.slice(2).match(/../g)!, (v) => parseInt(v, 16)),
          payload,
        )
      ),
    );
    if (!matches.some(Boolean)) return code(401);
    let e;
    try {
      e = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
    } catch {
      return code(400);
    }
    if (typeof e?.type !== "string") return code(400);
    const echo = e.type === "whatsapp.smb.message.echoes";
    if (!echo && e.type !== "whatsapp.inbound_message.received") {
      return code(200);
    }
    // Echoes originate on the business phone. Never use their text for intent.
    const m = echo ? e.whatsappMessage : e.whatsappInboundMessage;
    const unexpected = echo ? e.whatsappInboundMessage : e.whatsappMessage;
    if (
      unexpected !== undefined || !m ||
      [e.id, m.id].some((id) =>
        typeof id !== "string" || !id.trim() || id.length > 512
      )
    ) return code(400);
    if (
      m.wabaId !== cfg.waba || (echo ? m.from : m.to) !== cfg.destination ||
      (echo ? m.to : m.from) === cfg.destination
    ) return code(403);
    const category = echo
      ? "app_echo"
      : m.type === "text" && typeof m.text?.body === "string"
      ? bookingIntent(m.text.body.slice(0, 4096)).intent
      : "other";
    // One receipt per provider event. No message body, sender or plain ID stored.
    const digest = await crypto.subtle.digest(
      "SHA-256",
      encode.encode(
        JSON.stringify(["ycloud", cfg.waba, cfg.destination, e.id]),
      ),
    );
    const event_digest = Array.from(
      new Uint8Array(digest),
      (n) => n.toString(16).padStart(2, "0"),
    ).join("");
    return code(await save([{ event_digest, category }]) ? 200 : 503);
  } catch {
    return code(503);
  }
}
