// Public, fixed test inputs. No account credentials or actual provider requests.
export const peer = "+12025550130";
export async function fixture(
  id,
  text,
  {
    account = "alpha",
    echo = false,
    customer = peer,
    event = id,
    tamper = false,
  } = {},
) {
  const business = account === "alpha" ? "+12025550101" : "+12025550102";
  const message = {
    id,
    wabaId: business.slice(1),
    from: echo ? business : customer,
    to: echo ? customer : business,
    type: "text",
    text: { body: text },
  };
  const body = JSON.stringify({
    id: event,
    type: echo
      ? "whatsapp.smb.message.echoes"
      : "whatsapp.inbound_message.received",
    [echo ? "whatsappMessage" : "whatsappInboundMessage"]: message,
  });
  const t = Date.parse("2027-01-03T06:00:00+03:00") / 1000;
  const enc = new TextEncoder();
  const dummy = await crypto.subtle.importKey(
    "raw",
    enc.encode("offline-only-" + account),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const bytes = await crypto.subtle.sign(
    "HMAC",
    dummy,
    enc.encode(t + "." + body),
  );
  const tag = Array.from(
    new Uint8Array(bytes),
    (n) => n.toString(16).padStart(2, "0"),
  ).join("");
  return new Request("https://fixture.invalid/", {
    method: "POST",
    body: body + (tamper ? " " : ""),
    headers: { "ycloud-signature": "t=" + t + ",s=" + tag },
  });
}
