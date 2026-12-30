// Public summaries only. No example customers, identities, quoted prices, times or guarantees.
// Sources https://github.com/aisubs2000-cyber/agenty-website/tree/main/site/services
export const services = {
  whatsapp: [
    "whatsapp-ai",
    "Agenty can answer routine WhatsApp questions, check a connected calendar and hand complex requests to your team. What do customers ask most often?",
  ],
  reception: [
    "receptionist",
    "Agenty builds Arabic and English phone receptionists that can answer calls and arrange appointments. Which calls would you like help with?",
  ],
  integration: [
    "systems-integration",
    "Agenty connects sales, inventory and accounting tools so teams can update information in one place. Which two tools need to stay in sync?",
  ],
  automation: [
    "business-automation",
    "Agenty can automate repetitive steps across email, spreadsheets and business software while staff retain approval decisions. Which step takes the most time?",
  ],
  custom: [
    "custom-ai-development",
    "Agenty builds assistants around your documents, tools and business rules. What should the assistant help your team decide?",
  ],
  search: [
    "aeo",
    "Agenty helps businesses improve their visibility in AI answers across ChatGPT, Google AI and Claude. Which service do you want people to find?",
  ],
  workshops: [
    "ai-enablement",
    "Agenty runs hands-on workshops and builds practical guides around recurring tasks. Which team would you like to train?",
  ],
} as const;
export type Service = keyof typeof services;
export function publicAnswer(topic: Service) {
  if (!Object.hasOwn(services, topic)) return null;
  const [page, answer] = services[topic];
  return answer +
    "\nhttps://github.com/aisubs2000-cyber/agenty-website/blob/main/site/services/" +
    page + ".html";
}
