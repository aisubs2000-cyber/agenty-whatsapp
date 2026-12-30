"use client";

import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { simulate } from "./simulation-action";

const actions = [
  ["start", "Start opted-in sample"],
  ["ask", "WhatsApp AI"],
  ["reception", "Receptionist"],
  ["integration", "Integration"],
  ["automation", "Automation"],
  ["custom", "Custom AI"],
  ["search", "AI search"],
  ["later", "Team training"],
  ["book", "Request consultation"],
  ["confirm", "Check mock reservation"],
  ["human", "Take over"],
  ["echo", "Simulate app reply"],
  ["stop", "Simulate STOP"],
  ["after", "Check suppression"],
  ["retry", "Process next draft"],
  ["read", "Refresh status"],
] as const;

export function SimulationPanel() {
  const [snapshot, setSnapshot] = useState<
    Awaited<ReturnType<typeof simulate>>
  >();
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let active = true;
    void simulate("read").then((value) => {
      if (active) setSnapshot(value);
    });
    return () => {
      active = false;
    };
  }, []);
  async function run(cmd: string) {
    setBusy(true);
    try {
      setSnapshot(await simulate(cmd));
    } catch {
      setSnapshot(null);
    } finally {
      setBusy(false);
    }
  }
  return (
    <section
      data-testid="lab"
      className="shrink-0 max-h-[40vh] overflow-y-auto border-b bg-card p-3 text-sm"
    >
      <strong>Agenty · Isolated simulation</strong>{" "}
      · Synthetic messages only. No provider or calendar connection.
      {!snapshot
        ? (
          <p role="status">
            {snapshot === null
              ? "Simulation unavailable"
              : "Checking membership"}
          </p>
        )
        : (
          <>
            <p role="status" data-testid="lab-state">
              {snapshot.state} · {snapshot.booking} · Queued {snapshot.queued}
              {" "}
              · Failed {snapshot.failed}
              {snapshot.duplicate ? " · Duplicate ignored" : ""}
            </p>
            <div className="flex flex-wrap gap-2 pt-2">
              {actions.map(([cmd, label]) => (
                <Button
                  key={cmd}
                  type="button"
                  variant="outline"
                  className="min-h-11"
                  disabled={busy ||
                    (snapshot.state === "Consent required" && cmd !== "start" &&
                      cmd !== "read") ||
                    (cmd === "confirm" &&
                      snapshot.booking !== "Awaiting reservation evidence")}
                  onClick={() => run(cmd)}
                >
                  {label}
                </Button>
              ))}
              {snapshot.thread && (
                <Button
                  className="min-h-11"
                  disabled={busy}
                  onClick={() => {
                    window.location.assign(
                      "/inbox?c=" + encodeURIComponent(snapshot.thread!),
                    );
                  }}
                >
                  Open CRM thread
                </Button>
              )}
            </div>
          </>
        )}
    </section>
  );
}
