import { lookupUnavailable, noEvidence } from "./agenty-transport.ts";
import {
  type Binding,
  callback,
  runOne,
  type Store,
  ycloudCandidate,
} from "./agenty-transport.ts";
import {
  classifier,
  enqueue,
  reservations,
  type Scope,
} from "./agenty-candidates.ts";
import { publicAnswer, type Service, services } from "./agenty-knowledge.ts";

// Trusted server-side policy snapshot only. No configuration comes from request parameters.
export type Route = Binding & {
  after: number;
  evidence: string;
  ingest: boolean;
  drafts: boolean;
  dispatch: boolean;
};
type Policy = {
  binding: Binding;
  read: () => Promise<Route | null>;
  now: () => number;
};
const match = (a: Binding, b: Binding) =>
  a.source === "ycloud" && a.source === b.source && a.phone === b.phone &&
  a.waba === b.waba && a.tenant === b.tenant && !!a.tenant;
async function current(p: Policy) {
  const r = await p.read(), now = p.now();
  if (
    !r || !match(r, p.binding) || r.ingest !== true ||
    !Number.isSafeInteger(now) || !Number.isSafeInteger(r.after) ||
    r.after <= 0 || r.after >= now || typeof r.evidence !== "string" ||
    !r.evidence.trim()
  ) return null;
  return { ...r };
}
export function webhook(
  p?: Policy & {
    enabled: boolean;
    signing: string;
    inbox: Store;
    status: Store;
  },
) {
  return async (req: Request) => {
    const off = () => new Response(null, { status: 503 });
    if (p?.enabled !== true || !p.signing) return off();
    try {
      // A missing cutoff still permits durable STOP and status ingestion, never a new window.
      const r = await p.read();
      if (!r || !match(r, p.binding) || r.ingest !== true) return off();
      const after =
        Number.isSafeInteger(r.after) && r.after > 0 && r.after < p.now() &&
          typeof r.evidence === "string" && r.evidence.trim()
          ? r.after
          : 0;
      const provider = ycloudCandidate({
        signing: p.signing,
        destination: r.phone,
        waba: r.waba,
        onboardedAtMs: after,
        requireStatusBinding: true,
      }, p.now);
      return await callback({
        enabled: true,
        binding: p.binding,
        provider,
        inbox: p.inbox,
        status: p.status,
      })(req);
    } catch {
      return off();
    }
  };
}

export type Claim = Scope & {
  lease: string;
  peer: string;
  expires: number;
  response: string;
  reservation: string | null;
};
export type Tick = Policy & {
  enabled: boolean;
  storage: Store;
  phase: "draft" | "dispatch";
  ai?: Parameters<typeof classifier>[1];
  calendar?: Omit<NonNullable<Parameters<typeof reservations>[1]>, "now">;
  sender?: {
    enabled: boolean;
    post: NonNullable<Parameters<typeof enqueue>[1]>["post"];
    // Re-read the row and all suppression, binding and lease predicates in one DB statement.
    check: (claim: Claim, r: Route) => Promise<boolean>;
  };
};
export async function tick(p?: Tick) {
  if (p?.enabled !== true || !["draft", "dispatch"].includes(p.phase)) {
    return "disabled";
  }
  const r = await current(p);
  if (!r || r.drafts !== true) return "disabled";
  const b = { ...p.binding };
  const calendar = reservations(b, p.calendar && { ...p.calendar, now: p.now });
  if (p.phase === "draft") {
    if (p.ai?.enabled !== true) return "disabled";
    return runOne({
      binding: b,
      storage: p.storage,
      drafts: true,
      ai: classifier(b, p.ai),
      calendar,
    }, "draft");
  }
  const sender = p.sender;
  if (!r.dispatch || r.dispatch !== true || sender?.enabled !== true) {
    return "disabled";
  }
  let claim: Claim | undefined;
  const storage: Store = async (op, x) => {
    const result = await p.storage(op, x);
    if (op === "take" && result) {
      const j = result as Record<string, unknown>;
      if (j.tenant !== b.tenant || !j.thread || !j.lease || !j.id) {
        throw Error("Invalid lease");
      }
      claim = {
        tenant: b.tenant,
        thread: String(j.thread),
        businessKey: String(j.id),
        lease: String(j.lease),
        peer: String(j.peer),
        expires: Number(j.expires),
        response: String(j.response),
        reservation: j.reservation == null ? null : String(j.reservation),
      };
    }
    return result;
  };
  const delivery = enqueue(b, {
    enabled: true,
    post: sender.post,
    now: p.now,
    async authorize(x) {
      const j = claim;
      if (
        !j || x.externalId !== j.businessKey || x.to !== j.peer ||
        x.text !== j.response || x.expires !== j.expires
      ) return false;
      if (j.reservation) {
        const e = await calendar.lookup({
          tenant: b.tenant,
          thread: j.thread,
          businessKey: j.businessKey,
        });
        if (
          e.state !== "confirmed" || e.reservationId !== j.reservation ||
          x.text !== "Your reservation is confirmed for " + e.start + "."
        ) return false;
      } else if (
        !Object.keys(services).some((k) =>
          publicAnswer(k as Service) === x.text
        ) &&
        x.text !==
          noEvidence &&
        x.text !== lookupUnavailable
      ) return false;
      const f = await current(p);
      return !!f && f.drafts === true && f.dispatch === true &&
        f.after === r.after && f.evidence === r.evidence &&
        await sender.check(j, f) === true;
    },
  });
  return runOne(
    { binding: b, storage, drafts: true, dispatch: true, delivery },
    "dispatch",
  );
}
