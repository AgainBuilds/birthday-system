
import os
import re
import json
import time
import hashlib
import argparse
import logging
import requests

from datetime import datetime, date, timedelta
from zoneinfo import ZoneInfo

from google.oauth2.service_account import Credentials
from googleapiclient.discovery import build
from googleapiclient.errors import HttpError


# ==================================================
# CONFIGURATION
# ==================================================

WAT = ZoneInfo("Africa/Lagos")

SPREADSHEET_ID = os.getenv("SPREADSHEET_ID", "")

SHEET_RANGE = os.getenv(
    "GOOGLE_SHEET_READ_RANGE",
    "'Form Responses 1'!A:F"
)

GOOGLE_SERVICE_ACCOUNT_JSON = os.getenv(
    "GOOGLE_SERVICE_ACCOUNT_JSON",
    ""
)

# Railway injects PORT. Use it for the internal API connection.
API_PORT = os.getenv("PORT", "3000")

BOT_URL = os.getenv(
    "BOT_URL",
    f"http://127.0.0.1:{API_PORT}/send"
)

BOT_API_TOKEN = os.getenv("BOT_API_TOKEN", "")

SENT_LOG_FILE = os.getenv(
    "SENT_LOG_FILE",
    "/data/sent_log.json"
)

SEND_HOUR = int(os.getenv("SEND_HOUR", "6"))

CHECK_INTERVAL = int(
    os.getenv("CHECK_INTERVAL_SECONDS", "300")
)

RETRY_SECONDS = int(
    os.getenv("RETRY_SECONDS", "300")
)

LOOP_SECONDS = int(
    os.getenv("LOOP_SECONDS", "60")
)


# ==================================================
# LOGGING
# ==================================================

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s | %(levelname)s | %(message)s"
)

logger = logging.getLogger("birthday-bot")


# ==================================================
# GOOGLE SHEETS
# ==================================================

def get_credentials():

    if not GOOGLE_SERVICE_ACCOUNT_JSON:
        raise RuntimeError(
            "GOOGLE_SERVICE_ACCOUNT_JSON is missing."
        )

    try:
        info = json.loads(GOOGLE_SERVICE_ACCOUNT_JSON)

    except json.JSONDecodeError as exc:
        raise RuntimeError(
            "Invalid Google service account JSON."
        ) from exc

    return Credentials.from_service_account_info(
        info,
        scopes=[
            "https://www.googleapis.com/auth/spreadsheets.readonly"
        ]
    )


def get_sheets_service():

    credentials = get_credentials()

    return build(
        "sheets",
        "v4",
        credentials=credentials,
        cache_discovery=False
    )


def read_responses():

    if not SPREADSHEET_ID:
        raise RuntimeError(
            "SPREADSHEET_ID is missing."
        )

    service = get_sheets_service()

    result = (
        service.spreadsheets()
        .values()
        .get(
            spreadsheetId=SPREADSHEET_ID,
            range=SHEET_RANGE
        )
        .execute()
    )

    return result.get("values", [])


# ==================================================
# DATE HANDLING
# ==================================================

def parse_birthday(value):

    if value is None:
        return None

    value = str(value).strip()

    if not value:
        return None

    # Google Sheets date serial number
    try:

        serial = float(value)

        if 20000 <= serial <= 80000:

            return (
                date(1899, 12, 30)
                + timedelta(days=int(serial))
            )

    except ValueError:
        pass

    formats = [
        "%d/%m/%Y",
        "%d-%m-%Y",
        "%Y-%m-%d",
        "%m/%d/%Y",
        "%d/%m/%y",
        "%d-%m-%y",
        "%b %d, %Y",
        "%B %d, %Y"
    ]

    for fmt in formats:

        try:

            return datetime.strptime(
                value,
                fmt
            ).date()

        except ValueError:
            continue

    return None


def is_birthday_today(birthday, today):

    if birthday is None:
        return False

    # February 29 birthdays are celebrated on February 28
    # in non-leap years.
    if (
        birthday.month == 2
        and birthday.day == 29
        and today.month == 2
        and today.day == 28
        and today.year % 4 != 0
    ):
        return True

    return (
        birthday.month == today.month
        and birthday.day == today.day
    )


# ==================================================
# ACCOUNT ID VALIDATION
# ==================================================

def valid_account_code(value):

    return bool(
        re.fullmatch(
            r"BB-[A-F0-9]{8}",
            str(value or "").strip().upper()
        )
    )


def clean(value):

    return str(value or "").strip()


# ==================================================
# GOOGLE SHEETS ROW PROCESSING
# ==================================================

def get_row_data(row):

    """
    Actual spreadsheet columns:

    A = Timestamp
    B = Full Name
    C = WhatsApp Number
    D = Date of Birth
    E = Birthday Message
    F = Account ID
    """

    row = list(row)

    while len(row) < 6:
        row.append("")

    name = clean(row[1])
    phone = clean(row[2])
    birthday = parse_birthday(row[3])
    birthday_message = clean(row[4])
    account_code = clean(row[5]).upper()

    if not name:
        return None

    if not phone:
        return None

    if birthday is None:
        logger.warning(
            "Skipping %s: invalid or missing date of birth.",
            name
        )
        return None

    if not valid_account_code(account_code):

        logger.warning(
            "Skipping %s: missing or invalid Account ID.",
            name
        )

        return None

    return {
        "name": name,
        "phone": phone,
        "birthday": birthday,
        "birthday_message": birthday_message,
        "account_code": account_code
    }


# ==================================================
# SENT MESSAGE TRACKING
# ==================================================

def load_sent_log():

    try:

        with open(
            SENT_LOG_FILE,
            "r",
            encoding="utf-8"
        ) as file:

            data = json.load(file)

            if isinstance(data, dict):
                return data

            raise RuntimeError(
                "Sent log is not a valid JSON object."
            )

    except FileNotFoundError:
        return {}

    except json.JSONDecodeError as exc:

        raise RuntimeError(
            "Sent log is corrupted. Refusing to reset it "
            "because that could cause duplicate messages."
        ) from exc


def save_sent_log(data):

    directory = os.path.dirname(SENT_LOG_FILE)

    if directory:
        os.makedirs(directory, exist_ok=True)

    temporary = SENT_LOG_FILE + ".tmp"

    with open(
        temporary,
        "w",
        encoding="utf-8"
    ) as file:

        json.dump(
            data,
            file,
            indent=2
        )

    os.replace(
        temporary,
        SENT_LOG_FILE
    )


def make_sent_key(item, today):

    raw = (
        item["account_code"]
        + "|"
        + item["phone"]
        + "|"
        + today.isoformat()
    )

    return hashlib.sha256(
        raw.encode("utf-8")
    ).hexdigest()


# ==================================================
# SEND BIRTHDAY
# ==================================================

def send_birthday(item):

    if not BOT_API_TOKEN:
        raise RuntimeError(
            "BOT_API_TOKEN is missing."
        )

    payload = {
        "account_code": item["account_code"],
        "name": item["name"],
        "phone": item["phone"],
        "birthday_message": item["birthday_message"]
    }

    response = requests.post(
        BOT_URL,
        json=payload,
        headers={
            "Authorization": f"Bearer {BOT_API_TOKEN}",
            "Content-Type": "application/json"
        },
        timeout=90
    )

    try:
        result = response.json()

    except ValueError:
        result = {}

    if not response.ok or not result.get("ok"):

        raise RuntimeError(
            result.get(
                "error",
                f"Birthday API returned HTTP {response.status_code}"
            )
        )

    return result


# ==================================================
# DAILY BIRTHDAY SCAN
# ==================================================

def process_birthdays(dry_run=False):

    now = datetime.now(WAT)
    today = now.date()

    logger.info(
        "Checking birthdays for %s",
        today.isoformat()
    )

    rows = read_responses()

    if not rows:

        logger.info(
            "No spreadsheet responses found."
        )

        return

    # First row contains headers.
    responses = rows[1:]

    sent_log = load_sent_log()

    processed = 0
    skipped = 0
    failed = 0

    for row in responses:

        item = get_row_data(row)

        if not item:

            skipped += 1
            continue

        if not is_birthday_today(
            item["birthday"],
            today
        ):
            continue

        key = make_sent_key(
            item,
            today
        )

        if key in sent_log:

            logger.info(
                "Already processed: %s | %s",
                item["name"],
                item["account_code"]
            )

            continue

        if dry_run:

            logger.info(
                "[DRY RUN] Birthday: %s | Phone: %s | Account: %s",
                item["name"],
                item["phone"],
                item["account_code"]
            )

            processed += 1
            continue

        try:

            result = send_birthday(item)

            sent_log[key] = {
                "name": item["name"],
                "phone": item["phone"],
                "account_code": item["account_code"],
                "date": today.isoformat(),
                "sent_at": now.isoformat(),
                "announcements": result.get(
                    "announcements",
                    0
                )
            }

            save_sent_log(sent_log)

            processed += 1

            logger.info(
                "Birthday sent: %s | Account: %s | Groups: %s",
                item["name"],
                item["account_code"],
                result.get("announcements", 0)
            )

        except Exception as exc:

            failed += 1

            logger.exception(
                "Failed to send birthday for %s: %s",
                item["name"],
                exc
            )

            time.sleep(RETRY_SECONDS)

    logger.info(
        "Scan complete | Processed: %s | Skipped: %s | Failed: %s",
        processed,
        skipped,
        failed
    )


# ==================================================
# SCHEDULER
# ==================================================

def run_scheduler():

    logger.info(
        "Birthday Bot notifier started."
    )

    logger.info(
        "Sending hour: %02d:00 WAT",
        SEND_HOUR
    )

    logger.info(
        "Scan interval: %s seconds",
        CHECK_INTERVAL
    )

    logger.info(
        "Google Sheet range: %s",
        SHEET_RANGE
    )

    logger.info(
        "Internal Birthday API: %s",
        BOT_URL
    )

    last_scan = None

    while True:

        try:

            now = datetime.now(WAT)

            scan_due = (
                now.hour >= SEND_HOUR
                and (
                    last_scan is None
                    or now.timestamp() - last_scan >= CHECK_INTERVAL
                )
            )

            if scan_due:

                logger.info(
                    "Scheduled birthday scan started at %s",
                    now.isoformat()
                )

                process_birthdays()

                last_scan = datetime.now(WAT).timestamp()

        except HttpError as exc:

            logger.exception(
                "Google Sheets API error: %s",
                exc
            )

        except Exception as exc:

            logger.exception(
                "Notifier error: %s",
                exc
            )

        time.sleep(LOOP_SECONDS)


# ==================================================
# COMMAND LINE
# ==================================================

if __name__ == "__main__":

    parser = argparse.ArgumentParser(
        description="WhatsApp Birthday Bot notifier"
    )

    parser.add_argument(
        "--once",
        action="store_true",
        help="Run one birthday scan and exit."
    )

    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Scan without sending messages."
    )

    args = parser.parse_args()

    if args.once:

        process_birthdays(
            dry_run=args.dry_run
        )

    else:

        run_scheduler()
