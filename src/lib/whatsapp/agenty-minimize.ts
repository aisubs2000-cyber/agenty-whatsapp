// Only these public phrases can leave the application for classification.
// Unrecognized and potentially sensitive requests go to staff.
const vocabulary = new Set((
  "whatsapp messaging messages inbox replies customer support reception receptionist calls phone " +
  "integration connect systems inventory sales accounting automation automate email spreadsheets " +
  "custom assistant assistants documents search ranking visibility google chatgpt aeo training workshops team " +
  "consultation booking appointment reserve book schedule meet " +
  "واتساب رسائل استقبال مكالمات ربط أنظمة أتمتة مساعد بحث تدريب استشارة حجز موعد " +
  "réception appels automatisation formation consultation réservation rendez-vous"
).split(" "));

export function serviceTerms(input: string): string | null {
  if (typeof input !== "string" || input.length > 512) return null;
  const text = input.normalize("NFKC").toLowerCase();
  if (
    /[\p{N}@:/]|\b(?:password|bank|medical|secret|code|payment|refund|cancel|stop|human|unsubscribe|complaint|reschedule|not|never)\b|إلغاء|توقف|موظف|شكوى|استرجاع|\b(?:annuler|annulation|désabonner)\b/u
      .test(text)
  ) return null;
  const words = [
    ...new Set(
      text.split(/[^\p{L}-]+/u).filter((word) => vocabulary.has(word)),
    ),
  ];
  return words.length && words.length <= 12 ? words.join(" ") : null;
}
