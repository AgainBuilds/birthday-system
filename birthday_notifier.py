
"""
Multi-account WhatsApp Birthday Notifier.

Reads birthday submissions from Google Sheets.
Each submission belongs to a WhatsApp account identified by
its account code in column F.

For each account:
    1. Find birthdays due today.
    2. Collect appreciation messages belonging to that account.
    3. Send using that account's WhatsApp session.
    4. Move to the next account.

Sheet columns:
    A: Submission timestamp
    B: Name
    C: WhatsApp number
    D: Birthday appreciation message
    E: Birthday date
    F: Account code

Run:
    python birthday_notifier.py

Test without sending:
    python birthday_notifier.py --dry-run

Run once:
    python birthday_notifier.py --once
"""

import argparse
import calendar
import hashlib
import json
import logging
import os
import random
import re
import sys
import time

from datetime import date, datetime, timedelta, timezone
from pathlib import Path

import requests
from google.oauth2 import service_account
from googleapiclient.discovery import build


# ------------------------------------------------------------
# Configuration
# ------------------------------------------------------------

BASE_DIR = Path(__file__).resolve().parent

SERVICE_ACCOUNT_FILE = Path(
    os.getenv("GOOGLE_KEYS_FILE", BASE_DIR / "keys.json")
)

SPREADSHEET_ID = os.getenv(
    "SPREADSHEET_ID",
    "1JGSX6gBL1iDjQQhDEj9HvtolHqqSwWDBHzoZuy1xtcM"
)

SHEET_RANGE = os.getenv(
    "GOOGLE_SHEET_READ_RANGE",
    "A:F"
)

SCOPES = [
    "https://www.googleapis.com/auth/spreadsheets.readonly"
]

BOT_URL = os.getenv(
    "BOT_URL",
    "http://127.0.0.1:3000/send"
)

BOT_API_TOKEN = os.getenv("BOT_API_TOKEN", "")

DRY_RUN = (
    os.getenv("DRY_RUN", "false").strip().lower()
    in {"1", "true", "yes"}
)

SENT_LOG_FILE = Path(
    os.getenv("SENT_LOG_FILE", BASE_DIR / "sent_log.json")
)

WAT = timezone(timedelta(hours=1))

SEND_HOUR = 6

RETRY_SECONDS = 300

MAX_ONCE_ATTEMPTS = 12

LOOP_SECONDS = 30

PAUSE_BETWEEN_CELEBRANTS = (10, 20)

MAX_WISHES = 7

MAX_WISH_LENGTH = 500

# Google Sheets column positions (zero-based).
COL_NAME = 1
COL_PHONE = 2
COL_MESSAGE = 3
COL_BIRTHDAY = 4
COL_ACCOUNT_CODE = 5

# Ambiguous text dates:
# True  = 05/03/2000 means 5 March 2000.
# False = 05/03/2000 means May 3 2000.
DAY_FIRST = True


logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s %(levelname)s %(message)s",
    datefmt="%Y-%m-%d %H:%M:%S"
)

log = logging.getLogger("birthday")

SHEETS_EPOCH = date(1899, 12, 30)


# ------------------------------------------------------------
# Phone number handling
# ------------------------------------------------------------

def format_phone(raw):
    """
    Return international phone digits.

    Examples:
        08012345678  -> 2348012345678
        8012345678   -> 2348012345678
        2348012345678 -> 2348012345678
    """

    if raw is None or isinstance(raw, bool):
        return None

    if isinstance(raw, float) and raw.is_integer():
        raw = int(raw)

    digits = re.sub(r"\D", "", str(raw))

    if digits.startswith("0") and len(digits) == 11:
        return "234" + digits[1:]

    if len(digits) == 10:
        return "234" + digits

    if 11 <= len(digits) <= 15:
        return digits

    return None


# ------------------------------------------------------------
# Birthday date parsing
# ------------------------------------------------------------

_NAMED_FORMATS = [
    "%d %B %Y",
    "%d %b %Y",
    "%B %d %Y",
    "%b %d %Y",
    "%d-%b-%Y",
    "%d-%B-%Y",
    "%d %B",
    "%d %b",
    "%B %d",
    "%b %d",
]


def month_day(month, day):
    """
    Validate a month/day pair.
    Year 2000 allows February 29.
    """

    try:
        date(2000, month, day)
        return month, day

    except ValueError:
        return None


def parse_birthday(raw):
    """
    Return (month, day) or None.
    Supports Google Sheets serial dates and text dates.
    """

    if raw is None or isinstance(raw, bool):
        return None

    # Google Sheets date serial number.
    if isinstance(raw, (int, float)):
        if 1 <= raw < 100000:
            birthday = SHEETS_EPOCH + timedelta(days=int(raw))
            return birthday.month, birthday.day

        return None

    value = str(raw).strip()

    if not value:
        return None

    # ISO format: 2000-03-05.
    match = re.fullmatch(
        r"(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})",
        value
    )

    if match:
        return month_day(
            int(match.group(2)),
            int(match.group(3))
        )

    # Numeric format: 05/03/2000.
    match = re.fullmatch(
        r"(\d{1,2})[-/.](\d{1,2})(?:[-/.](\d{2,4}))?",
        value
    )

    if match:
        first = int(match.group(1))
        second = int(match.group(2))

        if first > 12:
            return month_day(second, first)

        if second > 12:
            return month_day(first, second)

        if DAY_FIRST:
            return month_day(second, first)

        return month_day(first, second)

    # Named dates: 5 March 2000, March 5, etc.
    cleaned = re.sub(
        r"(?<=\d)(st|nd|rd|th)\b",
        "",
        value,
        flags=re.I
    )

    cleaned = re.sub(r"[,.]", " ", cleaned)
    cleaned = re.sub(r"\s+", " ", cleaned).strip()

    for fmt in _NAMED_FORMATS:
        text_value = cleaned
        format_value = fmt

        if "%Y" not in fmt:
            text_value = cleaned + " 2000"
            format_value = fmt + " %Y"

        try:
            parsed = datetime.strptime(
                text_value,
                format_value
            )

            return parsed.month, parsed.day

        except ValueError:
            continue

    return None


def is_birthday_today(birthday, today):
    """
    Check if a birthday falls on today's date.

    February 29 birthdays are observed on February 28
    during non-leap years.
    """

    if (today.month, today.day) == birthday:
        return True

    return (
        birthday == (2, 29)
        and today.month == 2
        and today.day == 28
        and not calendar.isleap(today.year)
    )


# ------------------------------------------------------------
# Daily sent log
# ------------------------------------------------------------

def load_sent():
    try:
        values = json.loads(
            SENT_LOG_FILE.read_text(encoding="utf-8")
        )

        return set(values)

    except FileNotFoundError:
        return set()

    except (ValueError, OSError) as error:
        log.warning(
            "Could not read sent log: %s",
            error
        )

        return set()


def save_sent(sent, today):
    """
    Keep today's entries only.
    Writes atomically to avoid corrupting the log.
    """

    prefix = today.isoformat() + ":"

    keep = sorted(
        item for item in sent
        if item.startswith(prefix)
    )

    SENT_LOG_FILE.parent.mkdir(
        parents=True,
        exist_ok=True
    )

    temporary = SENT_LOG_FILE.with_suffix(".tmp")

    temporary.write_text(
        json.dumps(keep),
        encoding="utf-8"
    )

    os.replace(temporary, SENT_LOG_FILE)


# ------------------------------------------------------------
# Google Sheets
# ------------------------------------------------------------

_service = None


def get_service():
    global _service

    if _service is None:
        if not SERVICE_ACCOUNT_FILE.exists():
            raise FileNotFoundError(
                f"Google credentials file not found: "
                f"{SERVICE_ACCOUNT_FILE}"
            )

        credentials = (
            service_account.Credentials
            .from_service_account_file(
                str(SERVICE_ACCOUNT_FILE),
                scopes=SCOPES
            )
        )

        _service = build(
            "sheets",
            "v4",
            credentials=credentials,
            cache_discovery=False
        )

    return _service


def get_sheet_rows():
    """
    Retrieve all birthday records.
    """

    result = (
        get_service()
        .spreadsheets()
        .values()
        .get(
            spreadsheetId=SPREADSHEET_ID,
            range=SHEET_RANGE,
            valueRenderOption="UNFORMATTED_VALUE",
            dateTimeRenderOption="SERIAL_NUMBER"
        )
        .execute(num_retries=3)
    )

    return result.get("values", [])


# ------------------------------------------------------------
# Account grouping
# ------------------------------------------------------------

def parse_people(rows):
    """
    Group all valid records by account code.

    Returns:
        {
            "BD-XXXXXXXX": {
                "people": {...},
                "wishes": [...]
            }
        }

    A person's records are only associated with
    the WhatsApp account that submitted them.
    """

    accounts = {}

    for row_number, row in enumerate(rows, start=2):

        if len(row) <= COL_ACCOUNT_CODE:
            log.warning(
                "Row %d skipped: missing account code column.",
                row_number
            )
            continue

        name = str(row[COL_NAME]).strip()

        phone = format_phone(row[COL_PHONE])

        message = str(row[COL_MESSAGE]).strip()[
            :MAX_WISH_LENGTH
        ]

        birthday = parse_birthday(
            row[COL_BIRTHDAY]
        )

        account_code = str(
            row[COL_ACCOUNT_CODE]
        ).strip()

        if not account_code:
            log.warning(
                "Row %d skipped: missing account code.",
                row_number
            )
            continue

        if not name or not phone:
            log.warning(
                "Row %d skipped: invalid name or phone.",
                row_number
            )
            continue

        if birthday is None:
            log.warning(
                "Row %d (%s) skipped: invalid birthday.",
                row_number,
                name
            )
            continue

        account = accounts.setdefault(
            account_code,
            {
                "people": {},
                "wishes": [],
                "seen_wishes": set()
            }
        )

        account["people"].setdefault(
            phone,
            {
                "name": name,
                "phone": phone,
                "birthday": birthday,
                "account_code": account_code
            }
        )

        wish_key = (phone, message)

        if message and wish_key not in account["seen_wishes"]:
            account["seen_wishes"].add(wish_key)

            account["wishes"].append(
                {
                    "phone": phone,
                    "from": name,
                    "text": message
                }
            )

    # Remove internal duplicate-tracking sets.
    for account in accounts.values():
        account.pop("seen_wishes", None)

    return accounts


# ------------------------------------------------------------
# Appreciation message selection
# ------------------------------------------------------------

def pick_wishes(wishes, celebrant, today):
    """
    Select up to MAX_WISHES messages from other people
    under the same account code.
    """

    others = [
        wish
        for wish in wishes
        if wish["phone"] != celebrant["phone"]
    ]

    seed = (
        f'{today.isoformat()}:'
        f'{celebrant["account_code"]}:'
        f'{celebrant["phone"]}'
    )

    rng = random.Random(seed)

    chosen = rng.sample(
        others,
        min(MAX_WISHES, len(others))
    )

    return [
        {
            "from": wish["from"],
            "text": wish["text"]
        }
        for wish in chosen
    ]


# ------------------------------------------------------------
# WhatsApp bot communication
# ------------------------------------------------------------

def send_to_bot(celebrant, wishes):
    """
    Send a birthday request through the account code
    assigned to the submission.
    """

    payload = {
        "account_code": celebrant["account_code"],
        "name": celebrant["name"],
        "phone": celebrant["phone"],
        "messages": wishes
    }

    headers = {
        "Authorization": f"Bearer {BOT_API_TOKEN}"
    }

    try:
        response = requests.post(
            BOT_URL,
            json=payload,
            headers=headers,
            timeout=600
        )

        try:
            data = response.json()

        except ValueError:
            data = {}

        if response.ok and data.get("ok") is True:
            log.info(
                "Birthday sent for %s using account %s.",
                celebrant["name"],
                celebrant["account_code"]
            )

            return True

        log.error(
            "Bot refused %s (HTTP %s): %s",
            celebrant["name"],
            response.status_code,
            data or response.text[:200]
        )

    except requests.RequestException as error:
        log.error(
            "Could not reach bot for %s: %s",
            celebrant["name"],
            error
        )

    return False


# ------------------------------------------------------------
# Main birthday processing
# ------------------------------------------------------------

def check_birthdays(today, sent):
    """
    Process connected accounts one after another.

    Failed sends are counted and retried by the caller.
    """

    log.info(
        "Checking birthdays for %s.",
        today.strftime("%d %B")
    )

    rows = get_sheet_rows()

    if len(rows) < 2:
        log.info("No birthday records found.")
        return 0

    # Ignore the header row.
    accounts = parse_people(rows[1:])

    log.info(
        "Found %d account code(s).",
        len(accounts)
    )

    failed = 0

    # Process accounts sequentially.
    for account_code, account_data in accounts.items():

        log.info(
            "========================================"
        )

        log.info(
            "Processing account: %s",
            account_code
        )

        people = account_data["people"]
        wishes = account_data["wishes"]

        celebrants = [
            person
            for person in people.values()
            if is_birthday_today(
                person["birthday"],
                today
            )
        ]

        if not celebrants:
            log.info(
                "No birthdays today for account %s.",
                account_code
            )
            continue

        for celebrant in celebrants:

            phone_hash = hashlib.sha256(
                celebrant["phone"].encode("utf-8")
            ).hexdigest()

            key = (
                f'{today.isoformat()}:'
                f'{account_code}:'
                f'{phone_hash}'
            )

            if key in sent:
                log.info(
                    "Already processed %s under %s. Skipping.",
                    celebrant["name"],
                    account_code
                )
                continue

            selected_wishes = pick_wishes(
                wishes,
                celebrant,
                today
            )

            if DRY_RUN:
                log.info(
                    "DRY RUN: %s | Account: %s | "
                    "Messages: %d",
                    celebrant["name"],
                    account_code,
                    len(selected_wishes)
                )
                continue

            success = send_to_bot(
                celebrant,
                selected_wishes
            )

            if success:
                sent.add(key)
                save_sent(sent, today)

            else:
                failed += 1

            time.sleep(
                random.uniform(
                    *PAUSE_BETWEEN_CELEBRANTS
                )
            )

        log.info(
            "Finished processing account %s.",
            account_code
        )

    return failed


# ------------------------------------------------------------
# One-shot execution
# ------------------------------------------------------------

def run_once():
    """
    Run today's birthday check.
    Retry failed sends before exiting.
    """

    today = datetime.now(WAT).date()

    sent = load_sent()

    log.info(
        "One-shot notifier started for %s.",
        today.isoformat()
    )

    for attempt in range(
        1,
        MAX_ONCE_ATTEMPTS + 1
    ):

        try:
            failed = check_birthdays(
                today,
                sent
            )

        except Exception:
            log.exception(
                "Birthday check failed on attempt %d/%d.",
                attempt,
                MAX_ONCE_ATTEMPTS
            )

            failed = 1

        if failed == 0:
            log.info(
                "One-shot run completed successfully."
            )
            return 0

        if attempt < MAX_ONCE_ATTEMPTS:
            log.warning(
                "%d birthday send(s) failed. "
                "Retrying in %d seconds.",
                failed,
                RETRY_SECONDS
            )

            time.sleep(RETRY_SECONDS)

    log.error(
        "Giving up after %d attempts. "
        "Unsent birthdays can be retried by the next run.",
        MAX_ONCE_ATTEMPTS
    )

    return 1


# ------------------------------------------------------------
# Continuous execution
# ------------------------------------------------------------

def run_forever():
    """
    Keep checking the sheet.
    Send from 06:00 Lagos time onwards.
    """

    log.info(
        "Notifier started. Sending from %02d:00 WAT.",
        SEND_HOUR
    )

    sent = load_sent()

    last_done = None
    next_try = 0.0

    while True:

        now = datetime.now(WAT)
        today = now.date()

        if (
            last_done != today
            and now.hour >= SEND_HOUR
            and time.time() >= next_try
        ):

            try:
                failed = check_birthdays(
                    today,
                    sent
                )

            except Exception:
                log.exception(
                    "Birthday check failed."
                )

                failed = 1

            if failed:
                next_try = (
                    time.time() + RETRY_SECONDS
                )

                log.info(
                    "Retrying failed sends in %d seconds.",
                    RETRY_SECONDS
                )

            else:
                last_done = today

                log.info(
                    "Today's birthday processing is complete."
                )

        time.sleep(LOOP_SECONDS)


# ------------------------------------------------------------
# Program entry point
# ------------------------------------------------------------

def main():

    parser = argparse.ArgumentParser(
        description="Multi-account WhatsApp birthday notifier"
    )

    parser.add_argument(
        "--once",
        action="store_true",
        help="Check today's birthdays and exit."
    )

    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Check birthdays without sending messages."
    )

    args = parser.parse_args()

    global DRY_RUN

    DRY_RUN = DRY_RUN or args.dry_run

    if not BOT_API_TOKEN and not DRY_RUN:
        log.error(
            "BOT_API_TOKEN is not configured."
        )
        return 1

    if args.once:
        return run_once()

    run_forever()

    return 0


if __name__ == "__main__":

    try:
        sys.exit(main())

    except KeyboardInterrupt:
        log.info("Notifier stopped.")
        sys.exit(130)
