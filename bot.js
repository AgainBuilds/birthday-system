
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
const AUTH_DIR = path.resolve(process.env.AUTH_DIR || "/data/auth_info");
const PUBLIC_DIR = path.join(__dirname, "public");
const REGISTRY_FILE = path.join(AUTH_DIR, "accounts.json");

const BOT_API_TOKEN = process.env.BOT_API_TOKEN || "";
const FORM_URL = process.env.GOOGLE_FORM_URL || "";
const FORM_ACCOUNT_ENTRY = process.env.GOOGLE_FORM_ACCOUNT_ENTRY || "";

const MAX_BODY_SIZE = 32 * 1024;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const accounts = new Map();
const sockets = new Map();
const connected = new Set();
const starting = new Map();
const reconnectTimers = new Map();

function json(res, status, data) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  });
  res.end(JSON.stringify(data));
}

function normalizePhone(value) {
  let digits = String(value || "").replace(/\D/g, "");

  if (digits.startsWith("0")) digits = "234" + digits.slice(1);
  else if (digits.length === 10) digits = "234" + digits;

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

  for (const account of data) {
    if (account?.accountCode && account?.phone) {
      accounts.set(account.accountCode, account);
    }
  }

  console.log(`Restored ${accounts.size} account(s).`);
}

function makeAccountCode() {
  let code;

  do {
    code = "BB-" +
      crypto.randomBytes(4).toString("hex").toUpperCase();
  } while (accounts.has(code));

  return code;
}

function tokenHash(token) {
  return crypto.createHash("sha256")
    .update(token)
    .digest("hex");
}

function getAccountFromToken(token) {
  if (!token) return null;

  const hash = tokenHash(token);

  for (const account of accounts.values()) {
    if (
      typeof account.tokenHash === "string" &&
      /^[a-f0-9]{64}$/i.test(account.tokenHash) &&
      crypto.timingSafeEqual(
        Buffer.from(account.tokenHash, "hex"),
        Buffer.from(hash, "hex")
      )
    ) {
      return account;
    }
  }

  return null;
}

function makeFormLink(accountCode) {
  if (!FORM_URL || !FORM_ACCOUNT_ENTRY) return null;

  try {
    const link = new URL(FORM_URL);
    link.searchParams.set(
      FORM_ACCOUNT_ENTRY,
      accountCode
    );

    return link.toString();
  } catch {
    console.error("Invalid Google Form URL.");
    return null;
  }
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
      const { connection, lastDisconnect } = update;

      if (connection === "open") {
        connected.add(account.accountCode);
        console.log(`Connected: ${account.accountCode}`);
      }

      if (connection === "close") {
        connected.delete(account.accountCode);

        const status =
          lastDisconnect?.error?.output?.statusCode;

        if (status === DisconnectReason.loggedOut) {
          sockets.delete(account.accountCode);
          console.log(`${account.accountCode} logged out.`);
          return;
        }

        if (reconnectTimers.has(account.accountCode)) {
          clearTimeout(
            reconnectTimers.get(account.accountCode)
          );
        }

        const timer = setTimeout(() => {
          reconnectTimers.delete(account.accountCode);

          startAccount(account, false).catch(error => {
            console.error(
              "Reconnect failed:",
              error.message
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
    item => item.phone === phone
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

async function sendBirthday(accountCode, data) {
  const sock = sockets.get(accountCode);

  if (!sock || !connected.has(accountCode)) {
    throw new Error(
      `WhatsApp account ${accountCode} is not connected.`
    );
  }

  const phone = normalizePhone(data.phone);
  const name = String(data.name || "").trim();

  if (!name) {
    throw new Error("Celebrant name is missing.");
  }

  const messages = Array.isArray(data.messages)
    ? data.messages
    : [];

  const wishes = messages.slice(0, 20).map(item => {
    const message = String(item.text || "")
      .trim()
      .slice(0, 1000);

    const from = String(item.from || "")
      .trim()
      .slice(0, 100);

    return message
      ? `“${message}”\n— ${from || "A friend"}`
      : "";
  }).filter(Boolean).join("\n\n");

  const privateMessage = wishes
    ? `🎂 Happy Birthday, ${name}!\n\nYour friends sent you these wishes:\n\n${wishes}`
    : `🎂 Happy Birthday, ${name}! Wishing you a wonderful day and an amazing year ahead! 🎉`;

  // Celebrant receives the birthday message.
  await sock.sendMessage(
    `${phone}@s.whatsapp.net`,
    { text: privateMessage }
  );

  // Check groups belonging to THIS connector account.
  const groups = await sock.groupFetchAllParticipating();

  let announcements = 0;

  for (const group of Object.values(groups)) {
    const isMember = (group.participants || []).some(
      participant => {
        const values = [
          participant.id,
          participant.jid,
          participant.phoneNumber
        ];

        return values.some(value => {
          if (
            typeof value !== "string" ||
            value.includes("@lid")
          ) return false;

          const digits = value
            .split("@")[0]
            .split(":")[0]
            .replace(/\D/g, "");

          return digits === phone;
        });
      }
    );

    if (!isMember) continue;

    await sleep(1800);

    try {
      await sock.sendMessage(group.id, {
        text: `🎂 Today is ${name}'s birthday! Please wish them a happy birthday! 🎁`,
        mentions: [`${phone}@s.whatsapp.net`]
      });

      announcements++;

      console.log(
        `Announcement sent by ${accountCode} to ${group.subject || group.id}`
      );
    } catch (error) {
      console.error(
        "Group announcement failed:",
        error.message
      );
    }
  }

  return { ok: true, announcements };
}

async function handleApi(req, res, url) {
  if (req.method === "GET" && url.pathname === "/api/health") {
    return json(res, 200, {
      ok: true,
      totalAccounts: accounts.size,
      connectedAccounts: connected.size,
      formConfigured: Boolean(FORM_ACCOUNT_ENTRY)
    });
  }

  if (req.method === "POST" && url.pathname === "/api/connect") {
    try {
      const body = await readBody(req);
      const phone = normalizePhone(body.phone);
      const result = await connectAccount(phone);

      return json(res, 200, {
        ok: true,
        ...result
      });
    } catch (error) {
      return json(res, 400, { error: error.message });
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
        return json(res, 401, {
          error: "Invalid connection session."
        });
      }

      const isConnected = connected.has(account.accountCode);

      return json(res, 200, {
        ok: true,
        connected: isConnected,
        accountCode: account.accountCode,
        formUrl: isConnected
          ? makeFormLink(account.accountCode)
          : null,
        formConfigured: Boolean(FORM_ACCOUNT_ENTRY)
      });
    } catch (error) {
      return json(res, 400, { error: error.message });
    }
  }

  if (req.method === "POST" && url.pathname === "/send") {
    if (
      !BOT_API_TOKEN ||
      req.headers.authorization !== `Bearer ${BOT_API_TOKEN}`
    ) {
      return json(res, 401, { error: "Unauthorized." });
    }

    try {
      const body = await readBody(req);
      const accountCode = String(body.account_code || "");

      if (!accounts.has(accountCode)) {
        return json(res, 404, {
          error: "Unknown account code."
        });
      }

      const result = await sendBirthday(accountCode, body);

      return json(res, 200, result);
    } catch (error) {
      return json(res, 500, { error: error.message });
    }
  }

  return json(res, 404, { error: "Not found." });
}

function servePublic(req, res, url) {
  const pathname = url.pathname === "/"
    ? "/index.html"
    : url.pathname;

  const allowed = new Set([
    "/index.html",
    "/app.js",
    "/styles.css"
  ]);

  if (!allowed.has(pathname)) {
    return json(res, 404, { error: "Not found." });
  }

  const filePath = path.join(
    PUBLIC_DIR,
    pathname.slice(1)
  );

  const types = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8"
  };

  fs.readFile(filePath, (error, content) => {
    if (error) {
      res.writeHead(500);
      return res.end("Website files are missing.");
    }

    res.writeHead(200, {
      "Content-Type": types[path.extname(filePath)],
      "X-Content-Type-Options": "nosniff"
    });

    res.end(content);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(
    req.url,
    `http://${req.headers.host || "localhost"}`
  );

  if (
    url.pathname.startsWith("/api/") ||
    url.pathname === "/send"
  ) {
    return handleApi(req, res, url);
  }

  if (req.method === "GET") {
    return servePublic(req, res, url);
  }

  return json(res, 404, { error: "Not found." });
});

loadRegistry();

server.listen(PORT, HOST, async () => {
  console.log(`Birthday website running on ${HOST}:${PORT}`);

  for (const account of accounts.values()) {
    try {
      await startAccount(account, false);
    } catch (error) {
      console.error(
        `Could not restore ${account.accountCode}:`,
        error.message
      );
    }
  }
});

function shutdown() {
  console.log("Shutting down Birthday Bot...");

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
