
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
const AUTH_DIR = path.resolve(process.env.AUTH_DIR || "./auth_info");
const PUBLIC_DIR = path.join(__dirname, "public");
const REGISTRY_FILE = path.join(AUTH_DIR, "accounts.json");

const BOT_API_TOKEN = process.env.BOT_API_TOKEN || "";
const SHEET_ID = process.env.GOOGLE_SHEET_ID ||
  "1JGSX6gBL1iDjQQhDEj9HvtolHqqSwWDBHzoZuy1xtcM";
const SHEET_RANGE = process.env.GOOGLE_SHEET_RANGE || "Sheet1!A:F";

const MAX_BODY_SIZE = 100 * 1024;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const accounts = new Map();
const sockets = new Map();
const connected = new Set();
const starting = new Map();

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
      body += chunk.toString();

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

function validDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value || ""))) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) &&
    date.toISOString().slice(0, 10) === value;
}

function saveRegistry() {
  fs.mkdirSync(AUTH_DIR, { recursive: true });
  const data = [...accounts.values()];
  fs.writeFileSync(REGISTRY_FILE, JSON.stringify(data, null, 2));
}

function loadRegistry() {
  fs.mkdirSync(AUTH_DIR, { recursive: true });

  if (!fs.existsSync(REGISTRY_FILE)) return;

  try {
    const data = JSON.parse(fs.readFileSync(REGISTRY_FILE, "utf8"));
    for (const account of data) {
      if (account.accountCode && account.phone) {
        accounts.set(account.accountCode, account);
      }
    }
  } catch (error) {
    console.error("Could not load account registry:", error.message);
  }
}

function makeAccountCode() {
  let code;

  do {
    code = "BD-" + crypto.randomBytes(4).toString("hex").toUpperCase();
  } while (accounts.has(code));

  return code;
}

function tokenHash(token) {
  return crypto.createHash("sha256").update(token).digest("hex");
}

function getAccountFromToken(token) {
  if (!token) return null;
  const hash = tokenHash(token);

  for (const account of accounts.values()) {
    if (account.tokenHash &&
        crypto.timingSafeEqual(
          Buffer.from(account.tokenHash, "hex"),
          Buffer.from(hash, "hex")
        )) {
      return account;
    }
  }

  return null;
}

async function startAccount(account, requestPairing = false) {
  if (starting.has(account.accountCode)) {
    return starting.get(account.accountCode);
  }

  const task = (async () => {
    const sessionDir = path.join(AUTH_DIR, account.accountCode);
    fs.mkdirSync(sessionDir, { recursive: true });

    const { state, saveCreds } = await useMultiFileAuthState(sessionDir);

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
        console.log(`WhatsApp connected: ${account.accountCode}`);
      }

      if (connection === "close") {
        connected.delete(account.accountCode);

        const status = lastDisconnect?.error?.output?.statusCode;

        if (status === DisconnectReason.loggedOut) {
          console.log(`${account.accountCode} logged out. It must be linked again.`);
          sockets.delete(account.accountCode);
          return;
        }

        setTimeout(() => {
          startAccount(account, false).catch(error =>
            console.error("Reconnect failed:", error.message)
          );
        }, 8000);
      }
    });

    let pairingCode = null;

    if (!state.creds.registered && requestPairing) {
      await sleep(1500);
      pairingCode = await sock.requestPairingCode(account.phone);
    }

    return { pairingCode, alreadyLinked: state.creds.registered };
  })();

  starting.set(account.accountCode, task);

  try {
    return await task;
  } finally {
    starting.delete(account.accountCode);
  }
}

async function connectAccount(phone) {
  let account = [...accounts.values()].find(item => item.phone === phone);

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
  saveRegistry();

  let result = { pairingCode: null, alreadyLinked: false };

  if (connected.has(account.accountCode)) {
    result.alreadyLinked = true;
  } else {
    result = await startAccount(account, true);
  }

  return {
    token,
    accountCode: account.accountCode,
    pairingCode: result.pairingCode,
    alreadyLinked: connected.has(account.accountCode)
  };
}

// --------------------------------------------------
// Google Sheets
// --------------------------------------------------

function base64url(value) {
  return Buffer.from(value).toString("base64")
    .replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

async function getGoogleAccessToken() {
  const raw = process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
  if (!raw) throw new Error("Google credentials are not configured.");

  const credentials = JSON.parse(raw);
  const now = Math.floor(Date.now() / 1000);

  const header = base64url(JSON.stringify({
    alg: "RS256",
    typ: "JWT"
  }));

  const claim = base64url(JSON.stringify({
    iss: credentials.client_email,
    scope: "https://www.googleapis.com/auth/spreadsheets",
    aud: "https://oauth2.googleapis.com/token",
    iat: now,
    exp: now + 3600
  }));

  const unsigned = `${header}.${claim}`;
  const signer = crypto.createSign("RSA-SHA256");
  signer.update(unsigned);

  const signature = signer.sign(credentials.private_key, "base64")
    .replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");

  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: `${unsigned}.${signature}`
    })
  });

  const result = await response.json();

  if (!response.ok || !result.access_token) {
    throw new Error(result.error_description || "Google authentication failed.");
  }

  return result.access_token;
}

async function saveSubmission(values) {
  const accessToken = await getGoogleAccessToken();

  const endpoint =
    `https://sheets.googleapis.com/v4/spreadsheets/${SHEET_ID}/values/` +
    `${encodeURIComponent(SHEET_RANGE)}:append` +
    "?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS";

  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      majorDimension: "ROWS",
      values: [values]
    })
  });

  const result = await response.json();

  if (!response.ok) {
    throw new Error(result.error?.message || "Could not save submission.");
  }

  return result;
}

// --------------------------------------------------
// Birthday sending
// --------------------------------------------------

function participantMatches(participant, phone) {
  const values = [
    participant.id,
    participant.jid,
    participant.phoneNumber
  ];

  return values.some(value => {
    if (typeof value !== "string" || value.includes("@lid")) return false;

    const digits = value.split("@")[0].split(":")[0].replace(/\D/g, "");
    return digits === phone;
  });
}

async function sendBirthday(accountCode, data) {
  const sock = sockets.get(accountCode);

  if (!sock || !connected.has(accountCode)) {
    throw new Error(`WhatsApp account ${accountCode} is not connected.`);
  }

  const phone = normalizePhone(data.phone);
  const name = String(data.name || "").trim();

  if (!name) throw new Error("Birthday name is required.");

  const messages = Array.isArray(data.messages) ? data.messages : [];
  const wishes = messages.slice(0, 20).map(item => {
    const text = String(item.text || "").trim().slice(0, 2000);
    const from = String(item.from || "").trim().slice(0, 100);
    return text ? `"${text}"\n- ${from}` : "";
  }).filter(Boolean).join("\n\n");

  const message = wishes
    ? `🎂 Happy Birthday ${name}!\n\nHere's what your friends say:\n\n${wishes}`
    : `🎂 Happy Birthday ${name}! Wishing you an amazing day!`;

  await sock.sendMessage(`${phone}@s.whatsapp.net`, { text: message });

  const groups = await sock.groupFetchAllParticipating();

  for (const group of Object.values(groups)) {
    const isMember = (group.participants || []).some(participant =>
      participantMatches(participant, phone)
    );

    if (!isMember) continue;

    await sleep(2500);

    try {
      await sock.sendMessage(group.id, {
        text: `🎂 Today is @${phone}'s birthday! Wish ${name} a happy birthday! 🎁`,
        mentions: [`${phone}@s.whatsapp.net`]
      });

      console.log(`Announcement sent by ${accountCode} to ${group.subject}`);
    } catch (error) {
      console.error(`Group send failed (${group.subject}):`, error.message);
    }
  }

  return { ok: true };
}

// --------------------------------------------------
// API
// --------------------------------------------------

async function handleApi(req, res, url) {
  if (req.method === "GET" && url.pathname === "/api/health") {
    return json(res, 200, {
      ok: true,
      connectedAccounts: connected.size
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
      console.error("Connection request failed:", error.message);
      return json(res, 400, { error: error.message });
    }
  }

  if (req.method === "POST" && url.pathname === "/api/connect-status") {
    try {
      const body = await readBody(req);
      const account = getAccountFromToken(String(body.token || ""));

      if (!account) return json(res, 401, { error: "Invalid connection session." });

      return json(res, 200, {
        ok: true,
        connected: connected.has(account.accountCode),
        accountCode: account.accountCode
      });
    } catch (error) {
      return json(res, 400, { error: error.message });
    }
  }

  if (req.method === "POST" && url.pathname === "/api/submit") {
    try {
      const body = await readBody(req);
      const account = getAccountFromToken(String(body.token || ""));

      if (!account) {
        return json(res, 401, { error: "Connect your WhatsApp account first." });
      }

      if (!connected.has(account.accountCode)) {
        return json(res, 409, { error: "Your WhatsApp account is not connected." });
      }

      const name = String(body.name || "").trim();
      const birthday = String(body.birthday || "").trim();
      const message = String(body.message || "").trim();

      if (!name || name.length > 100) {
        return json(res, 400, { error: "Enter a valid name." });
      }

      if (!validDate(birthday)) {
        return json(res, 400, { error: "Enter a valid birthday." });
      }

      if (!message || message.length > 3000) {
        return json(res, 400, { error: "Enter your appreciation message." });
      }

      await saveSubmission([
        new Date().toISOString(),
        name,
        account.phone,
        message,
        birthday,
        account.accountCode
      ]);

      return json(res, 200, {
        ok: true,
        accountCode: account.accountCode,
        message: "Your birthday details have been submitted successfully."
      });
    } catch (error) {
      console.error("Submission failed:", error.message);
      return json(res, 500, { error: "We could not save your submission. Please try again." });
    }
  }

  if (req.method === "POST" && url.pathname === "/send") {
    if (!BOT_API_TOKEN ||
        req.headers.authorization !== `Bearer ${BOT_API_TOKEN}`) {
      return json(res, 401, { error: "Unauthorized." });
    }

    try {
      const body = await readBody(req);
      const accountCode = String(body.account_code || "");
      if (!accounts.has(accountCode)) {
        return json(res, 404, { error: "Unknown account code." });
      }

      const result = await sendBirthday(accountCode, body);
      return json(res, 200, result);
    } catch (error) {
      console.error("Birthday send failed:", error.message);
      return json(res, 500, { error: error.message });
    }
  }

  return json(res, 404, { error: "Not found." });
}

// --------------------------------------------------
// Public website
// --------------------------------------------------

function servePublic(req, res, url) {
  const pathname = url.pathname === "/" ? "/index.html" : url.pathname;
  const allowed = new Set(["/index.html", "/app.js", "/styles.css"]);

  if (!allowed.has(pathname)) return json(res, 404, { error: "Not found." });

  const filePath = path.join(PUBLIC_DIR, pathname.slice(1));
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
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);

  if (url.pathname.startsWith("/api/") || url.pathname === "/send") {
    return handleApi(req, res, url);
  }

  if (req.method === "GET") return servePublic(req, res, url);
  return json(res, 404, { error: "Not found." });
});

loadRegistry();

server.listen(PORT, HOST, async () => {
  console.log(`Birthday website running on port ${PORT}`);

  for (const account of accounts.values()) {
    try {
      await startAccount(account, false);
    } catch (error) {
      console.error(`Could not restore ${account.accountCode}:`, error.message);
    }
  }
});
