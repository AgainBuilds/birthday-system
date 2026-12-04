"""
Birthday notifier.

Reads birthdays from a Google Sheet and, once a day at SEND_HOUR (Lagos time),
asks the local WhatsApp bot (bot.js) to wish each celebrant.

Sheet layout (row 1 is a header):
    A: anything (e.g. form timestamp)   B: name   C: phone
    D: birthday message                 E: birthday date

Run:  python3 birthday_notifier.py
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

# ---------------------------------------------------------------- config ----
BASE_DIR = Path(__file__).resolve().parent
SERVICE_ACCOUNT_FILE = Path(os.getenv("GOOGLE_KEYS_FILE", BASE_DIR / "keys.json"))
SPREADSHEET_ID = os.getenv("SPREADSHEET_ID", "1JGSX6gBL1iDjQQhDEj9HvtolHqqSwWDBHzoZuy1xtcM")
SHEET_RANGE = "A:E"
SCOPES = ["https://www.googleapis.com/auth/spreadsheets.readonly"]

BOT_URL = os.getenv("BOT_URL", "http://127.0.0.1:3000/send")
BOT_API_TOKEN = os.getenv("BOT_API_TOKEN", "")
DRY_RUN = os.getenv("DRY_RUN", "false").strip().lower() in {"1", "true", "yes"}
SENT_LOG_FILE = Path(os.getenv("SENT_LOG_FILE", BASE_DIR / "sent_log.json"))

WAT = timezone(timedelta(hours=1))   # Africa/Lagos, no daylight saving
SEND_HOUR = 6                        # send from 6:00 WAT onwards
RETRY_SECONDS = 300                  # wait before retrying after a failure
MAX_ONCE_ATTEMPTS = 12               # one run can retry for up to about an hour
LOOP_SECONDS = 30                    # used only by the always-running local mode
PAUSE_BETWEEN_CELEBRANTS = (10, 20)  # random pause in seconds, avoids bursts
MAX_WISHES = 7
MAX_WISH_LENGTH = 500

# Column positions (0-based)
COL_NAME, COL_PHONE, COL_MESSAGE, COL_BIRTHDAY = 1, 2, 3, 4

# Used only for text dates that are ambiguous, e.g. "05/03/2000".
# True  -> 5 March (day first, the Nigerian convention)
# False -> May 3   (month first)
# Real date cells in the sheet are read as exact dates and never need this.
DAY_FIRST = True

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s %(levelname)s %(message)s",
    datefmt="%Y-%m-%d %H:%M:%S",
)
log = logging.getLogger("birthday")

SHEETS_EPOCH = date(1899, 12, 30)  # day 0 of Google Sheets / Excel serial dates


# ---------------------------------------------------------------- phones ----
def format_phone(raw):
    """Return digits in international format (e.g. 2348012345678) or None."""
    if raw is None or isinstance(raw, bool):
        return None
    if isinstance(raw, float) and raw.is_integer():
        raw = int(raw)  # numeric cells arrive as 8012345678.0
    digits = re.sub(r"\D", "", str(raw))

    if digits.startswith("0") and len(digits) == 11:   # 08012345678
        return "234" + digits[1:]
    if len(digits) == 10:                              # 8012345678 (leading 0 lost)
        return "234" + digits
    if 11 <= len(digits) <= 15:                        # already international
        return digits
    return None


# ----------------------------------------------------------------- dates ----
_NAMED_FORMATS = [
    "%d %B %Y", "%d %b %Y", "%B %d %Y", "%b %d %Y",
    "%d-%b-%Y", "%d-%B-%Y",
    "%d %B", "%d %b", "%B %d", "%b %d",
]


def _month_day(month, day):
    """Validate month/day. 2000 is a leap year so Feb 29 is accepted."""
    try:
        date(2000, month, day)
        return (month, day)
    except ValueError:
        return None


def parse_birthday(raw):
    """Return (month, day) from a sheet cell, or None if unreadable."""
    if raw is None or isinstance(raw, bool):
        return None

    # Real date cells come back as serial numbers (locale independent).
    if isinstance(raw, (int, float)):
        if 1 <= raw < 100000:
            d = SHEETS_EPOCH + timedelta(days=int(raw))
            return (d.month, d.day)
        return None

    s = str(raw).strip()
    if not s:
        return None

    # 2000-03-05, 2000/3/5
    m = re.fullmatch(r"(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})", s)
    if m:
        return _month_day(int(m.group(2)), int(m.group(3)))

    # 05/03/2000, 5-3-00, 05/03
    m = re.fullmatch(r"(\d{1,2})[-/.](\d{1,2})(?:[-/.](\d{2,4}))?", s)
    if m:
        a, b = int(m.group(1)), int(m.group(2))
        if a > 12:                       # must be day/month
            return _month_day(b, a)
        if b > 12:                       # must be month/day
            return _month_day(a, b)
        return _month_day(b, a) if DAY_FIRST else _month_day(a, b)

    # "5 March 2000", "March 5, 2000", "5th Mar", ...
    cleaned = re.sub(r"(?<=\d)(st|nd|rd|th)\b", "", s, flags=re.I)
    cleaned = re.sub(r"[,.]", " ", cleaned)
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    for fmt in _NAMED_FORMATS:
        text, f = cleaned, fmt
        if "%Y" not in f:
            text, f = cleaned + " 2000", fmt + " %Y"
        try:
            d = datetime.strptime(text, f)
            return (d.month, d.day)
        except ValueError:
            continue
    return None


def is_birthday_today(birthday, today):
    if (today.month, today.day) == birthday:
        return True
    # Feb 29 people celebrate on Feb 28 in non-leap years.
    return (
        birthday == (2, 29)
        and (today.month, today.day) == (2, 28)
        and not calendar.isleap(today.year)
    )


# ------------------------------------------------------------- sent log -----
def load_sent():
    try:
        return set(json.loads(SENT_LOG_FILE.read_text(encoding="utf-8")))
    except FileNotFoundError:
        return set()
    except (ValueError, OSError) as e:
        log.warning("Could not read %s (%s). Starting with an empty log.", SENT_LOG_FILE.name, e)
        return set()


def save_sent(sent, today):
    """Persist today's entries only, so the file never grows."""
    prefix = today.isoformat() + ":"
    keep = sorted(k for k in sent if k.startswith(prefix))
    tmp = SENT_LOG_FILE.with_suffix(".tmp")
    tmp.write_text(json.dumps(keep), encoding="utf-8")
    os.replace(tmp, SENT_LOG_FILE)  # atomic, safe against crashes mid-write


# ---------------------------------------------------------------- sheets ----
_service = None


def get_service():
    global _service
    if _service is None:
        creds = service_account.Credentials.from_service_account_file(
            str(SERVICE_ACCOUNT_FILE), scopes=SCOPES
        )
        _service = build("sheets", "v4", credentials=creds, cache_discovery=False)
    return _service


def get_sheet_rows():
    result = (
        get_service()
        .spreadsheets()
        .values()
        .get(
            spreadsheetId=SPREADSHEET_ID,
            range=SHEET_RANGE,
            valueRenderOption="UNFORMATTED_VALUE",   # raw numbers, no locale formatting
            dateTimeRenderOption="SERIAL_NUMBER",    # dates as exact serial numbers
        )
        .execute(num_retries=3)
    )
    return result.get("values", [])


def parse_people(rows):
    """Return (people, wishes) from raw sheet rows (header already removed)."""
    people = {}      # phone -> person (first row wins if someone submits twice)
    wishes = []
    seen_wishes = set()

    for number, row in enumerate(rows, start=2):  # row 1 is the header
        if len(row) <= COL_BIRTHDAY:
            continue  # no birthday cell, nothing to do

        name = str(row[COL_NAME]).strip()
        phone = format_phone(row[COL_PHONE])
        message = str(row[COL_MESSAGE]).strip()[:MAX_WISH_LENGTH]
        birthday = parse_birthday(row[COL_BIRTHDAY])

        if not name or not phone:
            log.warning("Row %d skipped: missing name or invalid phone.", number)
            continue
        if birthday is None:
            log.warning("Row %d (%s) skipped: unreadable birthday %r.", number, name, row[COL_BIRTHDAY])
            continue

        people.setdefault(phone, {"name": name, "phone": phone, "birthday": birthday})

        if message and (phone, message) not in seen_wishes:
            seen_wishes.add((phone, message))
            wishes.append({"phone": phone, "from": name, "text": message})

    return people, wishes


def pick_wishes(wishes, celebrant, today):
    """Up to MAX_WISHES messages from other people. Stable for a given day, so
    a retry sends the same selection."""
    others = [w for w in wishes if w["phone"] != celebrant["phone"]]
    rng = random.Random(f"{today.isoformat()}:{celebrant['phone']}")
    chosen = rng.sample(others, min(MAX_WISHES, len(others)))
    return [{"from": w["from"], "text": w["text"]} for w in chosen]


# ------------------------------------------------------------------- bot ----
def send_to_bot(celebrant, wishes):
    payload = {"name": celebrant["name"], "phone": celebrant["phone"], "messages": wishes}
    try:
        headers = {"Authorization": f"Bearer {BOT_API_TOKEN}"} if BOT_API_TOKEN else {}
        response = requests.post(BOT_URL, json=payload, headers=headers, timeout=600)
        try:
            data = response.json()
        except ValueError:
            data = {}
        if response.ok and data.get("status") == "success":
            log.info("Sent for %s: %s", celebrant["name"], data)
            return True
        log.error("Bot refused %s (HTTP %s): %s", celebrant["name"], response.status_code, data or response.text[:200])
    except requests.RequestException as e:
        log.error("Could not reach bot for %s: %s", celebrant["name"], e)
    return False


# ------------------------------------------------------------------ main ----
def check_birthdays(today, sent):
    """Returns how many celebrants still need a retry."""
    log.info("Checking birthdays for %s", today.strftime("%d %B"))
    rows = get_sheet_rows()
    if len(rows) < 2:
        log.info("No data rows in sheet.")
        return 0

    people, wishes = parse_people(rows[1:])
    log.info("Parsed %d people and %d messages.", len(people), len(wishes))

    celebrants = [p for p in people.values() if is_birthday_today(p["birthday"], today)]
    if not celebrants:
        log.info("No birthdays today.")
        return 0

    failed = 0
    for celebrant in celebrants:
        phone_hash = hashlib.sha256(celebrant["phone"].encode("utf-8")).hexdigest()
        key = f"{today.isoformat()}:{phone_hash}"
        if key in sent:
            log.info("Already sent for %s, skipping.", celebrant["name"])
            continue

        selected_wishes = pick_wishes(wishes, celebrant, today)
        if DRY_RUN:
            log.info(
                "DRY RUN: would send birthday message for %s (%d friend message(s)); no message sent.",
                celebrant["name"], len(selected_wishes)
            )
            continue

        if send_to_bot(celebrant, selected_wishes):
            sent.add(key)
            save_sent(sent, today)
        else:
            failed += 1

        time.sleep(random.uniform(*PAUSE_BETWEEN_CELEBRANTS))
    return failed


def run_once():
    """Run today's check, retry failures, then exit (for GitHub Actions/Cron)."""
    today = datetime.now(WAT).date()
    sent = load_sent()
    log.info("One-shot notifier started for %s (06:00 WAT schedule).", today.isoformat())

    for attempt in range(1, MAX_ONCE_ATTEMPTS + 1):
        try:
            failed = check_birthdays(today, sent)
        except Exception:
            log.exception("Birthday check failed on attempt %d/%d.", attempt, MAX_ONCE_ATTEMPTS)
            failed = 1

        if failed == 0:
            log.info("One-shot run completed successfully.")
            return 0

        if attempt < MAX_ONCE_ATTEMPTS:
            log.warning(
                "%d celebrant(s) still need a retry. Attempt %d/%d; retrying in %d seconds.",
                failed, attempt, MAX_ONCE_ATTEMPTS, RETRY_SECONDS
            )
            time.sleep(RETRY_SECONDS)

    log.error("Giving up after %d attempts. Unsent celebrants will be retried by the next workflow run.", MAX_ONCE_ATTEMPTS)
    return 1


def run_forever():
    """Original always-running mode, retained for local/server deployments."""
    log.info("Notifier started. Will send from %02d:00 WAT.", SEND_HOUR)
    sent = load_sent()
    last_done = None
    next_try = 0.0

    while True:
        now = datetime.now(WAT)
        today = now.date()

        if last_done != today and now.hour >= SEND_HOUR and time.time() >= next_try:
            try:
                failed = check_birthdays(today, sent)
            except Exception:
                log.exception("Check failed.")
                failed = 1
            if failed:
                next_try = time.time() + RETRY_SECONDS
                log.info("Retrying in %d seconds.", RETRY_SECONDS)
            else:
                last_done = today
                log.info("Done for today. Waiting for tomorrow.")

        time.sleep(LOOP_SECONDS)


def main():
    parser = argparse.ArgumentParser(description="Birthday WhatsApp notifier")
    parser.add_argument(
        "--once", action="store_true",
        help="check today's birthdays, retry failures, and exit (for scheduled runners)"
    )
    parser.add_argument(
        "--dry-run", action="store_true",
        help="read and report today's birthday messages without sending or marking them sent"
    )
    args = parser.parse_args()
    global DRY_RUN
    DRY_RUN = DRY_RUN or args.dry_run
    if args.once:
        return run_once()
    run_forever()
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        log.info("Stopped.")
        sys.exit(130)
