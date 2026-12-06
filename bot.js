
"use strict";

const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const pino = require("pino");

let makeWASocket;
let useMultiFileAuthState;
let DisconnectReason;
let baileysLoadPromise = null;

async function loadBaileys() {
  if (makeWASocket && useMultiFileAuthState && DisconnectReason) return;

  if (!baileysLoadPromise) {
    baileysLoadPromise = import("@whiskeysockets/baileys")
      .then(module => {
        makeWASocket = module.default;
        useMultiFileAuthState = module.useMultiFileAuthState;
        DisconnectReason = module.DisconnectReason;

        if (
          typeof makeWASocket !== "function" ||
          typeof useMultiFileAuthState !== "function" ||
          !DisconnectReason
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

const MAX_BODY_SIZE = 32 * 1024;
const PAIR_LIMIT = Number(process.env.PAIRING_LIMIT_PER_HOUR || 5);
const PAIR_WINDOW_MS = 60 * 60 * 1000;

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
const pairingReady = new Set();
const starting = new Map();
const reconnectTimers = new Map();
const pairAttempts = new Map();
const recoveryLocks = new Map();

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function waitForPairingReady(sock, accountCode, timeoutMs = 20000) {
  if (pairingReady.has(accountCode)) return Promise.resolve();

  return new Promise((resolve, reject) => {
    let settled = false;

    const cleanup = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      sock.ev.off("connection.update", onUpdate);
    };

    const onUpdate = update => {
      if (
        update.connection === "connecting" ||
        Boolean(update.qr) ||
        update.connection === "open"
      ) {
        pairingReady.add(accountCode);
        cleanup();
        resolve();
      } else if (update.connection === "close") {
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
    }, timeoutMs);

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

  for (const item of data) {
    if (
      item &&
      /^BB-[A-F0-9]{8}$/.test(item.accountCode || "") &&
      item.phone
    ) {
      accounts.set(item.accountCode, item);
    }
  }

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

function tokenHash(token) {
  return crypto
    .createHash("sha256")
    .update(token)
    .digest("hex");
}

function hashMatches(savedHash, token) {
  if (!token || !/^[a-f0-9]{64}$/i.test(savedHash || "")) {
    return false;
  }

  const saved = Buffer.from(savedHash, "hex");
  const candidate = Buffer.from(tokenHash(token), "hex");

  return (
    saved.length === candidate.length &&
    crypto.timingSafeEqual(saved, candidate)
  );
}

function accountOwnsToken(account, token) {
  return Boolean(account && hashMatches(account.tokenHash, token));
}

function accountOwnsPendingToken(account, token) {
  return Boolean(account && hashMatches(account.pendingTokenHash, token));
}

function getAccountFromToken(token) {
  if (!token) return null;

  for (const account of accounts.values()) {
    if (
      accountOwnsToken(account, token) ||
      accountOwnsPendingToken(account, token)
    ) {
      return account;
    }
  }

  return null;
}

function activatePendingToken(account) {
  if (!account || !account.pendingTokenHash) return;

  account.tokenHash = account.pendingTokenHash;
  delete account.pendingTokenHash;

  saveRegistry();

  console.log(`Browser session recovered for ${account.accountCode}.`);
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

async function connectAccount(phone, suppliedToken) {
  let account = [...accounts.values()].find(
    item => item.phone === phone
  );

  let token = suppliedToken;
  let needsFreshSession = false;

  if (account) {
    if (accountOwnsToken(account, suppliedToken)) {
      // The original browser session owns this account.
    } else if (accountOwnsPendingToken(account, suppliedToken)) {
      // Continue an unfinished recovery using its temporary token.
    } else if (
      !suppliedToken &&
      account.pendingTokenHash
    ) {
      throw new Error(
        "A recovery is already in progress for this account. " +
        "Return to the browser session that started it."
      );
    } else if (!suppliedToken && !connected.has(account.accountCode)) {
      // Create a temporary recovery token.
      // The original token remains valid until WhatsApp connects.
      token = crypto.randomBytes(32).toString("hex");
      account.pendingTokenHash = tokenHash(token);

      saveRegistry();
      needsFreshSession = true;

      console.log(
        `Recovery pairing requested for ${account.accountCode}.`
      );
    } else {
      throw new Error(
        "This WhatsApp number already has an account. " +
        "Use its original browser session or start recovery while disconnected."
      );
    }
  } else {
    account = {
      accountCode: makeAccountCode(),
      phone,
      tokenHash: "",
      createdAt: new Date().toISOString()
    };

    token = crypto.randomBytes(32).toString("hex");
    account.tokenHash = tokenHash(token);

    accounts.set(account.accountCode, account);
    saveRegistry();
  }

  let pairingCode = null;

  if (!connected.has(account.accountCode)) {
    const result = needsFreshSession
      ? await resetAccountSession(account)
      : await startAccount(account, true);

    pairingCode = result.pairingCode;
  }

  return {
    token,
    accountCode: account.accountCode,
    pairingCode,
    alreadyLinked: connected.has(account.accountCode)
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

      if (
        connection === "connecting" ||
        Boolean(update.qr) ||
        connection === "open"
      ) {
        pairingReady.add(code);
      }

      if (connection === "open") {
        connected.add(code);

        // Only now transfer browser access to the recovery session.
        activatePendingToken(account);

        console.log(`WhatsApp connected: ${code}`);
      }

      if (connection === "close") {
        if (sockets.get(code) !== sock) return;

        connected.delete(code);
        pairingReady.delete(code);

        const status =
          lastDisconnect?.error?.output?.statusCode;

        if (status === DisconnectReason.loggedOut) {
          sockets.delete(code);
          authStates.delete(code);
          pairingReady.delete(code);
          console.log(`${code} logged out. Re-link required.`);
          return;
        }

        sockets.delete(code);
        authStates.delete(code);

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
      pairingCode = await sock.requestPairingCode(account.phone);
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
    starting.delete(code);
  }
}

async function resetAccountSession(account) {
  const code = account.accountCode;

  if (recoveryLocks.has(code)) {
    return recoveryLocks.get(code);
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

      try {
        oldSocket.end(undefined);
      } catch {}
    }

    connected.delete(code);
    pairingReady.delete(code);
    authStates.delete(code);

    fs.rmSync(sessionDir, {
      recursive: true,
      force: true
    });

    console.log(`Reset WhatsApp authentication session for ${code}.`);

    return startAccount(account, true);
  })();

  recoveryLocks.set(code, task);

  try {
    return await task;
  } finally {
    if (recoveryLocks.get(code) === task) {
      recoveryLocks.delete(code);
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

async function sendBirthday(accountCode, data) {
  const sock = sockets.get(accountCode);

  if (!sock || !connected.has(accountCode)) {
    throw new Error(
      `WhatsApp account ${accountCode} is not connected.`
    );
  }

  const phone = normalizePhone(data.phone);

  const name = String(data.name || "")
    .trim()
    .slice(0, 100);

  const requestedMessage = String(
    data.birthday_message || data.message || ""
  )
    .trim()
    .slice(0, 700);

  if (!name) {
    throw new Error("Celebrant name is missing.");
  }

  const greeting = requestedMessage
    ? `🎂 Happy Birthday, ${name}! 🎉\n\n${requestedMessage}`
    : `🎂 Happy Birthday, ${name}! Wishing you a wonderful day and an amazing year ahead! 🎉`;

  await sock.sendMessage(
    `${phone}@s.whatsapp.net`,
    { text: greeting }
  );

  const groups = await sock.groupFetchAllParticipating();
  let announcements = 0;

  for (const group of Object.values(groups)) {
    const participants = group.participants || [];
    let isMember = false;

    for (const participant of participants) {
      if (await participantMatches(sock, participant, phone)) {
        isMember = true;
        break;
      }
    }

    if (!isMember) continue;

    await sleep(1500);

    try {
      const text = requestedMessage
        ? `🎉 Today is ${name}'s birthday! 🎂\n\n${requestedMessage}\n\nPlease join us in celebrating!`
        : `🎉 Today is ${name}'s birthday! 🎂 Please join us in wishing ${name} a happy birthday!`;

      await sock.sendMessage(group.id, {
        text,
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

  return {
    ok: true,
    announcements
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

      const result = await connectAccount(
        phone,
        String(body.token || "")
      );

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

  if (
    req.method === "POST" &&
    url.pathname === "/api/new-pairing-code"
  ) {
    try {
      const body = await readBody(req);

      const account = getAccountFromToken(
        String(body.token || "")
      );

      if (!account) {
        return sendJson(res, 401, {
          error: "Invalid connection session."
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

      if (starting.has(account.accountCode)) {
        await starting.get(account.accountCode).catch(() => {});
      }

      const sock = sockets.get(account.accountCode);
      const state = authStates.get(account.accountCode);

      let pairingCode = null;

      if (state?.creds?.registered) {
        const result = await resetAccountSession(account);
        pairingCode = result.pairingCode;
      } else if (sock && state) {
        await waitForPairingReady(sock, account.accountCode);
        pairingCode = await sock.requestPairingCode(account.phone);
      } else if (!sock) {
        const result = await startAccount(account, true);
        pairingCode = result.pairingCode;
      }

      if (!pairingCode) {
        return sendJson(res, 409, {
          error:
            "WhatsApp is still restoring this account. Wait a few seconds and try again."
        });
      }

      return sendJson(res, 200, {
        ok: true,
        connected: false,
        pairingCode
      });

    } catch (error) {
      console.error("New pairing code failed:", error);

      return sendJson(res, 400, {
        error: error.message
      });
    }
  }

  if (
    req.method === "POST" &&
    url.pathname === "/api/connect-status"
  ) {
    try {
      const body = await readBody(req);

      const account = getAccountFromToken(
        String(body.token || "")
      );

      if (!account) {
        return sendJson(res, 401, {
          error: "Invalid connection session."
        });
      }

      const isConnected = connected.has(account.accountCode);

      return sendJson(res, 200, {
        ok: true,
        connected: isConnected,
        accountCode: account.accountCode,
        formUrl: isConnected
          ? makeFormLink(account.accountCode)
          : null,
        formConfigured: Boolean(
          makeFormLink(account.accountCode)
        )
      });

    } catch (error) {
      return sendJson(res, 400, {
        error: error.message
      });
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
    try {
      sock.end(undefined);
    } catch {}
  }

  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 10000).unref();
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
