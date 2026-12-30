"use server";
import { requireRole } from "@/lib/auth/account";
import {
  callback,
  type OpenAIAdapter,
  type Receiver,
  runOne,
  type Store,
  ycloudCandidate,
} from "@/lib/whatsapp/agenty-transport.ts";
import type { Service } from "@/lib/whatsapp/agenty-knowledge.ts";
import { createHmac } from "node:crypto";

const examples = {
  start: "Use this synthetic conversation for the demo.",
  ask: "How can WhatsApp AI help my team?",
  reception: "Can a receptionist answer calls?",
  integration: "How can you connect inventory and sales?",
  automation: "How can we automate spreadsheets?",
  custom: "Can you build custom assistants?",
  search: "What is AI search visibility?",
  later: "How do you train teams?",
  book: "I would like a free consultation.",
  confirm: "Has a reservation been confirmed?",
  human: "Human please",
  echo: "[Simulated app reply] Staff will take it from here.",
  stop: "STOP",
  after: "Can I ask another question?",
} as const;

const topics: Record<string, Service> = {
  ask: "whatsapp",
  reception: "reception",
  integration: "integration",
  automation: "automation",
  custom: "custom",
  search: "search",
  later: "workshops",
};
const mockAI: OpenAIAdapter = {
  async draft(_ctx, text) {
    const key = Object.entries(examples).find(([, v]) => v === text)?.[0];
    if (key === "book" || key === "confirm") return { kind: "booking" };
    if (key && Object.hasOwn(topics, key)) {
      return {
        kind: "answer",
        topic: topics[key],
      };
    }
    return { kind: "handoff" };
  },
};

export async function simulate(command: string) {
  if (
    process.env.AGENTY_SIMULATION !== "isolated" ||
    process.env.AGENTY_CRM_BRIDGE !== "mock-only" ||
    process.env.NEXT_PUBLIC_AGENTY_SIMULATION !== "isolated" ||
    process.env.NEXT_PUBLIC_SUPABASE_URL !== "http://127.0.0.1:54321" ||
    typeof command !== "string" ||
    (!Object.hasOwn(examples, command) && !["read", "retry"].includes(command))
  ) return null;
  try {
    const { supabase, accountId } = await requireRole(
      command === "start" ? "admin" : "agent",
    );
    const rpc = async (op: string, input: Record<string, unknown> = {}) => {
      const { data, error } = await supabase.rpc("agenty_mock_bridge", {
        op,
        payload: { ...input, tenant: accountId },
      });
      if (error) throw Error("Simulation unavailable");
      return data;
    };
    const config = await rpc("snapshot");
    if (!config || config.tenant !== accountId || config.source !== "mock") {
      return null;
    }
    const binding = {
      source: "mock",
      tenant: accountId,
      waba: config.waba,
      phone: config.phone,
    };
    const store: Store = (op, input) => rpc(op, input);
    let duplicate = false;
    if (Object.hasOwn(examples, command)) {
      // Fixed public fixture material only. No live signing endpoint or user text.
      const signing = "public-test-material";
      const verify = ycloudCandidate({
        destination: binding.phone,
        waba: binding.waba,
        onboardedAtMs: config.onboardedAtMs,
        signing,
      });
      const provider: Receiver = {
        source: "mock",
        verify: (req, accept) =>
          verify.verify(req, (e) => accept({ ...e, source: "mock" })),
      };
      const echo = command === "echo", peer = "+12025550135";
      const body = JSON.stringify({
        id: "mock-" + command,
        type: echo
          ? "whatsapp.smb.message.echoes"
          : "whatsapp.inbound_message.received",
        [echo ? "whatsappMessage" : "whatsappInboundMessage"]: {
          id: command,
          type: "text",
          from: echo ? binding.phone : peer,
          to: echo ? peer : binding.phone,
          wabaId: binding.waba,
          sendTime: new Date().toISOString(),
          text: { body: examples[command as keyof typeof examples] },
        },
      });
      const t = Math.floor(Date.now() / 1000);
      const mac = createHmac("sha256", signing).update(t + "." + body).digest(
        "hex",
      );
      const handle = callback({
        enabled: true,
        binding,
        provider,
        inbox: async (op, input) => {
          const result = await store(op, input);
          duplicate = result === "duplicate";
          return result;
        },
        status: async () => {
          throw Error("No status transport");
        },
      });
      const result = await handle(
        new Request("https://fixture.invalid/", {
          method: "POST",
          body,
          headers: { "ycloud-signature": "t=" + t + ",s=" + mac },
        }),
      );
      if (result.status !== 200) return null;
    }
    if (command === "human" && !duplicate) await rpc("takeover");
    if (!["read", "start"].includes(command)) {
      await runOne({
        binding,
        storage: store,
        drafts: true,
        dispatch: false,
        ai: mockAI,
        calendar: {
          async lookup(ctx) {
            const item = await rpc("calendar", {
              thread: ctx.thread,
              id: ctx.businessKey,
            });
            return item?.state === "confirmed" && item.thread === ctx.thread &&
                item.tenant === accountId &&
                item.businessKey === ctx.businessKey
              ? {
                state: "confirmed",
                reservationId: item.reservationId,
                start: item.start,
              }
              : { state: "pending" };
          },
        },
      }, "draft");
    }
    const data = await rpc("snapshot");
    if (data.tenant !== accountId) return null;
    if (data.thread) {
      const { data: thread, error } = await supabase.from("conversations")
        .select("id").eq("id", data.thread).eq("account_id", accountId)
        .maybeSingle();
      if (error || !thread) return null;
    }
    return {
      thread: data.thread as string | null,
      state: data.stopped
        ? "Opted out"
        : data.staff
        ? "Staff in control"
        : data.permission
        ? "Mock drafts"
        : "Consent required",
      booking: data.booked
        ? "Confirmed in mock calendar"
        : data.requested
        ? "Awaiting reservation evidence"
        : "No booking",
      queued: Number(data.pending),
      failed: Number(data.dead),
      duplicate,
    };
  } catch {
    return null;
  }
}
