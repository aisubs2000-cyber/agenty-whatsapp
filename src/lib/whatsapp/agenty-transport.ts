import { publicAnswer, type Service } from "./agenty-knowledge.ts";
// Server-only dependency injection. No default provider, network client, schedule or secret.
import {
  type Provider,
  type VerifiedInbound,
  type VerifiedStatus,
  ycloud,
} from "./agenty-receiver.ts";
export type Binding = {
  tenant: string;
  source: string;
  waba: string;
  phone: string;
};
type DBOp = "receive" | "take" | "finish" | "reconcile";
export type Store = (
  op: DBOp,
  input: Record<string, unknown>,
) => Promise<unknown>;
type Query = (
  sql: string,
  values: [string],
) => Promise<{ rows: { result: unknown }[] }>;
export function postgres(query: Query): Store {
  return async (op, input) => {
    if (!["receive", "take", "finish", "reconcile"].includes(op)) {
      throw Error("Unrecognized operation");
    }
    // Autocommit or awaited transaction commit is required before accepting a webhook.
    const r = await query(
      "select agenty_bridge." + op + "($1::jsonb) as result",
      [JSON.stringify(input)],
    );
    if (r.rows.length !== 1) throw Error("Unexpected result");
    return r.rows[0].result;
  };
}
type Verified = VerifiedInbound | VerifiedStatus;
export interface Receiver {
  source: string;
  verify(
    request: Request,
    accept: (event: Verified) => Promise<boolean>,
  ): Promise<Response>;
}
export function ycloudCandidate(
  cfg: Provider & { onboardedAtMs: number },
  clock = Date.now,
): Receiver {
  return {
    source: "ycloud",
    verify: (req, save) =>
      ycloud(req, cfg, (event) => {
        if (event.kind === "status" || event.kind === "echo") {
          return save(event);
        }
        // Trusted route metadata only. Preserve STOP and takeover even when time is unknown.
        const ok = Number.isSafeInteger(cfg.onboardedAtMs) &&
          cfg.onboardedAtMs > 0 &&
          event.customerAt && Date.parse(event.customerAt) > cfg.onboardedAtMs;
        return save(ok ? event : { ...event, customerAt: undefined });
      }, clock()),
  };
}
export function callback(
  opts?: {
    enabled: boolean;
    binding: Binding;
    provider: Receiver;
    inbox: Store;
    status: Store;
  },
) {
  return async (request: Request) => {
    if (
      opts?.enabled !== true || opts.binding.source !== opts.provider.source
    ) return new Response(null, { status: 503 });
    const { binding, provider } = opts;
    try {
      return await provider.verify(request, async (event) => {
        if (
          event.source !== binding.source || event.waba !== binding.waba ||
          event.phone !== binding.phone
        ) return false;
        const input = { ...event, ...binding };
        const result = event.kind === "status"
          ? await opts.status("reconcile", input)
          : await opts.inbox("receive", input);
        return typeof result === "string" && result.length > 0;
      });
    } catch {
      return new Response(null, { status: 503 });
    }
  };
}
export function serviceOpen(expires: number, now: number) {
  return Number.isSafeInteger(expires) && Number.isSafeInteger(now) &&
    now < expires;
}
type Task = {
  expires: number;
  id: string;
  tenant: string;
  thread: string;
  lease: string;
  peer: string;
  input: string;
  response: string;
};
type Context = { tenant: string; thread: string; businessKey: string };
export interface OpenAIAdapter {
  draft(
    ctx: Context,
    input: string,
  ): Promise<
    { kind: "answer"; topic: Service } | {
      kind: "booking";
    } | { kind: "handoff" }
  >;
}
export const noEvidence =
  "I can’t verify a reservation. A team member can help you request a free 30-minute consultation.";
export const lookupUnavailable =
  "I can’t access the calendar. A team member can help you check availability for a free 30-minute consultation.";
export interface CalendarAdapter {
  // Read-only lookup. No automatic creation on a retry or on an AI assertion.
  lookup(
    ctx: Context,
  ): Promise<
    { state: "confirmed"; reservationId: string; start: string } | {
      state: "pending" | "unavailable";
    }
  >;
}
export interface DeliveryAdapter {
  binding: Binding;
  send(input: {
    expires: number;
    to: string;
    externalId: string;
    text: string;
  }): Promise<
    { outcome: "accepted"; remote: string; wamid?: string } | {
      outcome: "rejected" | "unknown";
    }
  >;
}
type Worker = {
  binding: Binding;
  storage: Store;
  drafts?: boolean;
  dispatch?: boolean;
  ai?: OpenAIAdapter;
  calendar?: CalendarAdapter;
  delivery?: DeliveryAdapter;
};
export async function runOne(w: Worker, phase: "draft" | "dispatch") {
  const b = w.binding;
  if (w.drafts !== true || !b.tenant || !b.source || !b.phone || !b.waba) {
    return "disabled";
  }
  if (
    phase === "dispatch" &&
    (w.dispatch !== true || !w.delivery ||
      w.delivery.binding.tenant !== b.tenant ||
      w.delivery.binding.source !== b.source ||
      w.delivery.binding.phone !== b.phone ||
      w.delivery.binding.waba !== b.waba)
  ) return "disabled";
  if (phase === "draft" && !w.ai) return "disabled";
  const task = await w.storage("take", { ...b, phase }) as Task | null;
  if (!task) return "idle";
  if (task.tenant !== b.tenant || !task.id || !task.lease) {
    throw Error("Claim mismatch");
  }
  const ctx = {
    tenant: task.tenant,
    thread: task.thread,
    businessKey: task.id,
  };
  const finish = (state: string, values: Record<string, unknown> = {}) =>
    w.storage("finish", {
      tenant: b.tenant,
      id: task.id,
      lease: task.lease,
      state,
      ...values,
    });
  if (phase === "dispatch") {
    // take() commits the sending state before I/O. Never retry a thrown or ambiguous submission.
    // A slow claim can return after eligibility expires. Never fall back to a template.
    if (!serviceOpen(task.expires, Date.now())) return finish("window_expired");
    let result;
    try {
      result = await w.delivery!.send({
        to: task.peer,
        expires: task.expires,
        externalId: task.id,
        text: task.response,
      });
    } catch {
      return finish("unknown");
    }
    if (result.outcome === "accepted" && result.remote) {
      return finish("accepted", { remote: result.remote, wamid: result.wamid });
    }
    return finish(result.outcome === "rejected" ? "rejected" : "unknown");
  }
  let response: string, reservation: string | undefined;
  try {
    const answer = await w.ai!.draft(ctx, task.input);
    if (answer.kind === "handoff") return finish("handoff");
    if (
      answer.kind === "booking" ||
      /\b(book|reserve|schedule|appointment|confirm|booking)\b|موعد|حجز|rendez-vous/i
        .test(task.input)
    ) {
      const result = await w.calendar?.lookup(ctx);
      if (
        result?.state === "confirmed" && result.reservationId?.trim() &&
        /^\d{4}-\d\d-\d\dT.*(Z|[+-]\d\d:\d\d)$/.test(result.start) &&
        Number.isFinite(Date.parse(result.start))
      ) {
        reservation = result.reservationId;
        response = "Your reservation is confirmed for " +
          new Date(result.start).toISOString() + ".";
      } else {response = !result || result.state === "unavailable"
          ? lookupUnavailable
          : noEvidence;}
    } else {
      // No free-form AI output reaches a sender. Only the calendar can supply confirmation.
      const approved = publicAnswer(answer.topic);
      if (!approved) return finish("handoff");
      response = approved;
    }
  } catch {
    return finish("retry");
  }
  return finish("draft", { response, reservation });
}
