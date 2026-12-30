"use server";

import { requireRole } from "@/lib/auth/account";

// An operator can only replay named, deterministic fixtures on their own
// enrolled account. No caller-supplied SQL, text, recipient or destination.
export async function simulate(command: string) {
  if (process.env.AGENTY_SIMULATION !== "isolated" ||
      process.env.NEXT_PUBLIC_SUPABASE_URL !== "http://127.0.0.1:54321" ||
      !["read","ask","book","confirm","human","echo","stop","later"].includes(command)) {
    return null;
  }
  try {
    const { supabase, accountId } = await requireRole("agent");
    const { data, error } = await supabase.rpc("agenty_simulate", { cmd: command });
    if (error || !data) return null;
    if (data.thread) {
      const { data: thread } = await supabase.from("conversations").select("id")
        .eq("id", data.thread).eq("account_id", accountId).maybeSingle();
      if (!thread) return null;
    }
    return {
      thread: data.thread as string | null,
      state: data.stopped ? "Opted out" : data.staff ? "Staff in control" : "Mock drafts",
      booking: data.booked ? "Mock booking confirmed" : data.offered ? "Time offered" : "No booking",
      queued: Number(data.pending), failed: Number(data.dead), duplicate: Boolean(data.duplicate),
    };
  } catch {
    return null;
  }
}
