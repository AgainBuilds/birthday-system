
# Birthday Bot

A multi-account WhatsApp birthday notification system.

## How it works

1. A visitor opens the public website.
2. They enter their own WhatsApp number.
3. The system generates a permanent Account ID.
4. WhatsApp provides a pairing code.
5. The visitor connects their WhatsApp account.
6. The website provides an account-specific Google Form link.
7. Birthday submissions are stored in Google Sheets.
8. The notifier reads the Account ID and processes the correct WhatsApp account.
9. The celebrant receives a birthday message.
10. The bot checks that connector's WhatsApp groups and announces the birthday where the celebrant is a member.

## Google Form columns

A: Timestamp
B: Full Name
C: WhatsApp Number (Celebrant)
D: Message
E: Date of Birth
F: Account ID

The Account ID question must be added to the form.

## Google Form configuration

1. Add a required Short answer question named Account ID.
2. Generate a prefilled link using a temporary value.
3. Find the entry.xxxxx parameter for Account ID.
4. Configure GOOGLE_FORM_ACCOUNT_ENTRY in Railway.

## Railway deployment

Build using Dockerfile.

Mount a persistent Railway Volume at:

/data

Configure:

AUTH_DIR=/data/auth_info
SENT_LOG_FILE=/data/sent_log.json

Never delete the volume after users connect their accounts.

## Google credentials

Enable Google Sheets API.

Share the spreadsheet with the service account email.

Set GOOGLE_SERVICE_ACCOUNT_JSON to the complete service account JSON.

Never commit credentials to GitHub.

## Account storage

/data/auth_info/accounts.json

/data/auth_info/BB-XXXXXXXX/

Each account has its own WhatsApp session.

## Health check

GET /api/health

## Important distinction

Connector number:
The number entered on the website.

Celebrant number:
The number entered in the Google Form.

Account ID:
Identifies which connector's WhatsApp account must process the birthday.

Existing submissions without Account IDs are skipped.
