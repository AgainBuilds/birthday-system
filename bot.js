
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

const PAIRING_NUMBER = process.env.WHATSAPP_PAIRING_NUMBER || "";
const BOT_API_TOKEN = process.env.BOT_API_TOKEN || "";

const SHEET_ID = process.env.GOOGLE_SHEET_ID ||
  "1JGSX6gBL1iDjQQhDEj9HvtolHqqSwWDBHzoZuy1xtcM";

const SHEET_RANGE = process.env.GOOGLE_SHEET_RANGE || "Sheet1!A:E";
const MAX_BODY_SIZE = 100 * 1024;
const OTP_LIFETIME = 5 * 60 * 1000;
const VERIFIED_LIFETIME = 30 * 60 * 1000;
const RESEND_WAIT = 60 * 1000;

let sock = null;
let whatsappConnected = false;
let reconnectTimer = null;
let reconnecting = false;

const otpChallenges = new Map();
const verifiedSessions = new Map();
const phoneRequestHistory = new Map();
const ipRequestHistory = new Map();

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// --------------------------------------------------
// General helpers
// --------------------------------------------------

function sendJson(res, status, payload) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  });
  res.end(JSON.stringify(payload));
}

function normalizePhone(value) {
  let digits = String(value || "").replace(/\D/g, "");

  if (digits.startsWith("0")) {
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
    let rejected = false;

    req.on("data", chunk => {
      if (rejected) return;

      body += chunk.toString();

      if (Buffer.byteLength(body) > MAX_BODY_SIZE) {
        rejected = true;
        reject(new Error("Request is too large."));
        req.destroy();
      }
    });

    req.on("end", () => {
      if (rejected) return;

      try {
        resolve(JSON.parse(body || "{}"));
      } catch {
        reject(new Error("Invalid request data."));
      }
    });

    req.on("error", reject);
  });
}

function cleanExpiredSessions() {
  const now = Date.now();

  for (const [phone, challenge] of otpChallenges) {
    if (now > challenge.expiresAt) otpChallenges.delete(phone);
  }

  for (const [token, session] of verifiedSessions) {
    if (now > session.expiresAt) verifiedSessions.delete(token);
  }
}

function checkRateLimit(map, key, limit, windowMs) {
  const now = Date.now();
  let record = map.get(key);

  if (!record || now - record.startedAt > windowMs) {
    record = { count: 0, startedAt: now };
  }

  record.count += 1;
  map.set(key, record);

  return record.count <= limit;
}

function getClientIp(req) {
  // Render supplies this header for requests passing through its proxy.
  return String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "")
    .split(",")[0]
    .trim()
    .slice(0, 100);
}

function validDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value || ""))) return false;

  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) &&
    date.toISOString().slice(0, 10) === value;
}

// --------------------------------------------------
// WhatsApp connection using pairing code
// --------------------------------------------------

async function connectWhatsApp() {
  if (reconnecting) return;
  reconnecting = true;

  try {
    fs.mkdirSync(AUTH_DIR, { recursive: true });

    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);

    sock = makeWASocket({
      auth: state,
      printQRInTerminal: false,
      logger: pino({ level: "silent" }),
      markOnlineOnConnect: false,
      syncFullHistory: false,
      shouldSyncHistoryMessage: () => false
    });

    sock.ev.on("creds.update", saveCreds);

    sock.ev.on("connection.update", update => {
      const { connection, lastDisconnect } = update;

      if (connection === "open") {
        whatsappConnected = true;
        console.log("WhatsApp sender connected successfully.");
      }

      if (connection === "close") {
        whatsappConnected = false;

        const statusCode = lastDisconnect?.error?.output?.statusCode;

        if (statusCode === DisconnectReason.loggedOut) {
          console.error(
            "WhatsApp logged out. Remove the saved session and pair again."
          );
          return;
        }

        console.log("WhatsApp connection closed. Reconnecting...");

        if (!reconnectTimer) {
          reconnectTimer = setTimeout(() => {
            reconnectTimer = null;
            reconnecting = false;
            connectWhatsApp().catch(console.error);
          }, 8000);
        }
      }
    });

    // Generate a pairing code only when this WhatsApp account
    // has not already been linked.
    if (!state.creds.registered) {
      if (!PAIRING_NUMBER) {
        console.error(
          "Set WHATSAPP_PAIRING_NUMBER in Render to generate a pairing code."
        );
      } else {
        setTimeout(async () => {
          try {
            if (state.creds.registered || !sock) return;

            const code = await sock.requestPairingCode(
              normalizePhone(PAIRING_NUMBER)
            );

            console.log("");
            console.log("==================================");
            console.log("WHATSAPP PAIRING CODE:", code);
            console.log("Open WhatsApp > Linked Devices");
            console.log("Choose Link with phone number instead.");
            console.log("Enter the pairing code above.");
            console.log("==================================");
            console.log("");
          } catch (error) {
            console.error("Could not generate WhatsApp pairing code:", error.message);
          }
        }, 3000);
      }
    } else {
      console.log("Saved WhatsApp session found. Reconnecting automatically...");
    }
  } catch (error) {
    console.error("WhatsApp startup error:", error.message);

    if (!reconnectTimer) {
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        reconnecting = false;
        connectWhatsApp().catch(console.error);
      }, 10000);
    }
  } finally {
    reconnecting = false;
  }
}

async function sendWhatsAppMessage(phone, message) {
  if (!sock || !whatsappConnected) {
    throw new Error("The WhatsApp sender is not connected yet.");
  }

  await sock.sendMessage(`${phone}@s.whatsapp.net`, {
    text: message
  });
}

// --------------------------------------------------
// Existing birthday notifier functionality
// --------------------------------------------------

function participantMatches(participant, phone) {
  const values = [
    participant.id,
    participant.jid,
    participant.phoneNumber
  ];

  return values.some(value => {
    if (typeof value !== "string" || value.includes("@lid")) return false;

    const digits = value
      .split("@")[0]
      .split(":")[0]
      .replace(/\D/g, "");

    return digits === phone;
  });
}

async function announceInBirthdayGroups(phone, name) {
  if (!sock || !whatsappConnected) return;

  const groups = await sock.groupFetchAllParticipating();

  for (const group of Object.values(groups)) {
    const isMember = (group.participants || []).some(participant =>
      participantMatches(participant, phone)
    );

    if (!isMember) continue;

    await sleep(3000);

    try {
      await sock.sendMessage(group.id, {
        text:
          `🎂 Today is @${phone}'s birthday! ` +
          `Wish ${name} a happy birthday... and don't forget your gifts! 😂🎁`,
        mentions: [`${phone}@s.whatsapp.net`]
      });

      console.log(`Birthday announcement sent to ${group.subject}`);
    } catch (error) {
      console.error(
        `Group announcement failed in ${group.subject}:`,
        error.message
      );
    }
  }
}

async function handleNotifierSend(data) {
  const name = String(data.name || "").trim();
  const phone = normalizePhone(data.phone);
  const messages = Array.isArray(data.messages) ? data.messages : [];

  if (!name || name.length > 100) {
    throw new Error("A valid name is required.");
  }

  if (messages.length > 20) {
    throw new Error("A maximum of 20 birthday messages is allowed.");
  }

  const wishes = messages.map(item => {
    const text = String(item.text || "").trim().slice(0, 2000);
    const from = String(item.from || "").trim().slice(0, 100);
    return `"${text}"\n- ${from}`;
  }).join("\n\n");

  const message = wishes
    ? `🎂 Happy Birthday ${name}!\n\nHere's what your friends say:\n\n${wishes}`
    : `🎂 Happy Birthday ${name}! Wishing you an amazing day!`;

  await sendWhatsAppMessage(phone, message);

  try {
    await announceInBirthdayGroups(phone, name);
  } catch (error) {
    console.error("Could not complete group announcements:", error.message);
  }

  return { ok: true };
}

// --------------------------------------------------
// Google Sheets integration
// --------------------------------------------------

function base64url(value) {
  return Buffer.from(value)
    .toString("base64")
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
}

async function getGoogleAccessToken() {
  const raw = process.env.GOOGLE_SERVICE_ACCOUNT_JSON;

  if (!raw) {
    throw new Error("Google Sheets credentials are not configured.");
  }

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
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");

  const assertion = `${unsigned}.${signature}`;

  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded"
    },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion
    })
  });

  const result = await response.json();

  if (!response.ok || !result.access_token) {
    throw new Error(
      result.error_description || "Google authentication failed."
    );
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
    throw new Error(
      result.error?.message || "Could not save the form to Google Sheets."
    );
  }

  return result;
}

// --------------------------------------------------
// API routes
// --------------------------------------------------

async function handleApi(req, res, url) {
  if (req.method === "GET" && url.pathname === "/api/health") {
    return sendJson(res, 200, {
      ok: true,
      whatsappConnected
    });
  }

  if (req.method === "POST" && url.pathname === "/api/request-code") {
    cleanExpiredSessions();

    const ip = getClientIp(req);

    if (!checkRateLimit(ipRequestHistory, ip, 10, 60 * 60 * 1000)) {
      return sendJson(res, 429, {
        error: "Too many requests. Please try again later."
      });
    }

    try {
      const body = await readBody(req);
      const phone = normalizePhone(body.phone);
      const existing = otpChallenges.get(phone);

      if (existing && Date.now() - existing.sentAt < RESEND_WAIT) {
        return sendJson(res, 429, {
          error: "Please wait one minute before requesting another code."
        });
      }

      if (!checkRateLimit(phoneRequestHistory, phone, 5, 60 * 60 * 1000)) {
        return sendJson(res, 429, {
          error: "Too many codes requested for this number. Try again later."
        });
      }

      if (!whatsappConnected) {
        return sendJson(res, 503, {
          error: "The WhatsApp sender is temporarily unavailable. Please try again shortly."
        });
      }

      const code = String(crypto.randomInt(100000, 1000000));

      await sendWhatsAppMessage(
        phone,
        `Your birthday appreciation verification code is ${code}. ` +
        `It expires in 5 minutes. Do not share this code with anyone.`
      );

      otpChallenges.set(phone, {
        code,
        sentAt: Date.now(),
        expiresAt: Date.now() + OTP_LIFETIME,
        attempts: 0
      });

      return sendJson(res, 200, {
        ok: true,
        message: "Verification code sent to your WhatsApp."
      });
    } catch (error) {
      return sendJson(res, 400, { error: error.message });
    }
  }

  if (req.method === "POST" && url.pathname === "/api/verify-code") {
    cleanExpiredSessions();

    try {
      const body = await readBody(req);
      const phone = normalizePhone(body.phone);
      const code = String(body.code || "").trim();
      const challenge = otpChallenges.get(phone);

      if (!challenge) {
        return sendJson(res, 400, {
          error: "No active code found. Request a new code."
        });
      }

      if (Date.now() > challenge.expiresAt) {
        otpChallenges.delete(phone);
        return sendJson(res, 400, {
          error: "Your code has expired. Request another one."
        });
      }

      challenge.attempts += 1;

      if (challenge.attempts > 5) {
        otpChallenges.delete(phone);
        return sendJson(res, 429, {
          error: "Too many incorrect attempts. Request a new code."
        });
      }

      if (!/^\d{6}$/.test(code) || code !== challenge.code) {
        return sendJson(res, 400, {
          error: "Incorrect verification code."
        });
      }

      otpChallenges.delete(phone);

      const token = crypto.randomBytes(32).toString("hex");

      verifiedSessions.set(token, {
        phone,
        expiresAt: Date.now() + VERIFIED_LIFETIME
      });

      return sendJson(res, 200, {
        ok: true,
        token,
        message: "Your number has been verified."
      });
    } catch (error) {
      return sendJson(res, 400, { error: error.message });
    }
  }

  if (req.method === "POST" && url.pathname === "/api/submit") {
    cleanExpiredSessions();

    try {
      const body = await readBody(req);
      const token = String(body.token || "");
      const session = verifiedSessions.get(token);

      if (!session || Date.now() > session.expiresAt) {
        verifiedSessions.delete(token);
        return sendJson(res, 401, {
          error: "Your verification has expired. Please verify your number again."
        });
      }

      const name = String(body.name || "").trim();
      const birthday = String(body.birthday || "").trim();
      const message = String(body.message || "").trim();

      if (!name || name.length > 100) {
        return sendJson(res, 400, {
          error: "Please enter a valid name."
        });
      }

      if (!validDate(birthday)) {
        return sendJson(res, 400, {
          error: "Please enter a valid birthday."
        });
      }

      if (!message || message.length > 3000) {
        return sendJson(res, 400, {
          error: "Please enter your appreciation message (maximum 3000 characters)."
        });
      }

      await saveSubmission([
        new Date().toISOString(),
        name,
        session.phone,
        message,
        birthday
      ]);

      verifiedSessions.delete(token);

      return sendJson(res, 200, {
        ok: true,
        message: "Your response has been submitted successfully."
      });
    } catch (error) {
      console.error("Form submission failed:", error.message);
      return sendJson(res, 500, {
        error: "We could not save your response. Please try again."
      });
    }
  }

  // Preserve the existing birthday notifier endpoint.
  if (req.method === "POST" && url.pathname === "/send") {
    if (!BOT_API_TOKEN ||
        req.headers.authorization !== `Bearer ${BOT_API_TOKEN}`) {
      return sendJson(res, 401, { error: "Unauthorized." });
    }

    try {
      const body = await readBody(req);
      const result = await handleNotifierSend(body);
      return sendJson(res, 200, result);
    } catch (error) {
      console.error("Notifier send failed:", error.message);
      return sendJson(res, 500, { error: error.message });
    }
  }

  return sendJson(res, 404, { error: "Not found." });
}

// --------------------------------------------------
// Public website files
// --------------------------------------------------

function servePublicFile(req, res, url) {
  const pathname = url.pathname === "/" ? "/index.html" : url.pathname;

  const allowed = new Set([
    "/index.html",
    "/app.js",
    "/styles.css"
  ]);

  if (!allowed.has(pathname)) {
    return sendJson(res, 404, { error: "Not found." });
  }

  const filePath = path.join(PUBLIC_DIR, pathname.slice(1));

  const contentTypes = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8"
  };

  fs.readFile(filePath, (error, content) => {
    if (error) {
      res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
      return res.end("Website files are missing.");
    }

    res.writeHead(200, {
      "Content-Type": contentTypes[path.extname(filePath)],
      "X-Content-Type-Options": "nosniff"
    });

    res.end(content);
  });
}

// --------------------------------------------------
// Server
// --------------------------------------------------

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);

  if (url.pathname.startsWith("/api/") ||
      url.pathname === "/send") {
    return handleApi(req, res, url);
  }

  if (req.method === "GET") {
    return servePublicFile(req, res, url);
  }

  return sendJson(res, 404, { error: "Not found." });
});

server.listen(PORT, HOST, () => {
  console.log(`Birthday Appreciation website running on port ${PORT}`);
  connectWhatsApp().catch(error => {
    console.error("WhatsApp connection failed:", error.message);
  });
});
