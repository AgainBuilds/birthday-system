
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

BASE_DIR = Path(__file__).resolve().parent

SPREADSHEET_ID = os.getenv(
    "SPREADSHEET_ID",
    os.getenv("GOOGLE_SHEET_ID", "")
)

SHEET_RANGE = os.getenv(
    "GOOGLE_SHEET_READ_RANGE",
    "'Form Responses 1'!A:F"
)

SERVICE_ACCOUNT_FILE = Path(
    os.getenv("GOOGLE_KEYS_FILE", str(BASE_DIR / "keys.json"))
)

SERVICE_ACCOUNT_JSON = os.getenv(
    "GOOGLE_SERVICE_ACCOUNT_JSON", ""
).strip()

SCOPES = [
    "https://www.googleapis.com/auth/spreadsheets.readonly"
]

BOT_URL = os.getenv(
    "BOT_URL", "http://127.0.0.1:3000/send"
)

BOT_API_TOKEN = os.getenv("BOT_API_TOKEN", "")

SENT_LOG_FILE = Path(
    os.getenv("SENT_LOG_FILE", "/data/sent_log.json")
)

WAT = timezone(timedelta(hours=1))

SEND_HOUR = int(os.getenv("SEND_HOUR", "6"))
RETRY_SECONDS = int(os.getenv("RETRY_SECONDS", "300"))
LOOP_SECONDS = int(os.getenv("LOOP_SECONDS", "60"))
CHECK_INTERVAL_SECONDS = int(
    os.getenv("CHECK_INTERVAL_SECONDS", "300")
)

DRY_RUN_DEFAULT = os.getenv(
    "DRY_RUN", "false"
).lower() in {"1", "true", "yes"}

MAX_WISHES = 7
MAX_WISH_LENGTH = 500
PAUSE_BETWEEN_CELEBRANTS = (5, 12)

SHEETS_EPOCH = date(1899, 12, 30)

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s %(levelname)s %(message)s",
    datefmt="%Y-%m-%d %H:%M:%S"
)

log = logging.getLogger("birthday")
_service = None


def format_phone(raw):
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


def month_day(month, day_value):
    try:
        date(2000, month, day_value)
        return month, day_value
    except ValueError:
        return None


def parse_birthday(raw):
    if raw is None or isinstance(raw, bool):
        return None

    if isinstance(raw, (int, float)):
        if 1 <= raw < 100000:
            parsed = SHEETS_EPOCH + timedelta(days=int(raw))
            return parsed.month, parsed.day
        return None

    value = str(raw).strip()

    if not value:
        return None

    iso = re.fullmatch(
        r"(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})",
        value
    )

    if iso:
        return month_day(
            int(iso.group(2)),
            int(iso.group(3))
        )

    numeric = re.fullmatch(
        r"(\d{1,2})[-/.](\d{1,2})(?:[-/.](\d{2,4}))?",
        value
    )

    if numeric:
        first = int(numeric.group(1))
        second = int(numeric.group(2))

        if first > 12:
            return month_day(second, first)

        if second > 12:
            return month_day(first, second)

        return month_day(second, first)

    cleaned = re.sub(
        r"(?<=\d)(st|nd|rd|th)\b",
        "",
        value,
        flags=re.I
    )

    cleaned = re.sub(r"[,.]", " ", cleaned)
    cleaned = re.sub(r"\s+", " ", cleaned).strip()

    formats = [
        "%d %B %Y",
        "%d %b %Y",
        "%B %d %Y",
        "%b %d %Y",
        "%d-%b-%Y",
        "%d-%B-%Y",
        "%d %B",
        "%d %b",
        "%B %d",
        "%b %d"
    ]

    for fmt in formats:
        try:
            if "%Y" in fmt:
                parsed = datetime.strptime(cleaned, fmt)
            else:
                parsed = datetime.strptime(
                    cleaned + " 2000",
                    fmt + " %Y"
                )

            return parsed.month, parsed.day

        except ValueError:
            continue

    return None


def is_birthday_today(birthday, today):
    if birthday == (today.month, today.day):
        return True

    return (
        birthday == (2, 29)
        and today.month == 2
        and today.day == 28
        and not calendar.isleap(today.year)
    )


def load_sent():
    try:
        values = json.loads(
            SENT_LOG_FILE.read_text(encoding="utf-8")
        )

        return set(values if isinstance(values, list) else [])

    except FileNotFoundError:
        return set()

    except (ValueError, OSError) as error:
        log.warning("Could not read sent log: %s", error)
        return set()


def save_sent(sent, today):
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


def get_service():
    global _service

    if _service is not None:
        return _service

    if SERVICE_ACCOUNT_JSON:
        info = json.loads(SERVICE_ACCOUNT_JSON)

        credentials = (
            service_account.Credentials
            .from_service_account_info(
                info,
                scopes=SCOPES
            )
        )

    else:
        if not SERVICE_ACCOUNT_FILE.exists():
            raise FileNotFoundError(
                "Google credentials missing. Set "
                "GOOGLE_SERVICE_ACCOUNT_JSON in Railway."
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


def parse_people(rows):
    accounts = {}

    for row_number, row in enumerate(rows, start=2):

        if len(row) < 6:
            log.warning(
                "Row %d skipped: missing Account ID.",
                row_number
            )
            continue

        name = str(
            row[1] if len(row) > 1 else ""
        ).strip()

        # This is the CELEBRANT'S number.
        celebrant_phone = format_phone(
            row[2] if len(row) > 2 else None
        )

        message = str(
            row[3] if len(row) > 3 else ""
        ).strip()[:MAX_WISH_LENGTH]

        birthday = parse_birthday(
            row[4] if len(row) > 4 else None
        )

        account_code = str(
            row[5] if len(row) > 5 else ""
        ).strip().upper()

        if not re.fullmatch(
            r"BB-[A-F0-9]{8}",
            account_code
        ):
            log.warning(
                "Row %d skipped: invalid Account ID.",
                row_number
            )
            continue

        if not name or not celebrant_phone:
            log.warning(
                "Row %d skipped: invalid celebrant details.",
                row_number
            )
            continue

        if birthday is None:
            log.warning(
                "Row %d skipped: invalid birthday.",
                row_number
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
            celebrant_phone,
            {
                "name": name,
                "phone": celebrant_phone,
                "birthday": birthday,
                "account_code": account_code
            }
        )

        key = (celebrant_phone, message)

        if message and key not in account["seen_wishes"]:
            account["seen_wishes"].add(key)

            account["wishes"].append({
                "phone": celebrant_phone,
                "from": name,
                "text": message
            })

    for account in accounts.values():
        account.pop("seen_wishes", None)

    return accounts


def pick_wishes(wishes, celebrant, today):
    others = [
        wish for wish in wishes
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
            "from": item["from"],
            "text": item["text"]
        }
        for item in chosen
    ]


def send_to_bot(celebrant, wishes):
    payload = {
        "account_code": celebrant["account_code"],
        "name": celebrant["name"],
        "phone": celebrant["phone"],
        "messages": wishes
    }

    try:
        response = requests.post(
            BOT_URL,
            json=payload,
            headers={
                "Authorization": f"Bearer {BOT_API_TOKEN}"
            },
            timeout=600
        )

        try:
            result = response.json()
        except ValueError:
            result = {}

        if response.ok and result.get("ok") is True:
            log.info(
                "Sent birthday to %s using account %s. "
                "Group announcements: %s",
                celebrant["name"],
                celebrant["account_code"],
                result.get("announcements", 0)
            )
            return True

        log.error(
            "Send failed for %s: HTTP %s %s",
            celebrant["name"],
            response.status_code,
            result or response.text[:300]
        )

    except requests.RequestException as error:
        log.error(
            "Could not reach bot for %s: %s",
            celebrant["name"],
            error
        )

    return False


def check_birthdays(today, sent, dry_run=False):
    log.info(
        "Checking birthdays for %s.",
        today.strftime("%d %B %Y")
    )

    rows = get_sheet_rows()

    if not rows or len(rows) == 1:
        log.info("No birthday submissions yet.")
        return 0

    accounts = parse_people(rows[1:])

    log.info(
        "Found %d Account ID(s).",
        len(accounts)
    )

    failed = 0

    for account_code, data in accounts.items():

        log.info("Processing account %s.", account_code)

        celebrants = [
            person
            for person in data["people"].values()
            if is_birthday_today(
                person["birthday"],
                today
            )
        ]

        if not celebrants:
            log.info(
                "No birthdays today for %s.",
                account_code
            )
            continue

        for celebrant in celebrants:

            phone_hash = hashlib.sha256(
                celebrant["phone"].encode("utf-8")
            ).hexdigest()

            sent_key = (
                f'{today.isoformat()}:'
                f'{account_code}:'
                f'{phone_hash}'
            )

            if sent_key in sent:
                log.info(
                    "Already processed %s. Skipping.",
                    celebrant["name"]
                )
                continue

            wishes = pick_wishes(
                data["wishes"],
                celebrant,
                today
            )

            if dry_run:
                log.info(
                    "DRY RUN: %s | %s | %d wishes",
                    celebrant["name"],
                    account_code,
                    len(wishes)
                )
                continue

            if send_to_bot(celebrant, wishes):
                sent.add(sent_key)
                save_sent(sent, today)
            else:
                failed += 1

            time.sleep(
                random.uniform(
                    *PAUSE_BETWEEN_CELEBRANTS
                )
            )

        log.info("Finished account %s.", account_code)

    return failed


def run_once(dry_run=False):
    today = datetime.now(WAT).date()
    sent = load_sent()

    for attempt in range(1, 13):

        try:
            failed = check_birthdays(
                today,
                sent,
                dry_run=dry_run
            )

        except Exception:
            log.exception(
                "Birthday check failed on attempt %d/12.",
                attempt
            )
            failed = 1

        if failed == 0:
            log.info("One-shot check completed.")
            return 0

        if attempt < 12:
            log.warning(
                "%d send(s) failed; retrying in %d seconds.",
                failed,
                RETRY_SECONDS
            )
            time.sleep(RETRY_SECONDS)

    return 1


def run_forever(dry_run=False):
    log.info(
        "Notifier started. Checks begin at %02d:00 WAT.",
        SEND_HOUR
    )

    sent = load_sent()
    next_check = 0.0

    check_interval = max(
        60,
        CHECK_INTERVAL_SECONDS
    )

    while True:
        now = datetime.now(WAT)
        today = now.date()

        # Scan repeatedly after 06:00.
        # This catches birthday registrations submitted later.
        # Sent log prevents repeated sends.

        if (
            now.hour >= SEND_HOUR
            and time.time() >= next_check
        ):

            try:
                failed = check_birthdays(
                    today,
                    sent,
                    dry_run=dry_run
                )

            except Exception:
                log.exception("Birthday check failed.")
                failed = 1

            if failed:
                next_check = time.time() + RETRY_SECONDS

                log.warning(
                    "Retrying in %d seconds.",
                    RETRY_SECONDS
                )

            else:
                next_check = time.time() + check_interval

                log.info(
                    "Birthday scan complete. Next scan in %d seconds.",
                    check_interval
                )

        time.sleep(LOOP_SECONDS)


def main():
    parser = argparse.ArgumentParser()

    parser.add_argument(
        "--once",
        action="store_true"
    )

    parser.add_argument(
        "--dry-run",
        action="store_true"
    )

    args = parser.parse_args()

    dry_run = DRY_RUN_DEFAULT or args.dry_run

    if not dry_run and not BOT_API_TOKEN:
        log.error("BOT_API_TOKEN is not configured.")
        return 1

    if args.once:
        return run_once(dry_run=dry_run)

    run_forever(dry_run=dry_run)
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        log.info("Notifier stopped.")
        sys.exit(130)
