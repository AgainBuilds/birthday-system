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
    "'Form Responses 1'!A:Z"
)

GOOGLE_SERVICE_ACCOUNT_JSON = os.getenv(
    "GOOGLE_SERVICE_ACCOUNT_JSON",
    ""
)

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
# GOOGLE SHEETS AUTHENTICATION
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


# ==================================================
# DISCOVER AND READ RESPONSE TABS
# ==================================================

def read_responses():

    if not SPREADSHEET_ID:
        raise RuntimeError(
            "SPREADSHEET_ID is missing."
        )

    service = get_sheets_service()

    # Explicit ranges can still be supplied through Railway.
    explicit_ranges = os.getenv(
        "GOOGLE_SHEET_READ_RANGES",
        ""
    ).strip()

    if explicit_ranges:

        ranges = [
            value.strip()
            for value in explicit_ranges.split(";")
            if value.strip()
        ]

    else:

        # Discover actual tab names instead of assuming
        # that "Form Responses 2" exists.
        metadata = (
            service.spreadsheets()
            .get(
                spreadsheetId=SPREADSHEET_ID,
                fields="sheets.properties.title"
            )
            .execute()
        )

        available_tabs = [
            sheet.get("properties", {}).get("title", "")
            for sheet in metadata.get("sheets", [])
        ]

        logger.info(
            "Available spreadsheet tabs: %s",
            available_tabs
        )

        response_tab_names = [
            name
            for name in available_tabs
            if "form response" in name.lower()
        ]

        # Fallback for a custom-named response tab.
        if not response_tab_names:

            fallback = (
                SHEET_RANGE.split("!", 1)[0]
                .strip()
                .strip("'")
                .strip('"')
            )

            response_tab_names = [fallback]

        ranges = [
            "'" + name.replace("'", "''") + "'!A:Z"
            for name in response_tab_names
        ]

    if not ranges:

        logger.warning(
            "No Google Sheets response tabs were selected."
        )

        return []

    logger.info(
        "Reading Google Sheets ranges: %s",
        ", ".join(ranges)
    )

    # UNFORMATTED_VALUE returns actual date cells as serial
    # numbers, avoiding ambiguous formatted dates.
    result = (
        service.spreadsheets()
        .values()
        .batchGet(
            spreadsheetId=SPREADSHEET_ID,
            ranges=ranges,
            valueRenderOption="UNFORMATTED_VALUE"
        )
        .execute()
    )

    response_tabs = []

    for index, value_range in enumerate(
        result.get("valueRanges", [])
    ):

        rows = value_range.get("values", [])

        tab_range = value_range.get(
            "range",
            ranges[index]
        )

        tab_name = (
            tab_range.split("!", 1)[0]
            .strip("'")
            .strip('"')
            .replace("''", "'")
        )

        response_tabs.append(
            (tab_name, rows)
        )

    return response_tabs


# ==================================================
# DATE HANDLING
# ==================================================

def parse_birthday(value):

    if value is None:
        return None

    value = str(value).strip()

    if not value:
        return None

    # Google Sheets date serial number.
    try:

        serial = float(value)

        if 20000 <= serial <= 80000:

            return (
                date(1899, 12, 30)
                + timedelta(days=int(serial))
            )

    except ValueError:
        pass

    # Nigerian date strings are interpreted as DD/MM/YYYY.
    formats = [
        "%d/%m/%Y",
        "%d-%m-%Y",
        "%Y-%m-%d",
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

    logger.warning(
        "Could not parse birthday date: %r",
        value
    )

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
# HEADER-BASED COLUMN DETECTION
# ==================================================

def normalize_header(value):

    return re.sub(
        r"[^a-z0-9]+",
        " ",
        clean(value).lower()
    ).strip()


def find_column(headers, possible_names):

    normalized_headers = [
        normalize_header(value)
        for value in headers
    ]

    for name in possible_names:

        normalized_name = normalize_header(name)

        if normalized_name in normalized_headers:

            return normalized_headers.index(
                normalized_name
            )

    return None


# ==================================================
# GOOGLE SHEETS ROW PROCESSING
# ==================================================

def get_row_data(
    headers,
    row,
    sheet_name="unknown",
    row_number="?"
):

    """
    Reads columns by their header names.

    Each row is ONE birthday wish submission:

    - Full Name = the SENDER (the friend submitting the wish)
    - WhatsApp Number = the CELEBRANT receiving the wish
    - Message (required) = the wish text
    - Birthday Message (optional) = fallback wish text
    - Date of Birth + Account ID = celebrant details driving
      the group announcement

    Confirmed sheet structure:

    A = Timestamp
    B = Full Name (sender of the wish)
    C = WhatsApp Number (celebrant)
    D = Birthday Message (optional)
    E = Date of Birth
    F = Message (required, the wish)
    G = Account ID
    """

    row = list(row or [])

    def cell(index):

        if index is None or index >= len(row):
            return ""

        return clean(row[index])

    # Full Name on the form = the name of the person submitting
    # the wish (the sender).
    name_col = find_column(
        headers,
        [
            "Full Name",
            "Name"
        ]
    )

    phone_col = find_column(
        headers,
        [
            "WhatsApp Number",
            "Whatsapp Number",
            "Phone Number"
        ]
    )

    birthday_col = find_column(
        headers,
        [
            "Date of Birth",
            "Birthday",
            "Birth Date"
        ]
    )

    account_col = find_column(
        headers,
        [
            "Account ID",
            "Account Code"
        ]
    )

    # The required "Message" column is the wish text. Exact
    # normalized match ("message") never hits "Birthday Message"
    # ("birthday message"); the optional Birthday Message column
    # is only used as a fallback wish text.
    message_col = find_column(
        headers,
        [
            "Message",
            "Your message",
            "Birthday Message",
            "Your birthday message"
        ]
    )

    # Optional dedicated sender-name column, if one is ever added.
    sender_col = find_column(
        headers,
        [
            "Sender's Name",
            "Sender Name",
            "Name of Sender",
            "Your Name"
        ]
    )

    missing = [
        label
        for label, index in (
            ("Full Name", name_col),
            ("WhatsApp Number", phone_col),
            ("Date of Birth", birthday_col),
            ("Account ID", account_col)
        )
        if index is None
    ]

    if missing:

        logger.error(
            "Cannot read %s row %s: missing headers %s. "
            "Available headers: %s",
            sheet_name,
            row_number,
            ", ".join(missing),
            headers
        )

        return None

    name = cell(name_col)
    phone = cell(phone_col)

    raw_birthday = cell(birthday_col)
    birthday = parse_birthday(raw_birthday)

    birthday_message = cell(message_col)
    # Sender = whoever's name the wish was submitted under
    # (the Full Name on the form), unless a dedicated
    # sender-name column exists.
    sender_name = cell(sender_col) or name

    raw_account = cell(account_col)
    account_code = raw_account.upper()

    if not name or not phone:

        logger.warning(
            "Skipping %s row %s: missing name or phone.",
            sheet_name,
            row_number
        )

        return None

    if birthday is None:

        logger.warning(
            "Skipping %s row %s (%s): invalid date of birth: %r",
            sheet_name,
            row_number,
            name,
            raw_birthday
        )

        return None

    if not valid_account_code(account_code):

        logger.warning(
            "Skipping %s row %s (%s): invalid Account ID: %r",
            sheet_name,
            row_number,
            name,
            raw_account
        )

        return None

    return {
        "name": name,
        "phone": phone,
        "birthday": birthday,
        "birthday_message": birthday_message,
        "sender_name": sender_name,
        "account_code": account_code,
        "source_sheet": sheet_name,
        "source_row": row_number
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

        os.makedirs(
            directory,
            exist_ok=True
        )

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


def _hash(raw):

    return hashlib.sha256(
        raw.encode("utf-8")
    ).hexdigest()


# The GROUP ANNOUNCEMENT happens once per celebrant
# (per account, per day).
def make_announce_key(item, today):

    raw = (
        item["account_code"]
        + "|"
        + item["phone"]
        + "|"
        + today.isoformat()
        + "|announce"
    )

    return _hash(raw)


# Each PRIVATE wish is tracked individually, so wishes
# submitted later the same day are still delivered,
# while already-delivered wishes are never repeated.
def make_wish_key(item, today):

    raw = (
        item["account_code"]
        + "|"
        + item["phone"]
        + "|"
        + today.isoformat()
        + "|wish|"
        + item["birthday_message"].strip().lower()
        + "|"
        + item["sender_name"].strip().lower()
    )

    return _hash(raw)


# ==================================================
# SEND BIRTHDAY
# ==================================================

def send_birthday(item, wishes, announce):

    if not BOT_API_TOKEN:

        raise RuntimeError(
            "BOT_API_TOKEN is missing."
        )

    payload = {
        "account_code": item["account_code"],
        "name": item["name"],
        "phone": item["phone"],
        "announce": announce,
        "wishes": [
            {
                "message": wish["message"],
                "sender_name": wish["sender_name"]
            }
            for wish in wishes
        ]
    }

    response = requests.post(
        BOT_URL,
        json=payload,
        headers={
            "Authorization": f"Bearer {BOT_API_TOKEN}",
            "Content-Type": "application/json"
        },
        timeout=120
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

    logger.info(
        "Reading response tabs from spreadsheet: %s",
        SPREADSHEET_ID
    )

    response_tabs = read_responses()

    if not response_tabs:

        logger.info(
            "No spreadsheet responses found."
        )

        return

    sent_log = load_sent_log()

    # Avoid duplicate rows across response tabs.
    seen_keys_this_scan = set()

    # Group every matching row by (account, celebrant number):
    # one group announcement per celebrant, one private wish
    # per form submission.
    celebrants = {}

    skipped = 0
    birthday_matches = 0

    for sheet_name, rows in response_tabs:

        if not rows:

            logger.info(
                "Sheet %s is empty.",
                sheet_name
            )

            continue

        headers = rows[0]
        data_rows = rows[1:]

        logger.info(
            "Sheet %s contains %s response row(s).",
            sheet_name,
            len(data_rows)
        )

        logger.info(
            "Headers in %s: %s",
            sheet_name,
            headers
        )

        for row_number, row in enumerate(
            data_rows,
            start=2
        ):

            item = get_row_data(
                headers,
                row,
                sheet_name,
                row_number
            )

            if not item:

                skipped += 1
                continue

            if not is_birthday_today(
                item["birthday"],
                today
            ):
                continue

            birthday_matches += 1

            group_key = (
                item["account_code"]
                + "|"
                + item["phone"]
            )

            entry = celebrants.setdefault(
                group_key,
                {
                    "item": item,
                    "wishes": []
                }
            )

            wish = {
                "message": item["birthday_message"],
                "sender_name": item["sender_name"]
            }

            wish_key = make_wish_key(item, today)

            if wish_key in seen_keys_this_scan:

                logger.info(
                    "Duplicate wish ignored: %s | Account: %s",
                    item["name"],
                    item["account_code"]
                )

                continue

            seen_keys_this_scan.add(wish_key)

            entry["wishes"].append(
                {
                    "wish": wish,
                    "key": wish_key,
                    "sheet": sheet_name,
                    "row": row_number
                }
            )

            logger.info(
                "BIRTHDAY MATCH | Name: %s | DOB: %s | "
                "Account: %s | Sheet: %s | Row: %s",
                item["name"],
                item["birthday"].isoformat(),
                item["account_code"],
                sheet_name,
                row_number
            )

    logger.info(
        "SCAN COLLECTED | Birthday matches: %s | "
        "Celebrants: %s | Skipped rows: %s",
        birthday_matches,
        len(celebrants),
        skipped
    )

    processed = 0
    failed = 0

    for group_key, entry in celebrants.items():

        item = entry["item"]

        announce_key = make_announce_key(item, today)
        announce_pending = announce_key not in sent_log

        pending_wishes = [
            wish_entry
            for wish_entry in entry["wishes"]
            if wish_entry["key"] not in sent_log
        ]

        if not announce_pending and not pending_wishes:

            logger.info(
                "Already processed today: %s | Account: %s",
                item["name"],
                item["account_code"]
            )

            continue

        if dry_run:

            logger.info(
                "[DRY RUN] Would process %s | Phone: %s | "
                "Account: %s | Group announcement: %s | "
                "Private wishes: %s",
                item["name"],
                item["phone"],
                item["account_code"],
                "yes" if announce_pending else "no",
                len(pending_wishes)
            )

            processed += 1
            continue

        try:

            result = send_birthday(
                item,
                [w["wish"] for w in pending_wishes],
                announce_pending
            )

            now_sent = datetime.now(WAT).isoformat()

            if announce_pending:

                sent_log[announce_key] = {
                    "type": "group_announcement",
                    "name": item["name"],
                    "phone": item["phone"],
                    "account_code": item["account_code"],
                    "date": today.isoformat(),
                    "sent_at": now_sent,
                    "source_sheet": item["source_sheet"],
                    "source_row": item["source_row"],
                    "announcements": result.get(
                        "announcements",
                        0
                    )
                }

            for wish_entry in pending_wishes:

                sent_log[wish_entry["key"]] = {
                    "type": "private_wish",
                    "name": item["name"],
                    "phone": item["phone"],
                    "account_code": item["account_code"],
                    "date": today.isoformat(),
                    "sent_at": now_sent,
                    "sender_name": wish_entry["wish"]["sender_name"],
                    "source_sheet": wish_entry["sheet"],
                    "source_row": wish_entry["row"]
                }

            save_sent_log(sent_log)

            processed += 1

            logger.info(
                "Birthday sent: %s | Account: %s | "
                "Groups: %s | Wishes delivered: %s | "
                "Wishes failed: %s",
                item["name"],
                item["account_code"],
                result.get("announcements", 0),
                result.get("wishes_sent", 0),
                result.get("wishes_failed", 0)
            )

        except Exception as exc:

            failed += 1

            logger.exception(
                "Failed to send birthday for %s "
                "(%s row %s): %s",
                item["name"],
                item["source_sheet"],
                item["source_row"],
                exc
            )

            time.sleep(RETRY_SECONDS)

    logger.info(
        "SCAN COMPLETE | Birthday matches: %s | "
        "Celebrants processed: %s | Skipped rows: %s | Failed: %s",
        birthday_matches,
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
        "Google Sheets spreadsheet ID: %s",
        SPREADSHEET_ID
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
