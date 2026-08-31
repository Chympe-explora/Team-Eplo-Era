/**
 * Team Chympe Explora — shared booking backend
 * Cloudflare Worker + KV + Telegram Bot
 *
 * Every visitor action (form fill, receipt upload, submit) becomes a
 * Telegram message/edit in ADMIN_CHAT_ID. Nothing is stored except a
 * tiny status flag in KV (booking:{id} -> {status}), so the visitor's
 * page can know when the guide taps Confirm/Cancel in Telegram.
 *
 * Bindings needed (set in wrangler.toml / dashboard):
 *   KV namespace : BOOKINGS
 *   Secret vars  : BOT_TOKEN, ADMIN_CHAT_ID, WEBHOOK_SECRET
 *   Var          : ALLOWED_SITES  e.g. "krem-chympe,wilderness-expedition,falls"
 *   Var          : ALLOWED_ORIGINS e.g. "https://yourusername.github.io"
 */

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });

function corsHeaders(env, origin) {
  const allowed = (env.ALLOWED_ORIGINS || "*").split(",").map(s => s.trim());
  const allowOrigin = allowed.includes("*") || allowed.includes(origin) ? origin || "*" : allowed[0];
  return {
    "Access-Control-Allow-Origin": allowOrigin,
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  };
}

function tg(env, method) {
  return `https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`;
}

function validSite(env, siteId) {
  const list = (env.ALLOWED_SITES || "").split(",").map(s => s.trim());
  return list.includes(siteId);
}

function shortId() {
  return crypto.randomUUID().replace(/-/g, "").slice(0, 8);
}

function fmtDraft(siteId, sessionId, data) {
  const lines = Object.entries(data || {})
    .filter(([, v]) => v !== undefined && v !== null && v !== "")
    .map(([k, v]) => `• *${k}*: ${String(v).replace(/[*_`]/g, "")}`);
  return (
    `📝 *Draft booking* — ${siteId}\n` +
    `_session ${sessionId}_\n\n` +
    (lines.length ? lines.join("\n") : "_visitor is filling the form..._")
  );
}

function fmtSubmit(siteId, bookingId, data) {
  const lines = Object.entries(data || {})
    .filter(([, v]) => v !== undefined && v !== null && v !== "")
    .map(([k, v]) => `• *${k}*: ${String(v).replace(/[*_`]/g, "")}`);
  return (
    `🆕 *New booking request* — ${siteId}\n` +
    `Ref: \`${bookingId}\`\n\n` +
    lines.join("\n") +
    `\n\n⏳ Awaiting confirmation`
  );
}

async function draftMessageId(env, sessionId) {
  return env.BOOKINGS.get(`draft-msg:${sessionId}`);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin");
    const headers = corsHeaders(env, origin);

    if (request.method === "OPTIONS") return new Response(null, { headers });

    try {
      // ---- 1. Draft (silent live prefill) ----------------------------
      if (url.pathname === "/api/draft" && request.method === "POST") {
        const { sessionId, siteId, data } = await request.json();
        if (!sessionId || !validSite(env, siteId)) return json({ error: "bad request" }, 400, headers);

        const text = fmtDraft(siteId, sessionId, data);
        const existingMsgId = await draftMessageId(env, sessionId);

        if (existingMsgId) {
          await fetch(tg(env, "editMessageText"), {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              chat_id: env.ADMIN_CHAT_ID,
              message_id: Number(existingMsgId),
              text,
              parse_mode: "Markdown",
            }),
          });
        } else {
          const res = await fetch(tg(env, "sendMessage"), {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ chat_id: env.ADMIN_CHAT_ID, text, parse_mode: "Markdown" }),
          });
          const j = await res.json();
          if (j.ok) {
            await env.BOOKINGS.put(`draft-msg:${sessionId}`, String(j.result.message_id), {
              expirationTtl: 60 * 60 * 24,
            });
          }
        }
        return json({ ok: true }, 200, headers);
      }

      // ---- 2. Receipt upload (image -> Telegram photo) ----------------
      if (url.pathname === "/api/receipt" && request.method === "POST") {
        const form = await request.formData();
        const sessionId = form.get("sessionId");
        const siteId = form.get("siteId");
        const caption = form.get("caption") || "";
        const file = form.get("file");
        if (!sessionId || !validSite(env, siteId) || !file) return json({ error: "bad request" }, 400, headers);

        const replyTo = await draftMessageId(env, sessionId);
        const tgForm = new FormData();
        tgForm.append("chat_id", env.ADMIN_CHAT_ID);
        tgForm.append("caption", `🧾 Receipt — ${siteId} (session ${sessionId})\n${caption}`);
        if (replyTo) tgForm.append("reply_to_message_id", replyTo);
        tgForm.append("photo", file, "receipt.jpg");

        const res = await fetch(tg(env, "sendPhoto"), { method: "POST", body: tgForm });
        const j = await res.json();
        return json({ ok: !!j.ok }, j.ok ? 200 : 502, headers);
      }

      // ---- 3. Submit (final booking, Confirm/Cancel buttons) ----------
      if (url.pathname === "/api/submit" && request.method === "POST") {
        const { sessionId, siteId, data } = await request.json();
        if (!sessionId || !validSite(env, siteId)) return json({ error: "bad request" }, 400, headers);

        const bookingId = shortId();
        const text = fmtSubmit(siteId, bookingId, data);
        const replyTo = await draftMessageId(env, sessionId);

        const res = await fetch(tg(env, "sendMessage"), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            chat_id: env.ADMIN_CHAT_ID,
            text,
            parse_mode: "Markdown",
            ...(replyTo ? { reply_to_message_id: Number(replyTo) } : {}),
            reply_markup: {
              inline_keyboard: [[
                { text: "✅ Confirm", callback_data: `confirm:${bookingId}` },
                { text: "❌ Cancel", callback_data: `cancel:${bookingId}` },
              ]],
            },
          }),
        });
        const j = await res.json();
        if (!j.ok) return json({ error: "telegram failed" }, 502, headers);

        await env.BOOKINGS.put(
          `booking:${bookingId}`,
          JSON.stringify({ status: "pending", siteId, adminMessageId: j.result.message_id, createdAt: Date.now() }),
          { expirationTtl: 60 * 60 * 24 * 7 }
        );
        return json({ bookingId }, 200, headers);
      }

      // ---- 4. Status poll ----------------------------------------------
      if (url.pathname.startsWith("/api/status/") && request.method === "GET") {
        const bookingId = url.pathname.split("/").pop();
        const raw = await env.BOOKINGS.get(`booking:${bookingId}`);
        if (!raw) return json({ error: "not found" }, 404, headers);
        const { status } = JSON.parse(raw);
        return json({ status }, 200, headers);
      }

      // ---- 5. Telegram webhook (Confirm/Cancel button taps) ------------
      if (url.pathname === "/api/telegram/webhook" && request.method === "POST") {
        const secret = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
        if (secret !== env.WEBHOOK_SECRET) return new Response("forbidden", { status: 403 });

        const update = await request.json();
        const cq = update.callback_query;
        if (cq && cq.data) {
          const [action, bookingId] = cq.data.split(":");
          const raw = await env.BOOKINGS.get(`booking:${bookingId}`);
          if (raw) {
            const booking = JSON.parse(raw);
            booking.status = action === "confirm" ? "confirmed" : "cancelled";
            await env.BOOKINGS.put(`booking:${bookingId}`, JSON.stringify(booking), {
              expirationTtl: 60 * 60 * 24 * 7,
            });

            const label = action === "confirm" ? "✅ CONFIRMED" : "❌ CANCELLED";
            await fetch(tg(env, "editMessageReplyMarkup"), {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                chat_id: env.ADMIN_CHAT_ID,
                message_id: booking.adminMessageId,
                reply_markup: { inline_keyboard: [[{ text: label, callback_data: "noop" }]] },
              }),
            });
          }
          await fetch(tg(env, "answerCallbackQuery"), {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ callback_query_id: cq.id, text: "Updated" }),
          });
        }
        return new Response("ok");
      }

      return json({ error: "not found" }, 404, headers);
    } catch (err) {
      return json({ error: String(err) }, 500, headers);
    }
  },
};
