// Candidate only. Same raw-body signature checks as staging agenty-inbound/ycloud.ts.
// Never pass unverified request fields to the store.
export type VerifiedInbound = {
  source: string;
  waba: string;
  phone: string;
  peer: string;
  delivery: string;
  mid: string;
  kind: "customer" | "handoff" | "stop" | "echo";
  body: string;
  customerAt?: string;
};
function classify(raw: string): VerifiedInbound["kind"] {
  const s = raw.normalize("NFKC").replace(/[\u064b-\u065f\u0640]/g, "")
    .toLowerCase();
  if (
    /\b(stop|unsubscribe|opt[ -]?out|do not contact|désabonner)\b|توقف|إلغاء الاشتراك|الغاء الاشتراك/
      .test(s)
  ) return "stop";
  return /\b(human|operator|complaint|agent please|person please|humain|cancel|reschedule)\b|موظف|شكوى|إلغاء/
      .test(s)
    ? "handoff"
    : "customer";
}
const maxBody = 1024 * 1024;
export async function rawBody(req: Request) {
  if (Number(req.headers.get("content-length")) > maxBody) return null;
  const reader = req.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > maxBody) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const body = new Uint8Array(size);
  let i = 0;
  for (const chunk of chunks) {
    body.set(chunk, i);
    i += chunk.length;
  }
  return body;
}
export type VerifiedStatus = {
  kind: "status";
  source: string;
  phone: string;
  waba: string;
  delivery: string;
  remote: string;
  external?: string;
  wamid?: string;
  outcome: string;
  providerAt?: string;
};
export type Provider = {
  waba: string;
  destination: string;
  signing: string;
  requireStatusBinding?: boolean;
};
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
  save: (e: VerifiedInbound | VerifiedStatus) => Promise<boolean>,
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
    if (e.type === "whatsapp.message.updated") {
      const m = e.whatsappMessage;
      const valid = (x: unknown) =>
        typeof x === "string" && x.length > 0 && x.length <= 512;
      if (
        !m || !valid(e.id) || !valid(m.id) || !valid(m.status) ||
        e.whatsappInboundMessage !== undefined ||
        (m.externalId !== undefined && !valid(m.externalId)) ||
        (m.wamid !== undefined && !valid(m.wamid))
      ) return code(400);
      if (
        (cfg.requireStatusBinding === true &&
          (m.wabaId !== cfg.waba || m.from !== cfg.destination)) ||
        (m.wabaId !== undefined && m.wabaId !== cfg.waba) ||
        (m.from !== undefined && m.from !== cfg.destination)
      ) return code(403);
      return code(
        await save({
            kind: "status",
            source: "ycloud",
            phone: cfg.destination,
            waba: cfg.waba,
            delivery: e.id,
            remote: m.id,
            external: m.externalId,
            wamid: m.wamid,
            outcome: m.status,
            providerAt: typeof e.createTime === "string" &&
                Number.isFinite(Date.parse(e.createTime))
              ? new Date(e.createTime).toISOString()
              : undefined,
          })
          ? 200
          : 503,
      );
    }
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
    const peer = echo ? m.to : m.from;
    if (typeof peer !== "string" || !/^\+[1-9]\d{6,14}$/.test(peer)) {
      return code(400);
    }
    const text = m.type === "text" && typeof m.text?.body === "string"
      ? m.text.body
      : null;
    if (text !== null && (text.length > 4096 || text.includes("\x00"))) {
      return code(400);
    }
    // Only a verified inbound message time can refresh the service window.
    // Exclude status updates, echoes, delivery time and signature time.
    const stampISO = m.sendTime;
    const validTime = typeof stampISO === "string" && stampISO.length <= 40 &&
      !stampISO.startsWith("0000-") && !stampISO.endsWith("-00:00") &&
      /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/
        .test(stampISO) &&
      Number.isFinite(Date.parse(stampISO)) &&
      new Date(stampISO.slice(0, 10) + "T00:00:00Z").toISOString().slice(
          0,
          10,
        ) === stampISO.slice(0, 10);
    const customerAt = !echo && validTime
      ? new Date(stampISO).toISOString()
      : undefined;
    const kind = echo ? "echo" : text === null ? "handoff" : classify(text);
    return code(
      await save({
          source: "ycloud",
          waba: cfg.waba,
          phone: cfg.destination,
          peer,
          delivery: e.id,
          mid: m.id,
          kind,
          customerAt,
          body: text ?? "[Unsupported content. Staff review required.]",
        })
        ? 200
        : 503,
    );
  } catch {
    return code(503);
  }
}
