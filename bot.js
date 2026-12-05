
"use strict";

const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const pino = require("pino");

const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason
} = require("@whiskeysockets/baileys");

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
  process.env.GOOGLE_FORM_ACCOUNT_ENTRY || "";

const MAX_BODY_SIZE = 32 * 1024;

const PAIR_LIMIT = Number(
  process.env.PAIRING_LIMIT_PER_HOUR || 5
);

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
const connected = new Set();
const starting = new Map();
const reconnectTimers = new Map();
const pairAttempts = new Map();

const sleep = ms =>
  new Promise(resolve => setTimeout(resolve, ms));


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

    res.setHeader(
      "Access-Control-Allow-Methods",
      "GET, POST, OPTIONS"
    );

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
    throw new Error(
      "Enter a valid Nigerian WhatsApp number."
    );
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

  const tmp = REGISTRY_FILE + ".tmp";

  fs.writeFileSync(
    tmp,
    JSON.stringify([...accounts.values()], null, 2),
    { mode: 0o600 }
  );

  fs.renameSync(tmp, REGISTRY_FILE);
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

  console.log(
    `Restored ${accounts.size} WhatsApp account(s).`
  );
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


function getAccountFromToken(token) {
  if (!token) return null;

  const candidate = Buffer.from(
    tokenHash(token),
    "hex"
  );

  for (const account of accounts.values()) {
    if (!/^[a-f0-9]{64}$/i.test(account.tokenHash || "")) {
      continue;
    }

    const saved = Buffer.from(
      account.tokenHash,
      "hex"
    );

    if (
      saved.length === candidate.length &&
      crypto.timingSafeEqual(saved, candidate)
    ) {
      return account;
    }
  }

  return null;
}


function makeFormLink(accountCode) {
  if (!FORM_URL) return null;

  if (!/^entry\.\d+$/.test(FORM_ACCOUNT_ENTRY)) {
    return null;
  }

  const link = new URL(FORM_URL);

  link.searchParams.set(
    FORM_ACCOUNT_ENTRY,
    accountCode
  );

  return link.toString();
}


function checkPairLimit(ip) {
  const now = Date.now();

  const previous = (
    pairAttempts.get(ip) || []
  ).filter(t => now - t < PAIR_WINDOW_MS);

  if (previous.length >= PAIR_LIMIT) {
    return false;
  }

  previous.push(now);
  pairAttempts.set(ip, previous);

  return true;
}


async function startAccount(account, requestPairing = false) {
  if (starting.has(account.accountCode)) {
    return starting.get(account.accountCode);
  }

  const task = (async () => {
    const sessionDir = path.join(
      AUTH_DIR,
      account.accountCode
    );

    fs.mkdirSync(sessionDir, { recursive: true });

    const { state, saveCreds } =
      await useMultiFileAuthState(sessionDir);

    const sock = makeWASocket({
      auth: state,
      printQRInTerminal: false,
      logger: pino({ level: "silent" }),
      markOnlineOnConnect: false,
      syncFullHistory: false,
      shouldSyncHistoryMessage: () => false
    });

    sockets.set(account.accountCode, sock);

    sock.ev.on("creds.update", saveCreds);

    sock.ev.on("connection.update", update => {
      const {
        connection,
        lastDisconnect
      } = update;

      if (connection === "open") {
        connected.add(account.accountCode);

        console.log(
          `WhatsApp connected: ${account.accountCode}`
        );
      }

      if (connection === "close") {
        connected.delete(account.accountCode);

        const status =
          lastDisconnect?.error?.output?.statusCode;

        if (status === DisconnectReason.loggedOut) {
          sockets.delete(account.accountCode);

          console.log(
            `${account.accountCode} logged out. Re-link required.`
          );

          return;
        }

        if (reconnectTimers.has(account.accountCode)) {
          clearTimeout(
            reconnectTimers.get(account.accountCode)
          );
        }

        const timer = setTimeout(() => {
          reconnectTimers.delete(account.accountCode);

          startAccount(account, false).catch(err => {
            console.error(
              "Reconnect failed:",
              err.message
            );
          });
        }, 8000);

        reconnectTimers.set(account.accountCode, timer);
      }
    });

    let pairingCode = null;

    if (!state.creds.registered && requestPairing) {
      await sleep(1500);

      pairingCode = await sock.requestPairingCode(
        account.phone
      );
    }

    return {
      pairingCode,
      alreadyLinked: Boolean(state.creds.registered)
    };
  })();

  starting.set(account.accountCode, task);

  try {
    return await task;
  } finally {
    starting.delete(account.accountCode);
  }
}


async function connectAccount(phone) {
  let account = [...accounts.values()].find(
    a => a.phone === phone
  );

  if (!account) {
    account = {
      accountCode: makeAccountCode(),
      phone,
      tokenHash: "",
      createdAt: new Date().toISOString()
    };

    accounts.set(account.accountCode, account);
  }

  const token = crypto.randomBytes(32).toString("hex");

  account.tokenHash = tokenHash(token);

  account.lastRequestedAt = new Date().toISOString();

  saveRegistry();

  let pairingCode = null;

  if (!connected.has(account.accountCode)) {
    const result = await startAccount(account, true);
    pairingCode = result.pairingCode;
  }

  return {
    token,
    accountCode: account.accountCode,
    pairingCode,
    alreadyLinked: connected.has(account.accountCode)
  };
}


function participantMatches(participant, phone) {
  const candidates = [
    participant.id,
    participant.jid,
    participant.phoneNumber
  ];

  return candidates.some(value => {
    if (
      typeof value !== "string" ||
      value.includes("@lid")
    ) {
      return false;
    }

    const digits = value
      .split("@")[0]
      .split(":")[0]
      .replace(/\D/g, "");

    return digits === phone;
  });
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
    if (
      !(group.participants || []).some(
        p => participantMatches(p, phone)
      )
    ) {
      continue;
    }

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
    } catch (err) {
      console.error(
        `Group announcement failed (${group.id}):`,
        err.message
      );
    }
  }

  return {
    ok: true,
    announcements
  };
}


async function handleApi(req, res, url) {
  if (
    req.method === "GET" &&
    url.pathname === "/api/health"
  ) {
    return sendJson(res, 200, {
      ok: true,
      totalAccounts: accounts.size,
      connectedAccounts: connected.size,
      formConfigured: Boolean(
        makeFormLink("BB-00000000")
      )
    });
  }

  if (
    req.method === "POST" &&
    url.pathname === "/api/connect"
  ) {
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

      return sendJson(res, 200, {
        ok: true,
        ...result
      });
    } catch (err) {
      return sendJson(res, 400, {
        error: err.message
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

      const isConnected = connected.has(
        account.accountCode
      );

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
    } catch (err) {
      return sendJson(res, 400, {
        error: err.message
      });
    }
  }

  if (
    req.method === "POST" &&
    url.pathname === "/send"
  ) {
    if (
      !BOT_API_TOKEN ||
      req.headers.authorization !== `Bearer ${BOT_API_TOKEN}`
    ) {
      return sendJson(res, 401, {
        error: "Unauthorized."
      });
    }

    try {
      const body = await readBody(req);

      const code = String(
        body.account_code || ""
      ).toUpperCase();

      if (
        !/^BB-[A-F0-9]{8}$/.test(code) ||
        !accounts.has(code)
      ) {
        return sendJson(res, 404, {
          error: "Unknown account code."
        });
      }

      return sendJson(
        res,
        200,
        await sendBirthday(code, body)
      );
    } catch (err) {
      return sendJson(res, 500, {
        error: err.message
      });
    }
  }

  return sendJson(res, 404, {
    error: "Not found."
  });
}


loadRegistry();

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

  return sendJson(res, 404, {
    error: "Not found."
  });
});


server.listen(PORT, HOST, async () => {
  console.log(
    `Birthday Bot API listening on ${HOST}:${PORT}`
  );

  for (const account of accounts.values()) {
    try {
      await startAccount(account, false);
    } catch (err) {
      console.error(
        `Restore failed (${account.accountCode}):`,
        err.message
      );
    }
  }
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
