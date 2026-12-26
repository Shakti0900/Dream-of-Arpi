import crypto from "node:crypto";
import nodemailer from "nodemailer";
import products from "../../public/products.json" with { type: "json" };
const env = process.env;
export const config = { path: ["/api/order", "/api/verify", "/api/webhook"] };
const hmac = (s, k) => crypto.createHmac("sha256", k).update(s).digest("hex");
const same = (a = "", b = "") => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
const json = (d, status = 200) => Response.json(d, { status });

export default async (req) => {
  if (req.method !== "POST") return json({ error: "Not allowed" }, 405);
  const path = new URL(req.url).pathname;
  const raw = await req.text();

  if (path === "/api/webhook") {
    if (!env.RAZORPAY_WEBHOOK_SECRET || !same(hmac(raw, env.RAZORPAY_WEBHOOK_SECRET), req.headers.get("x-razorpay-signature") || "")) return json({ error: "Bad signature" }, 400);
    const e = JSON.parse(raw);
    if (e.event === "order.paid") await notify(e.payload.order.entity);
    return json({ ok: true });
  }
  let b;
  try { b = JSON.parse(raw); } catch { return json({ error: "Bad request" }, 400); }

  if (path === "/api/verify") {
    const ok = same(hmac(`${b.razorpay_order_id}|${b.razorpay_payment_id}`, env.RAZORPAY_KEY_SECRET), b.razorpay_signature);
    return json({ ok }, ok ? 200 : 400);
  }
  // Prices always come from the server, never from the browser
  const lines = (b.items || []).map(i => ({ p: products.find(p => p.id === i.id), q: Number(i.qty) }));
  if (!lines.length || lines.some(l => !l.p || !Number.isInteger(l.q) || l.q < 1 || l.q > 20)) return json({ error: "Your cart is out of date. Empty it and add the items again." }, 400);
  if (env.RAZORPAY_KEY_ID?.startsWith("rzp_live") && lines.some(l => l.p.sample)) return json({ error: "Sample products can’t be bought." }, 400);
  const c = b.customer || {};
  if (!c.name || !/^\d{10}$/.test(c.phone) || !c.address || !/^\d{6}$/.test(c.pin)) return json({ error: "Enter your name, 10-digit phone, address and 6-digit PIN." }, 400);
  const cut = s => String(s || "").slice(0, 250);
  const r = await fetch("https://api.razorpay.com/v1/orders", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Basic " + Buffer.from(`${env.RAZORPAY_KEY_ID}:${env.RAZORPAY_KEY_SECRET}`).toString("base64") },
    body: JSON.stringify({
      amount: Math.round(lines.reduce((s, l) => s + l.p.price * l.q, 0) * 100), currency: "INR",
      notes: { name: cut(c.name), phone: c.phone, email: cut(c.email), address: cut(c.address), pin: c.pin, items: cut(lines.map(l => `${l.q} x ${l.p.name}`).join("; ")) }
    })
  });
  const o = await r.json();
  if (!r.ok) return json({ error: "Payment could not start. Please try again." }, 502);
  return json({ key: env.RAZORPAY_KEY_ID, id: o.id, amount: o.amount });
};

async function notify(o) {
  const n = o.notes;
  const text = `New paid order ${o.id}\nAmount: Rs ${o.amount / 100}\nItems: ${n.items}\n\n${n.name}\n${n.phone} ${n.email}\n${n.address} - ${n.pin}`;
  const mail = nodemailer.createTransport({ service: "gmail", auth: { user: env.GMAIL_USER, pass: env.GMAIL_APP_PASSWORD } });
  await mail.sendMail({ from: env.GMAIL_USER, to: "shaktisikder@gmail.com", subject: `New order: Rs ${o.amount / 100}`, text });
  if (env.CALLMEBOT_KEY) // optional WhatsApp ping, no customer details
    await fetch("https://api.callmebot.com/whatsapp.php?" + new URLSearchParams({ phone: env.CALLMEBOT_PHONE, apikey: env.CALLMEBOT_KEY, text: `New order Rs ${o.amount / 100}. Check your email.` }), { signal: AbortSignal.timeout(4000) }).catch(() => {});
}
