# Birthday Appreciation System

WhatsApp birthday messages powered by a Google Sheet.

## Current deployment layout

- `bot.js`: dashboard + Baileys WhatsApp connection + protected `/send` endpoint.
- `birthday_notifier.py`: reads the sheet, selects birthday messages, and calls the bot.
- `.github/workflows/birthday-check.yml`: runs the notifier daily at **06:00 Nigeria time (WAT / UTC+1)** and supports manual runs.

The notifier's original always-running mode is preserved for local/server use. GitHub Actions uses `python birthday_notifier.py --once`, which checks once, retries failed sends, and exits with a success/failure code.

## 1. Connect WhatsApp and prepare the bot

Install Node dependencies and start the dashboard:

```bash
npm install
npm start
```

Open the dashboard, click **Connect WhatsApp**, and scan the QR code using WhatsApp → Linked devices → Link a device.

Set these environment variables on the machine hosting the bot:

| Variable | Required | Purpose |
|---|---|---|
| `BOT_API_TOKEN` | Yes for production | Long random secret used to authorize notifier requests |
| `DASHBOARD_PASSWORD` | Yes for production | Password protecting the dashboard, QR, status, and connect endpoints |
| `DASHBOARD_USER` | Optional | Dashboard username; defaults to `admin` |
| `AUTH_DIR` | Recommended | Absolute path for WhatsApp session files; use persistent storage if the host can restart/ redeploy |
| `FORM_URL` | Optional | Your real Google Form URL |
| `PORT` | Host-dependent | HTTP port; Render/Railway usually inject this |
| `NODE_ENV` | Set to `production` on public hosting | Enforces that `BOT_API_TOKEN` must be configured |

Generate a token locally with:

```bash
python -c "import secrets; print(secrets.token_urlsafe(32))"
```

Use the exact same token as the bot's `BOT_API_TOKEN` and the GitHub Actions secret `BOT_API_TOKEN`. Set a separate strong `DASHBOARD_PASSWORD` on the bot host; open the dashboard URL and sign in with HTTP Basic Authentication when prompted. Do not commit either credential or the `auth_info` directory.

The bot must be running and WhatsApp must show as connected when the scheduled workflow calls it. GitHub Actions does **not** keep the WhatsApp bot online; it only runs the daily notifier. A free scheduled runner cannot replace the persistent WhatsApp connection.

## 2. Add GitHub Actions secrets

In the GitHub repository, open **Settings → Secrets and variables → Actions → New repository secret** and add:

| Secret name | Value |
|---|---|
| `GOOGLE_SERVICE_ACCOUNT_JSON` | Entire contents of your Google service-account JSON key file |
| `BOT_URL` | Public bot endpoint, ending in `/send`, e.g. `https://your-bot-host.example/send` |
| `BOT_API_TOKEN` | The same random token configured on the bot |

The spreadsheet ID is already the default in `birthday_notifier.py`. If you use a different sheet, change `SPREADSHEET_ID` in that file or add an environment override in the workflow.

Share the Google Sheet with the service account's `client_email` as a Viewer. The service account needs read access only.

## 3. Enable and test the workflow

1. Push the repository, including `.github/workflows/birthday-check.yml`, to GitHub.
2. Open the repository's **Actions** tab.
3. Enable workflows if GitHub asks.
4. Select **Daily birthday notifier** → **Run workflow**. Keep `dry_run` checked for a safe preview; uncheck it only when you intend to send real WhatsApp messages.
5. Open the run to inspect each step's logs.

A dry run reads the sheet and reports which celebrants would receive messages, but it does not send anything or mark anyone as sent.

The automatic schedule is `0 5 * * *` UTC, which corresponds to 06:00 in Nigeria. GitHub scheduled events can start late during periods of high load, so this is a target time rather than a minute-exact guarantee.

The workflow retries unsuccessful sends at five-minute intervals for up to twelve attempts (about one hour). Successfully sent celebrants are recorded immediately. A GitHub Actions cache carries the daily sent log into later runs so manual reruns do not normally resend successful messages. The log stores a SHA-256 hash of each phone number rather than the number itself. Cache retention is finite; the daily schedule refreshes it regularly.

## 4. Run locally instead

To keep the original continuous notifier behavior:

```bash
pip install -r requirements.txt
python birthday_notifier.py
```

To perform one check and exit:

```bash
python birthday_notifier.py --once
```

For local runs, put your Google service-account JSON in `keys.json` (ignored by Git) or set `GOOGLE_KEYS_FILE`. Set `BOT_URL` and `BOT_API_TOKEN` to match the running bot.

## Google Sheet columns

| A | B | C | D | E |
|---|---|---|---|---|
| timestamp | name | phone | message | birthday |

Phone values can be local Nigerian format (`080…`), without the leading zero (`801…`), or international format.

## Security reminders

- Never commit `keys.json`, `.env`, `auth_info/`, or bot tokens.
- Use a private GitHub repository because workflow configuration and deployment logs belong to the project.
- Keep the bot's `/send` endpoint protected with `BOT_API_TOKEN` and its dashboard protected with `DASHBOARD_PASSWORD`.
- Do not share the WhatsApp session directory; it grants access to the linked account.
