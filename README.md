
# Birthday Bot

A multi-account WhatsApp birthday notification system.

## How it works

1. A visitor opens the public website.
2. They enter the WhatsApp number they want to use as their connector account.
3. The backend generates a permanent Account ID automatically.
4. WhatsApp provides a pairing code.
5. The visitor links their WhatsApp account.
6. The website provides a personal Google Form registration link.
7. Birthday submissions are stored in Google Sheets.
8. The notifier reads the Account ID from each submission.
9. The correct connector WhatsApp account sends the birthday message.
10. The bot checks that connector's groups and announces only where the celebrant is identified as a member.

## Important number distinction

**Connector WhatsApp number**

The number entered on the website. This is the WhatsApp account that sends birthday messages and group announcements.

**Celebrant WhatsApp number**

The number entered in the Google Form. This is the birthday person's number.

These two numbers serve different purposes.

## Google Form and spreadsheet structure

The notifier expects these columns in the `Form Responses 1` sheet:

| Column | Field |
|---|---|
| A | Timestamp |
| B | Full Name |
| C | WhatsApp Number (Celebrant) |
| D | Message |
| E | Date of Birth |
| F | Birthday Message |
| G | Account ID |

The Account ID question must be added to the Google Form.

Make it a Short answer question. The website will prefill it using the connector's generated Account ID.

Google Forms prefilled answers can be edited by respondents. The backend validates the Account ID format and checks that it belongs to a registered account.

Existing submissions without a valid Account ID are skipped.

## Google Form configuration

1. Open the Google Form.
2. Add a Short answer question called `Account ID`.
3. Use the Get pre-filled link feature.
4. Enter a temporary value into the Account ID field.
5. Generate the prefilled link.
6. Find the URL parameter that looks like `entry.123456789`.
7. Set `GOOGLE_FORM_ACCOUNT_ENTRY` in Railway to that exact parameter.

Do not include the Account ID itself in this environment variable.

## Frontend

The public website is inside the `docs` directory.

Required files:

- `docs/index.html`
- `docs/styles.css`
- `docs/config.js`
- `docs/app.js`

Configure GitHub Pages to deploy from the `main` branch and `/docs` directory.

In `docs/config.js`, replace the placeholder with the Railway public API URL.

The frontend must never contain `BOT_API_TOKEN` or Google service-account credentials.

## Railway deployment

Build using the repository's `Dockerfile`.

Mount a persistent Railway Volume at:

`/data`

Configure these paths:

- `AUTH_DIR=/data/auth_info`
- `SENT_LOG_FILE=/data/sent_log.json`

The persistent volume stores:

- Connector account registry
- Individual WhatsApp sessions
- Birthday message sent log

Do not delete the volume after users have connected their accounts.

## Required Railway environment variables

| Variable | Purpose |
|---|---|
| `PORT` | Server port |
| `AUTH_DIR` | WhatsApp session directory |
| `BOT_API_TOKEN` | Private API authentication token |
| `SPREADSHEET_ID` | Google spreadsheet ID |
| `GOOGLE_SHEET_READ_RANGE` | Spreadsheet range |
| `GOOGLE_SERVICE_ACCOUNT_JSON` | Google service-account JSON |
| `GOOGLE_FORM_URL` | Google Form URL |
| `GOOGLE_FORM_ACCOUNT_ENTRY` | Account ID entry parameter |
| `FRONTEND_ORIGINS` | Allowed frontend origin |
| `BOT_URL` | Internal birthday API URL |
| `SENT_LOG_FILE` | Birthday sent-log path |
| `SEND_HOUR` | Earliest sending hour in WAT |
| `CHECK_INTERVAL_SECONDS` | Birthday scan interval |
| `RETRY_SECONDS` | Delay after a failed send |
| `LOOP_SECONDS` | Notifier scheduler interval |
| `PAIRING_LIMIT_PER_HOUR` | Pairing request limit per IP |

Use the values in `.env.example` as the starting template.

## Google Sheets credentials

1. Enable the Google Sheets API in Google Cloud.
2. Create a service account.
3. Generate a new service-account key.
4. Share the spreadsheet with the service account email address.
5. Give it Viewer access.
6. Set the complete JSON key as `GOOGLE_SERVICE_ACCOUNT_JSON` in Railway.

Never commit the service-account JSON file to GitHub.

If a service-account key has been exposed, revoke it and create a replacement.

## Account storage

The account registry is stored at:

`/data/auth_info/accounts.json`

Each WhatsApp session is stored separately:

`/data/auth_info/BB-XXXXXXXX/`

Each connector has its own account ID and WhatsApp session.

The browser session token is used to authenticate connection-status requests. Existing connector accounts must retain their original browser session token.

## API endpoints

### Health check

`GET /api/health`

Returns API status and account connection counts.

### Connect WhatsApp

`POST /api/connect`

Accepts a Nigerian WhatsApp number and, for an existing account, its saved browser session token.

### Check connection

`POST /api/connect-status`

Accepts the browser session token and returns connection status and the personal registration link.

### Send birthday

`POST /send`

Protected by the `BOT_API_TOKEN` bearer token. The notifier uses this endpoint.

## Testing

Before enabling real birthday announcements:

1. Confirm the Railway health endpoint responds.
2. Confirm the Google Sheet is readable.
3. Run the notifier in dry-run mode.
4. Connect a test WhatsApp account.
5. Test with a celebrant whose number is known.
6. Verify that announcements only go to groups where the celebrant is a member.

## Important limitations

- WhatsApp connectivity uses the unofficial Baileys WhatsApp Web protocol. It is not an official WhatsApp Business API integration and may break or require re-linking.
- Group membership detection depends on the participant information WhatsApp makes available to the connected account.
- Test with real accounts before relying on automated announcements.
- Do not send unsolicited or unwanted messages.
