import { firstSlot, openFixture } from "./inbox.mjs";
import { fixture } from "./fixture.mjs";
const app = openFixture("alpha");
try {
  const script = [
    "What can WhatsApp AI do?",
    "Is the consultation free?",
    "Book a consultation",
    "CONFIRM " + firstSlot,
    "Human please",
    "I can help.",
    "STOP",
  ];
  for (const [i, line] of script.entries()) {
    const response = await app.receive(
      await fixture("demo-" + i, line, { echo: i === 5 }),
    );
    if (response.status !== 200) {
      throw Error("Fixture failed " + response.status);
    }
    while (app.step()) {}
  }
  console.log("OFFLINE DEMO • No messages or invitations sent");
  for (const thread of app.inbox()) {
    for (const msg of thread.messages) {
      console.log(
        msg.draft ? "AI draft" : msg.sender_type,
        "|",
        msg.content_text,
      );
    }
    console.log(
      "Staff queue",
      thread.conversation.assigned_agent_id,
      "• Opt-out",
      thread.stopped,
      "• Mock reservation",
      thread.booking,
    );
  }
} finally {
  app.close();
}
