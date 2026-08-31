# Chympe Booking Backend — Setup & Integration

## 1. Create the Telegram bot
1. Message **@BotFather** on Telegram → `/newbot` → get your `BOT_TOKEN`.
2. Add the bot to the group/chat where you (the guide) want bookings to
   appear → get the chat's numeric ID (message **@userinfobot** in that
   chat, or check `https://api.telegram.org/bot<TOKEN>/getUpdates` after
   sending a message).

## 2. Deploy the Worker
```bash
npm install -g wrangler
wrangler login
wrangler kv namespace create BOOKINGS
# paste the returned id into wrangler.toml
wrangler secret put BOT_TOKEN
wrangler secret put ADMIN_CHAT_ID
wrangler secret put WEBHOOK_SECRET   # any random string you make up
wrangler deploy
```
Edit `wrangler.toml`: set `ALLOWED_ORIGINS` to your GitHub Pages domain(s),
and `ALLOWED_SITES` to every site slug you'll use (`krem-chympe`,
`wilderness-expedition`, `falls`, and any future ones — no redeploy needed
elsewhere when you add a new destination, just add the slug here).

## 3. Point Telegram at the webhook
```bash
curl "https://api.telegram.org/bot<BOT_TOKEN>/setWebhook" \
  -d "url=https://chympe-booking-backend.<subdomain>.workers.dev/api/telegram/webhook" \
  -d "secret_token=<same string as WEBHOOK_SECRET>"
```

## 4. Add the bridge to each site
In each destination's `index.html`, before `app.js`:
```html
<script>window.KC_SITE_ID = "krem-chympe";</script> <!-- change per site -->
<script src="booking-bridge.js"></script>
```
Update `API_BASE` in `booking-bridge.js` to your deployed Worker URL.

## 5. Wire it into `app.js` (per destination)
Three small additions to the existing booking flow — nothing else in the
app changes.

**a) Live silent prefill** — wherever `contact`/`pkg`/`payTab` change,
debounce-send them:
```js
useEffect(function () {
  KCBridge.sendDraft({ name: contact.name, whatsapp: contact.whatsapp,
    date: contact.date, package: packageLabel, total: grandTotal });
}, [contact.name, contact.whatsapp, contact.date, pkg]);
```

**b) Receipt upload** — add this near the payment methods on Page 5:
```js
h("input", { type: "file", accept: "image/*", onChange: function (e) {
  var file = e.target.files[0];
  if (file) KCBridge.uploadReceipt(file, packageLabel + " — " + money(grandTotal));
}})
```

**c) Submit → status page** — replace the body of the Submit button's
`onClick` (currently `submitBookingViaWhatsApp`, which just opens WhatsApp)
with:
```js
function handleSubmit() {
  if (!validate()) return;
  setSubmitted(true);
  KCBridge.submitBooking({ name: contact.name, whatsapp: contact.whatsapp,
    date: contact.date, package: packageLabel, advance: advance, total: grandTotal })
    .then(function (res) {
      setBookingCode(res.bookingId);
      setPage(6);
      setBookingStatus("pending");
      KCBridge.watchStatus(res.bookingId, function (status) {
        setBookingStatus(status); // "pending" | "confirmed" | "cancelled"
      });
    });
}
```
(add `var bookingStatusState = useState("pending"); var bookingStatus =
bookingStatusState[0], setBookingStatus = bookingStatusState[1];` near the
other page-state hooks)

**d) Page 6 becomes the live status screen** instead of the static
"Request Sent" card — swap its content for three states:
- `pending` → "Booking in progress — waiting for your guide to confirm"
  spinner, WhatsApp button always visible
- `confirmed` → green check, "Confirmed by your guide ✅"
- `cancelled` → "Not confirmed — message us on WhatsApp" with the button
  emphasized

The WhatsApp button (`whatsappLink()`, already in `app.js`) stays exactly
as-is — it's your escape hatch regardless of status.

## What "in the background" means here
- Draft edits, receipt uploads, and status polling are all plain
  `fetch()` calls — no browser notifications, no alerts, nothing the
  visitor sees except the status screen updating on its own.
- If any bridge call fails (offline, blocked request, etc.) it fails
  silently — it never blocks or interrupts the booking flow itself.

## Files
- `worker.js` — the Cloudflare Worker (deploy this)
- `wrangler.toml` — its config (fill in KV id, origins, sites)
- `booking-bridge.js` — drop into every destination site, per-site only
  the `KC_SITE_ID` line changes
