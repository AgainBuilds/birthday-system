"use strict";

const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const pino = require("pino");

let makeWASocket;
let useMultiFileAuthState;
let DisconnectReason;
let Browsers;
let baileysLoadPromise = null;

async function loadBaileys() {
  if (makeWASocket && useMultiFileAuthState && DisconnectReason) return;

  if (!baileysLoadPromise) {
    baileysLoadPromise = import("@whiskeysockets/baileys")
      .then(module => {
        makeWASocket = module.default;
        useMultiFileAuthState = module.useMultiFileAuthState;
        DisconnectReason = module.DisconnectReason;
        Browsers = module.Browsers;

        if (
          typeof makeWASocket !== "function" ||
          typeof useMultiFileAuthState !== "function" ||
          !DisconnectReason ||
          !Browsers
        ) {
          throw new Error("Baileys loaded, but required exports are missing.");
        }
      })
      .catch(error => {
        baileysLoadPromise = null;
        throw error;
      });
  }

  await baileysLoadPromise;
}

const PORT = Number(process.env.PORT || 3000);
const HOST = "0.0.0.0";

const AUTH_DIR = path.resolve(
  process.env.AUTH_DIR || "/data/auth_info"
);

const REGISTRY_FILE = path.join(AUTH_DIR, "accounts.json");
const BOT_API_TOKEN = process.env.BOT_API_TOKEN || "";

const FORM_URL =
  process.env.GOOGLE_FORM_URL ||
  "https://docs.google.com/forms/d/e/1FAIpQLSeK4PdeWZpXF8gwoLZNCAkkR7cBO0VWItSf2NkE0J2ZpZpRRA/viewform";

const FORM_ACCOUNT_ENTRY =
  process.env.GOOGLE_FORM_ACCOUNT_ENTRY || "entry.2034962462";

// Group announcement allowlist. Comma-separated group NAMES and/or
// group JIDs. While set, announcements go ONLY to these groups
// (names matched case-insensitively after trimming). Leave the env
// empty to announce in every group that passes the both-members rule.
const ANNOUNCEMENT_GROUPS = (
  process.env.BOT_ANNOUNCEMENT_GROUPS ||
  "Strictly for project testing🥲"
)
  .split(",")
  .map(x => x.trim().toLowerCase())
  .filter(Boolean);

const MAX_BODY_SIZE = 32 * 1024;
const PAIR_LIMIT = Number(process.env.PAIRING_LIMIT_PER_HOUR || 5);
const PAIR_WINDOW_MS = 60 * 60 * 1000;

// Minimum delay between pairing-code requests for the SAME account.
// Prevents hammering WhatsApp when a client retries quickly.
const PAIR_REQUEST_COOLDOWN_MS = 90 * 1000;

// How long to wait for a socket to reach a pairing-capable state.
const PAIRING_READY_TIMEOUT_MS = 20000;

const ALLOWED_ORIGINS = (
  process.env.FRONTEND_ORIGINS ||
  "https://againbuilds.github.io"
)
  .split(",")
  .map(x => x.trim())
  .filter(Boolean);

const accounts = new Map();
const sockets = new Map();
const authStates = new Map();
const connected = new Set();
const starting = new Map();
const reconnectTimers = new Map();
const pairAttempts = new Map();
const resetLocks = new Map();
// Accounts whose unpaired socket was closed by WhatsApp (status 408 or
// similar) after a pairing code was issued. The displayed code is dead
// once this happens; the frontend must tell the user to get a new one.
const pairingExpired = new Set();
const lastPairRequest = new Map();

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// Accounts that just issued a pairing code. Once such an account's
// socket opens, a real message must be delivered to the owner before
// the account counts as connected (see verifyConnection).
const confirmPending = new Set();

async function verifyConnection(account) {
  const code = account.accountCode;
  const sock = sockets.get(code);
  const text =
    "✅ Birthday Bot is connected!\n\n" +
    "This confirmation message proves the connection can actually " +
    "deliver to your WhatsApp. You will receive birthday reminders here.";

  if (!sock) return;

  // Retry: a socket can be "open" while the network path is not yet
  // usable, so a failed delivery is retried before giving up.
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      await sock.sendMessage(`${account.phone}@s.whatsapp.net`, { text });
      console.log(`${code} connection verified: confirmation message delivered.`);
      return;
    } catch (error) {
      console.error(
        `${code} confirmation attempt ${attempt}/3 failed: ${error.message}`
      );
      if (attempt < 3) await sleep(3000);
    }
  }

  // Delivery kept failing: do NOT report this account as connected.
  connected.delete(code);
  console.error(
    `${code} could not be verified (no confirmation message delivered). Marked as not connected.`
  );
}

// Pairing readiness is tracked PER SOCKET, never globally, so a
// superseded or closed socket can never be used to request a code.
function isSocketCurrent(code, sock) {
  return sockets.get(code) === sock && !sock.__closed;
}

function isSocketPairReady(code, sock) {
  return isSocketCurrent(code, sock) && sock.__pairReady === true;
}

function waitForPairingReady(sock, accountCode) {
  if (isSocketPairReady(accountCode, sock)) return Promise.resolve();

  return new Promise((resolve, reject) => {
    let settled = false;

    const cleanup = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      sock.ev.off("connection.update", onUpdate);
    };

    const onUpdate = update => {
      // Events from a socket that has since been replaced or closed
      // must never resolve a pairing wait.
      if (!isSocketCurrent(accountCode, sock)) {
        cleanup();
        reject(new Error("This connection attempt was replaced. Please try again."));
        return;
      }

      if (
        update.connection === "connecting" ||
        Boolean(update.qr) ||
        update.connection === "open"
      ) {
        sock.__pairReady = true;
        cleanup();
        resolve();
      } else if (update.connection === "close") {
        sock.__closed = true;
        cleanup();
        reject(
          update.lastDisconnect?.error ||
          new Error("WhatsApp closed the connection before pairing was ready.")
        );
      }
    };

    const timeout = setTimeout(() => {
      cleanup();
      reject(
        new Error(
          "WhatsApp did not become ready for pairing within 20 seconds. Please try again."
        )
      );
    }, PAIRING_READY_TIMEOUT_MS);

    sock.ev.on("connection.update", onUpdate);
  });
}

function sendJson(res, status, data) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  });

  res.end(JSON.stringify(data));
}

function cors(req, res) {
  const origin = req.headers.origin;

  if (origin && ALLOWED_ORIGINS.includes(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader(
      "Access-Control-Allow-Headers",
      "Content-Type, Authorization"
    );
  }
}

function normalizePhone(value) {
  let digits = String(value || "").replace(/\D/g, "");

  if (digits.startsWith("0") && digits.length === 11) {
    digits = "234" + digits.slice(1);
  } else if (digits.length === 10) {
    digits = "234" + digits;
  }

  if (!/^234\d{10}$/.test(digits)) {
    throw new Error("Enter a valid Nigerian WhatsApp number.");
  }

  return digits;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";

    req.on("data", chunk => {
      body += chunk.toString("utf8");

      if (Buffer.byteLength(body) > MAX_BODY_SIZE) {
        reject(new Error("Request is too large."));
        req.destroy();
      }
    });

    req.on("end", () => {
      try {
        resolve(JSON.parse(body || "{}"));
      } catch {
        reject(new Error("Invalid request data."));
      }
    });

    req.on("error", reject);
  });
}

function saveRegistry() {
  fs.mkdirSync(AUTH_DIR, { recursive: true });

  const temporary = REGISTRY_FILE + ".tmp";

  fs.writeFileSync(
    temporary,
    JSON.stringify([...accounts.values()], null, 2),
    { mode: 0o600 }
  );

  fs.renameSync(temporary, REGISTRY_FILE);
}

function loadRegistry() {
  fs.mkdirSync(AUTH_DIR, { recursive: true });

  if (!fs.existsSync(REGISTRY_FILE)) return;

  const data = JSON.parse(
    fs.readFileSync(REGISTRY_FILE, "utf8")
  );

  if (!Array.isArray(data)) {
    throw new Error("Invalid account registry.");
  }

  let registryChanged = false;

  for (const item of data) {
    if (
      item &&
      /^BB-[A-F0-9]{8}$/.test(item.accountCode || "") &&
      item.phone
    ) {
      // Remove legacy browser ownership fields if any remain.
      if ("tokenHash" in item) {
        delete item.tokenHash;
        registryChanged = true;
      }

      if ("pendingTokenHash" in item) {
        delete item.pendingTokenHash;
        registryChanged = true;
      }

      accounts.set(item.accountCode, item);
    }
  }

  if (registryChanged) saveRegistry();

  console.log(`Restored ${accounts.size} WhatsApp account(s).`);
}

function makeAccountCode() {
  let code;

  do {
    code =
      "BB-" +
      crypto.randomBytes(4).toString("hex").toUpperCase();
  } while (accounts.has(code));

  return code;
}

function getAccountFromCode(value, phone) {
  const code = String(value || "").trim().toUpperCase();

  if (!/^BB-[A-F0-9]{8}$/.test(code)) return null;

  const account = accounts.get(code) || null;

  if (!account || account.phone !== phone) return null;

  return account;
}

function makeFormLink(accountCode) {
  if (!/^BB-[A-F0-9]{8}$/.test(String(accountCode || ""))) {
    return null;
  }

  if (!/^entry\.\d+$/.test(FORM_ACCOUNT_ENTRY)) {
    return null;
  }

  const link = new URL(FORM_URL);
  link.searchParams.set(FORM_ACCOUNT_ENTRY, accountCode);

  return link.toString();
}

function checkPairLimit(ip) {
  const now = Date.now();

  const previous = (pairAttempts.get(ip) || [])
    .filter(time => now - time < PAIR_WINDOW_MS);

  if (previous.length >= PAIR_LIMIT) {
    return false;
  }

  previous.push(now);
  pairAttempts.set(ip, previous);

  return true;
}

// Create or retrieve an account using its connector WhatsApp number.
// Ownership is fully server-side: Account ID + phone number.
// No browser token or browser session is involved.
async function connectAccount(phone) {
  let account = [...accounts.values()].find(
    item => item.phone === phone
  );

  if (!account) {
    account = {
      accountCode: makeAccountCode(),
      phone,
      createdAt: new Date().toISOString()
    };

    accounts.set(account.accountCode, account);
    saveRegistry();
  }

  const code = account.accountCode;

  if (connected.has(code)) {
    return {
      accountCode: code,
      pairingCode: null,
      alreadyLinked: true
    };
  }

  const pairingCode = await requestPairingCodeForAccount(account);

  return {
    accountCode: code,
    pairingCode,
    alreadyLinked: false
  };
}

async function startAccount(account, requestPairing = false) {
  await loadBaileys();

  const code = account.accountCode;

  if (starting.has(code)) {
    return starting.get(code);
  }

  if (sockets.has(code)) {
    return {
      pairingCode: null,
      alreadyLinked: connected.has(code)
    };
  }

  const task = (async () => {
    const sessionDir = path.join(AUTH_DIR, code);
    fs.mkdirSync(sessionDir, { recursive: true });

    const { state, saveCreds } =
      await useMultiFileAuthState(sessionDir);

    authStates.set(code, state);

    const sock = makeWASocket({
      auth: state,
      // A well-formed "Name (OS)" browser identity is REQUIRED for
      // WhatsApp to push the "Link a device" notification to the
      // phone when a pairing code is requested. Missing or
      // malformed browser values silently skip that notification.
      // Ubuntu/Chrome is the identity confirmed to restore the
      // notification in WhiskeySockets/Baileys issue #2306
      // (Feb 2026); macOS also works for some setups.
      browser: Browsers.ubuntu("Chrome"),
      printQRInTerminal: false,
      logger: pino({ level: "silent" }),
      markOnlineOnConnect: false,
      syncFullHistory: false,
      shouldSyncHistoryMessage: () => false
    });

    sockets.set(code, sock);
    sock.ev.on("creds.update", saveCreds);

    sock.ev.on("connection.update", update => {
      const { connection, lastDisconnect } = update;

      // Ignore every event from a socket that has been replaced.
      if (!isSocketCurrent(code, sock)) return;

      if (
        update.connection === "connecting" ||
        Boolean(update.qr) ||
        update.connection === "open"
      ) {
        sock.__pairReady = true;
      }

      if (connection === "open") {
        connected.add(code);
        pairingExpired.delete(code);
        lastPairRequest.delete(code);
        console.log(`WhatsApp connected: ${code}`);

        // A pairing code was issued for this account: verify the
        // connection with a real message before trusting it.
        if (confirmPending.delete(code)) {
          verifyConnection(account).catch(error => {
            console.error(`${code} verification crashed:`, error.message);
          });
        }
      }

      if (connection === "close") {
        sock.__closed = true;
        connected.delete(code);

        const status =
          lastDisconnect?.error?.output?.statusCode;

        if (status === DisconnectReason.loggedOut) {
          // Genuine logout: the credentials are invalid on
          // WhatsApp's side, so the session must be reset.
          sockets.delete(code);
          authStates.delete(code);

          fs.rmSync(path.join(AUTH_DIR, code), {
            recursive: true,
            force: true
          });

          console.log(`${code} logged out. Fresh pairing required.`);
          return;
        }

        // Recoverable close (Connection Closed, 428, timed out,
        // restart required, etc.): discard the failed socket but
        // PRESERVE the stored authentication data. If the account
        // was already registered, reconnect with the same creds.
        // If it was never paired, do NOT loop reconnections (that
        // triggers WhatsApp rate limits); wait for the user.
        sockets.delete(code);
        authStates.delete(code);
        sock.__pairReady = false;

        const wasRegistered = Boolean(state.creds?.registered);

        if (!wasRegistered) {
          // WhatsApp timed the unpaired socket out (often 408). Any
          // pairing code previously shown for this account is dead.
          pairingExpired.add(code);
          console.log(
            `${code} connection closed before pairing (status ${status}). Waiting for user to request a pairing code.`
          );
          return;
        }

        if (reconnectTimers.has(code)) {
          clearTimeout(reconnectTimers.get(code));
        }

        const timer = setTimeout(() => {
          reconnectTimers.delete(code);

          startAccount(account, false).catch(error => {
            console.error("Reconnect failed:", error.message);
          });
        }, 8000);

        reconnectTimers.set(code, timer);
      }
    });

    let pairingCode = null;

    if (!state.creds.registered && requestPairing) {
      await waitForPairingReady(sock, code);
      pairingCode = await requestPairingCodeOnce(account, sock);
    }

    return {
      pairingCode,
      alreadyLinked: Boolean(state.creds.registered)
    };
  })();

  starting.set(code, task);

  try {
    return await task;
  } finally {
    if (starting.get(code) === task) {
      starting.delete(code);
    }
  }
}

// Request a pairing code at most once per cooldown window per
// account, and only from the socket that is currently active.
async function requestPairingCodeOnce(account, sock) {
  const code = account.accountCode;
  const now = Date.now();
  const previous = lastPairRequest.get(code) || 0;

  if (now - previous < PAIR_REQUEST_COOLDOWN_MS) {
    const waitMs = PAIR_REQUEST_COOLDOWN_MS - (now - previous);

    throw new Error(
      `A pairing code was requested recently. Please wait ${Math.ceil(waitMs / 1000)} seconds and try again.`
    );
  }

  if (!isSocketCurrent(code, sock)) {
    throw new Error(
      "WhatsApp is reconnecting. Wait a few seconds and try again."
    );
  }

  lastPairRequest.set(code, now);

  try {
    const pairingCode = await sock.requestPairingCode(account.phone);
    // Mark that the next successful connection must prove itself with
    // a real confirmation message before counting as connected.
    confirmPending.add(code);
    return pairingCode;
  } catch (error) {
    lastPairRequest.delete(code);
    throw new Error(
      "WhatsApp refused the pairing code request: " +
      (error.message || "unknown error")
    );
  }
}

// Serialized per account: ensures a socket exists, waits for it to
// reach a pairing-capable state, and requests the code exactly once.
// Concurrent callers for the same account share one in-flight task.
const pairTasks = new Map();

function requestPairingCodeForAccount(account) {
  const code = account.accountCode;

  if (pairTasks.has(code)) {
    return pairTasks.get(code);
  }

  const task = (async () => {
    if (connected.has(code)) return null;

    // Make sure a live socket exists for this account.
    await startAccount(account, false);

    const sock = sockets.get(code);

    if (!sock) {
      throw new Error(
        "WhatsApp is still connecting. Wait a few seconds and try again."
      );
    }

    const state = authStates.get(code);

    if (state?.creds?.registered) {
      // Credentials exist but the account shows as not connected.
      // The automatic reconnect path owns this state; ask the
      // caller to retry rather than issuing a fresh code.
      throw new Error(
        "WhatsApp is reconnecting your account with its saved session. Wait a few seconds and try again."
      );
    }

    await waitForPairingReady(sock, code);

    try {
      return await requestPairingCodeOnce(account, sock);
    } catch (error) {
      // WhatsApp sometimes drops the socket mid-request ("Connection
      // Closed", 428/515/516). WhiskeySockets/Baileys issue #2512:
      // retrying on a FRESH socket is the reliable workaround.
      const message = String(error.message || "");
      const recoverable =
        message.includes("Connection Closed") ||
        message.includes("closed") ||
        /515|516|428|408/.test(message);

      if (!recoverable) throw error;

      console.log(`${code} pairing request dropped (${message.trim()}). Retrying once on a fresh socket.`);

      const oldSock = sockets.get(code);
      if (oldSock) {
        sockets.delete(code);
        oldSock.__closed = true;
        try {
          oldSock.end(undefined);
        } catch {}
      }

      await startAccount(account, false);

      const freshSock = sockets.get(code);
      if (!freshSock) {
        throw new Error(
          "WhatsApp is still connecting. Wait a few seconds and try again."
        );
      }

      await waitForPairingReady(freshSock, code);

      return await requestPairingCodeOnce(account, freshSock);
    }
  })();

  pairTasks.set(code, task);

  const finalize = () => {
    if (pairTasks.get(code) === task) {
      pairTasks.delete(code);
    }
  };

  task.then(finalize, finalize);

  return task;
}

// Explicitly reset only one account's WhatsApp session when
// the user requests a fresh pairing code. Serialized per account.
async function resetAccountSession(account) {
  const code = account.accountCode;

  if (resetLocks.has(code)) {
    return resetLocks.get(code);
  }

  const task = (async () => {
    const sessionDir = path.join(AUTH_DIR, code);

    const timer = reconnectTimers.get(code);

    if (timer) {
      clearTimeout(timer);
      reconnectTimers.delete(code);
    }

    const oldSocket = sockets.get(code);

    if (oldSocket) {
      sockets.delete(code);
      oldSocket.__closed = true;

      try {
        oldSocket.end(undefined);
      } catch {}
    }

    connected.delete(code);
    authStates.delete(code);
    lastPairRequest.delete(code);

    fs.rmSync(sessionDir, {
      recursive: true,
      force: true
    });

    console.log(`Reset WhatsApp authentication session for ${code}.`);

    return startAccount(account, true);
  })();

  resetLocks.set(code, task);

  try {
    return await task;
  } finally {
    if (resetLocks.get(code) === task) {
      resetLocks.delete(code);
    }
  }
}

async function participantMatches(sock, participant, phone) {
  const candidates = [
    participant?.phoneNumber,
    participant?.jid,
    participant?.id
  ].filter(value => typeof value === "string");

  for (const candidate of candidates) {
    const digits = candidate
      .split("@")[0]
      .split(":")[0]
      .replace(/\D/g, "");

    if (digits === phone) return true;
  }

  const lid = candidates.find(value => value.includes("@lid"));

  if (lid) {
    try {
      const mapping = sock.signalRepository?.lidMapping;

      if (mapping?.getPNForLID) {
        const pn = await mapping.getPNForLID(lid);

        if (pn) {
          const digits = String(pn)
            .split("@")[0]
            .split(":")[0]
            .replace(/\D/g, "");

          if (digits === phone) return true;
        }
      }
    } catch (error) {
      console.warn("Could not resolve WhatsApp LID:", error.message);
    }
  }

  return false;
}

// ==================================================
// PRIVATE BIRTHDAY WISHES
// ==================================================
// One DM per form submission, sent ONLY to the celebrant's
// WhatsApp DM. Private wishes are NEVER sent to groups.

async function sendWishDM(sock, phone, wish) {
  const sender = String(wish.sender_name || wish.sender || "")
    .trim()
    .slice(0, 100);

  const message = String(wish.message || "")
    .trim()
    .slice(0, 700);

  let text;

  if (message && sender) {
    text = `${message} - from ${sender}`;
  } else if (message) {
    text = message;
  } else if (sender) {
    text = `Happy birthday! - from ${sender}`;
  } else {
    text = "Happy birthday!";
  }

  await sock.sendMessage(`${phone}@s.whatsapp.net`, {
    text
  });
}

// ==================================================
// GROUP BIRTHDAY ANNOUNCEMENT
// ==================================================
// The connected account acts as the SEARCHER: it only scans the
// groups IT participates in (groupFetchAllParticipating), and it
// announces ONLY in groups where the CELEBRANT is also a member.
// The celebrant is genuinely tagged via WhatsApp mention metadata.

async function announceBirthday(sock, phone) {
  const groups = await sock.groupFetchAllParticipating();

  let announcements = 0;

  for (const group of Object.values(groups)) {
    // TEST ALLOWLIST: while BOT_ANNOUNCEMENT_GROUPS is set, only the
    // listed groups (by exact trimmed name or JID) ever receive an
    // announcement. This overrides the both-members scan below.
    if (ANNOUNCEMENT_GROUPS.length > 0) {
      const groupName = String(group.subject || "")
        .trim()
        .toLowerCase();

      const allowed =
        ANNOUNCEMENT_GROUPS.includes(groupName) ||
        ANNOUNCEMENT_GROUPS.includes(String(group.id).toLowerCase());

      if (!allowed) continue;
    }

    const participants = group.participants || [];
    let celebrantIsMember = false;

    for (const participant of participants) {
      if (await participantMatches(sock, participant, phone)) {
        celebrantIsMember = true;
        break;
      }
    }

    // No announcement to groups the celebrant is not in.
    if (!celebrantIsMember) continue;

    await sleep(1500);

    try {
      await sock.sendMessage(group.id, {
        text:
          `🎉 Today is @${phone}'s birthday! 🎂\n\n` +
          `Wish him a happy birthday, and don't forget to buy him a car🥹❤️`,
        mentions: [`${phone}@s.whatsapp.net`]
      });

      announcements++;
    } catch (error) {
      console.error(
        `Group announcement failed (${group.id}):`,
        error.message
      );
    }
  }

  return announcements;
}

async function sendBirthday(accountCode, data) {
  const sock = sockets.get(accountCode);

  if (!sock || !connected.has(accountCode)) {
    throw new Error(
      `WhatsApp account ${accountCode} is not connected.`
    );
  }

  const phone = normalizePhone(data.phone);

  const wishes = Array.isArray(data.wishes)
    ? data.wishes
    // Backward compatibility: a single legacy message payload.
    : (data.birthday_message || data.message
        ? [{ message: String(data.birthday_message || data.message) }]
        : []);

  // PRIVATE WISHES: one DM per submitted wish, celebrant only.
  let wishesSent = 0;
  let wishesFailed = 0;

  for (const wish of wishes) {
    await sleep(1500);

    try {
      await sendWishDM(sock, phone, wish);
      wishesSent++;
    } catch (error) {
      wishesFailed++;
      console.error(
        `Private wish failed for ${phone}:`,
        error.message
      );
    }
  }

  // GROUP ANNOUNCEMENT: at most once per celebrant per call,
  // only in groups containing BOTH the connected account and
  // the celebrant.
  let announcements = 0;

  if (data.announce !== false) {
    announcements = await announceBirthday(sock, phone);
  }

  return {
    ok: true,
    announcements,
    wishes_sent: wishesSent,
    wishes_failed: wishesFailed
  };
}

async function handleApi(req, res, url) {
  if (req.method === "GET" && url.pathname === "/api/health") {
    return sendJson(res, 200, {
      ok: true,
      totalAccounts: accounts.size,
      connectedAccounts: connected.size,
      formConfigured: Boolean(makeFormLink("BB-00000000"))
    });
  }

  if (req.method === "POST" && url.pathname === "/api/connect") {
    const ip = String(
      req.headers["x-forwarded-for"] ||
      req.socket.remoteAddress ||
      "unknown"
    ).split(",")[0].trim();

    if (!checkPairLimit(ip)) {
      return sendJson(res, 429, {
        error: "Too many pairing requests. Try again in an hour."
      });
    }

    try {
      const body = await readBody(req);
      const phone = normalizePhone(body.phone);

      const result = await connectAccount(phone);

      if (result.pairingCode) {
        pairingExpired.delete(result.accountCode);
      }

      return sendJson(res, 200, {
        ok: true,
        ...result
      });
    } catch (error) {
      console.error("Connection request failed:", error);

      return sendJson(res, 400, {
        error: error.message
      });
    }
  }

  // Generate a fresh pairing code using Account ID + connector phone.
  if (
    req.method === "POST" &&
    url.pathname === "/api/new-pairing-code"
  ) {
    try {
      const body = await readBody(req);
      const phone = normalizePhone(body.phone);
      const account = getAccountFromCode(body.accountCode, phone);

      if (!account) {
        return sendJson(res, 404, {
          error: "Account not found for that Account ID and WhatsApp number."
        });
      }

      if (connected.has(account.accountCode)) {
        return sendJson(res, 200, {
          ok: true,
          connected: true,
          accountCode: account.accountCode,
          formUrl: makeFormLink(account.accountCode)
        });
      }

      if (!checkPairLimit("renew:" + account.accountCode)) {
        return sendJson(res, 429, {
          error: "Too many code requests. Please try again later."
        });
      }

      const state = authStates.get(account.accountCode);
      let pairingCode = null;

      if (state?.creds?.registered) {
        // Explicit fresh-code request: reset only this account's
        // old WhatsApp authentication session.
        const result = await resetAccountSession(account);
        pairingCode = result.pairingCode || null;
      } else {
        pairingCode =
          (await requestPairingCodeForAccount(account)) || null;
      }

      if (!pairingCode) {
        return sendJson(res, 409, {
          error: "WhatsApp is still connecting this account. Wait a few seconds and try again."
        });
      }

      pairingExpired.delete(account.accountCode);

      return sendJson(res, 200, {
        ok: true,
        connected: false,
        accountCode: account.accountCode,
        pairingCode
      });
    } catch (error) {
      console.error("New pairing code failed:", error);
      return sendJson(res, 400, { error: error.message });
    }
  }

  // Connection status is retrieved without browser ownership.
  if (
    req.method === "POST" &&
    url.pathname === "/api/connect-status"
  ) {
    try {
      const body = await readBody(req);
      const phone = normalizePhone(body.phone);
      const account = getAccountFromCode(body.accountCode, phone);

      if (!account) {
        return sendJson(res, 404, {
          error: "Account not found for that Account ID and WhatsApp number."
        });
      }

      const isConnected = connected.has(account.accountCode);

      return sendJson(res, 200, {
        ok: true,
        connected: isConnected,
        accountCode: account.accountCode,
        pairingExpired: !isConnected && pairingExpired.has(account.accountCode),
        formUrl: isConnected
          ? makeFormLink(account.accountCode)
          : null,
        formConfigured: Boolean(makeFormLink(account.accountCode))
      });
    } catch (error) {
      return sendJson(res, 400, { error: error.message });
    }
  }

  if (req.method === "POST" && url.pathname === "/send") {
    if (
      !BOT_API_TOKEN ||
      req.headers.authorization !== `Bearer ${BOT_API_TOKEN}`
    ) {
      return sendJson(res, 401, { error: "Unauthorized." });
    }

    try {
      const body = await readBody(req);
      const code = String(body.account_code || "").toUpperCase();

      if (
        !/^BB-[A-F0-9]{8}$/.test(code) ||
        !accounts.has(code)
      ) {
        return sendJson(res, 404, {
          error: "Unknown account code."
        });
      }

      const result = await sendBirthday(code, body);
      return sendJson(res, 200, result);

    } catch (error) {
      return sendJson(res, 500, {
        error: error.message
      });
    }
  }

  return sendJson(res, 404, { error: "Not found." });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(
    req.url,
    `http://${req.headers.host || "localhost"}`
  );

  cors(req, res);

  if (req.method === "OPTIONS") {
    res.writeHead(204);
    return res.end();
  }

  if (
    url.pathname.startsWith("/api/") ||
    url.pathname === "/send"
  ) {
    return handleApi(req, res, url);
  }

  return sendJson(res, 404, { error: "Not found." });
});

async function boot() {
  await loadBaileys();
  loadRegistry();

  server.listen(PORT, HOST, async () => {
    console.log(`Birthday Bot API listening on ${HOST}:${PORT}`);

    for (const account of accounts.values()) {
      try {
        await startAccount(account, false);
      } catch (error) {
        console.error(
          `Restore failed (${account.accountCode}):`,
          error.message
        );
      }
    }
  });
}

boot().catch(error => {
  console.error("Birthday Bot startup failed:", error);
  process.exit(1);
});

function shutdown() {
  for (const timer of reconnectTimers.values()) {
    clearTimeout(timer);
  }

  for (const sock of sockets.values()) {
    sock.__closed = true;

    try {
      sock.end(undefined);
    } catch {}
  }

  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 10000).unref();
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
