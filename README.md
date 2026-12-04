
# Birthday Appreciation System

A public website for collecting birthday appreciation messages.

Visitors verify their WhatsApp number before accessing the form. Submissions are saved to Google Sheets.

## Visitor journey

1. Visitor enters their WhatsApp number.
2. The connected WhatsApp sender sends a six-digit verification code.
3. Visitor enters the code.
4. The birthday form becomes available.
5. The form is saved to Google Sheets.

There is no public admin dashboard, admin login, or QR connection page.

## Project files

- `bot.js` — WhatsApp connection, OTP API, Google Sheets integration and notifier endpoint.
- `public/index.html` — public website.
- `public/app.js` — frontend functionality.
- `public/styles.css` — website styling.
- `birthday_notifier.py` — existing birthday notifier.
- `requirements.txt` — existing Python dependencies.

## Install and run

```bash
npm install
npm start
```

The server listens on the port supplied by the hosting provider.

## WhatsApp pairing

Set `WHATSAPP_PAIRING_NUMBER` to the sender's WhatsApp number in international format, without the plus sign.

Example:

```text
2348012345678
```

When the server starts for the first time, it prints a pairing code in the hosting logs.

On the sender's phone:

1. Open WhatsApp.
2. Go to Linked Devices.
3. Select Link a Device.
4. Select Link with phone number instead.
5. Enter the pairing code displayed in the server logs.

The account session is saved in `AUTH_DIR`. Use persistent storage on your hosting provider to preserve the connection after restarts and deployments.

Visitors do not connect the sender account. They only enter their own numbers to receive verification codes.

## Render environment variables

Configure:

| Variable | Purpose |
|---|---|
| `WHATSAPP_PAIRING_NUMBER` | Sender's WhatsApp number |
| `AUTH_DIR` | Persistent WhatsApp session directory |
| `BOT_API_TOKEN` | Secret protecting the notifier endpoint |
| `GOOGLE_SERVICE_ACCOUNT_JSON` | Google service-account JSON |
| `GOOGLE_SHEET_ID` | Existing spreadsheet ID |
| `GOOGLE_SHEET_RANGE` | Sheet tab and columns to append to |
| `PORT` | Hosting provider's port |

## Google Sheets

The form appends five columns:

| Column | Value |
|---|---|
| A | Submission timestamp |
| B | Name |
| C | Verified WhatsApp number |
| D | Appreciation message |
| E | Birthday |

Set `GOOGLE_SHEET_RANGE` to the correct tab in your existing spreadsheet, for example:

```text
Sheet1!A:E
```

Share the spreadsheet with the service account's `client_email` and give it Editor access.

## Existing birthday notifier

The protected `POST /send` endpoint remains available for `birthday_notifier.py`.

It expects:

```json
{
  "name": "Example Name",
  "phone": "2348012345678",
  "messages": [
    {
      "text": "Happy birthday!",
      "from": "A friend"
    }
  ]
}
```

Send the request with:

```http
Authorization: Bearer YOUR_BOT_API_TOKEN
Content-Type: application/json
```

The endpoint sends the private birthday message and attempts announcements in groups where the celebrant is a member.

## Security

- Never commit `.env`, Google credentials, or `auth_info/`.
- Do not share the WhatsApp session directory.
- OTP codes expire after five minutes.
- Visitors have five attempts to enter the correct code.
- A number can request a new code after the resend cooldown.
- Verification sessions expire after 30 minutes.
- OTP and verification sessions are stored in memory and are cleared when the server restarts.

## Health check

```text
GET /api/health
```

Returns whether the server is running and whether WhatsApp is connected.
