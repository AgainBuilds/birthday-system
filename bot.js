/**
 * Birthday Appreciation System
 * Web dashboard + WhatsApp bot
 *
 * Ladder:
 *  1. Open dashboard
 *  2. Click Connect → scan QR
 *  3. Click Get Form
 *  4. Keep the process running
 */
const {
    default: makeWASocket,
    useMultiFileAuthState,
    fetchLatestBaileysVersion,
    DisconnectReason
} = require('@whiskeysockets/baileys');
const qrcodeTerminal = require('qrcode-terminal');
const http = require('http');
const fs = require('fs');
const path = require('path');
const pino = require('pino');
const { URL } = require('url');

const PORT = Number(process.env.PORT) || 3000;
const AUTH_DIR = path.resolve(process.env.AUTH_DIR || path.join(__dirname, 'auth_info'));
const BOT_API_TOKEN = process.env.BOT_API_TOKEN || '';
const DASHBOARD_USER = process.env.DASHBOARD_USER || 'admin';
const DASHBOARD_PASSWORD = process.env.DASHBOARD_PASSWORD || '';
const HOST = process.env.HOST || '0.0.0.0';
const MAX_BODY_BYTES = 1024 * 1024;
const RECONNECT_DELAY_MS = 8000;
const GROUP_DELAY_MS = [3000, 8000];

// ── CHANGE THIS to your real Google Form link ──────────────────────────────
const FORM_URL = process.env.FORM_URL || 'https://docs.google.com/forms/d/e/1FAIpQLSd_YOUR_FORM_ID/viewform';
// ───────────────────────────────────────────────────────────────────────────

let sock = null;
let connected = false;
let currentQR = null;
let lastError = null;
let statusMessage = 'Step 1 of 3 — Click Connect WhatsApp';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const randomBetween = ([min, max]) => min + Math.random() * (max - min);

// ------------------------------------------------------------ WhatsApp ----
async function startBot(forceNew = false) {
    if (forceNew) {
        if (fs.existsSync(AUTH_DIR)) {
            fs.rmSync(AUTH_DIR, { recursive: true, force: true });
        }
        connected = false;
        currentQR = null;
        statusMessage = 'Starting connection… scan the QR when it appears';
    }

    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);

    let version;
    try {
        ({ version } = await fetchLatestBaileysVersion());
    } catch { /* offline fallback */ }

    sock = makeWASocket({
        auth: state,
        version,
        printQRInTerminal: false,
        markOnlineOnConnect: false,
        syncFullHistory: false,
        shouldSyncHistoryMessage: () => false,
        getMessage: async () => undefined,
        logger: pino({ level: 'silent' })
    });

    sock.ev.on('connection.update', ({ connection, qr, lastDisconnect }) => {
        if (qr) {
            currentQR = qr;
            statusMessage = 'Step 2 of 3 — Scan this QR with WhatsApp → Linked devices';
            console.log('📱 QR ready. Open the dashboard and scan.');
            qrcodeTerminal.generate(qr, { small: true });
        }

        if (connection === 'open') {
            connected = true;
            currentQR = null;
            statusMessage = 'Step 3 of 3 — Connected! Now click Get Form';
            lastError = null;
            console.log('✅ WhatsApp connected.');
        }

        if (connection === 'close') {
            connected = false;
            currentQR = null;
            const code = lastDisconnect?.error?.output?.statusCode;

            if (code === DisconnectReason.loggedOut) {
                statusMessage = 'Logged out. Click Connect to start again.';
                lastError = 'Logged out';
                console.error('🚪 Logged out. Reconnect from the dashboard.');
            } else {
                statusMessage = `Connection closed. Reconnecting…`;
                console.log(`❌ Closed (code ${code ?? '?'}). Reconnecting in ${RECONNECT_DELAY_MS / 1000}s…`);
                setTimeout(() => startBot().catch(onStartError), RECONNECT_DELAY_MS);
            }
        }
    });

    sock.ev.on('creds.update', saveCreds);
}

function onStartError(err) {
    lastError = err.message;
    statusMessage = 'Failed to start: ' + err.message;
    console.error('⚠️ Start error:', err.message);
    setTimeout(() => startBot().catch(onStartError), RECONNECT_DELAY_MS);
}

// ------------------------------------------------------------ messages ----
async function sendPrivateMessage(phone, name, messages) {
    let body;
    if (messages.length > 0) {
        const wishList = messages.map((m) => `"${m.text}"\n- ${m.from}`).join('\n\n');
        body =
            `🎂 Happy Birthday ${name}! We the entirety of this great community wish you a happy birthday. ` +
            `And of course, your friends didn't miss out.\n\nHere's what your friends say:\n\n${wishList}`;
    } else {
        body =
            `🎂 Happy Birthday ${name}! We the entirety of this great community wish you a happy birthday. ` +
            `Wishing you an amazing day!`;
    }
    await sock.sendMessage(`${phone}@s.whatsapp.net`, { text: body });
    console.log(`✅ Private message sent to ${name}`);
}

async function sendGroupAnnouncement(phone, group) {
    await sock.sendMessage(group.id, {
        text: `🎂 Today is @${phone}'s birthday! Wish them a happy birthday... and don't forget your gifts! 😂🎁`,
        mentions: [`${phone}@s.whatsapp.net`]
    });
    console.log(`✅ Group announcement sent in ${group.subject}`);
}

function participantMatches(participant, phone) {
    const candidates = [participant.id, participant.jid, participant.phoneNumber, participant.lid, participant.lidJid];
    return candidates.some((value) => {
        if (typeof value !== 'string' || value.includes('@lid')) return false;
        const digits = value.split('@')[0].split(':')[0].replace(/\D/g, '');
        return digits === phone;
    });
}

async function getMatchingGroups(phone) {
    const allGroups = await sock.groupFetchAllParticipating();
    const groups = Object.values(allGroups);
    const matching = groups.filter((g) => (g.participants || []).some((p) => participantMatches(p, phone)));

    if (matching.length === 0 && groups.length > 0) {
        const onlyLids = groups.every((g) =>
            (g.participants || []).every((p) => !p.phoneNumber && String(p.id).includes('@lid'))
        );
        if (onlyLids) {
            console.warn('⚠️ Groups only expose LID ids. Consider upgrading Baileys.');
        }
    }
    return matching;
}

let queue = Promise.resolve();
function enqueue(task) {
    const run = queue.then(task, task);
    queue = run.catch(() => {});
    return run;
}

async function handleBirthday({ name, phone, messages }) {
    await sendPrivateMessage(phone, name, messages);

    let groupsSent = 0;
    let groupsFailed = 0;
    try {
        const groups = await getMatchingGroups(phone);
        console.log(`Found ${groups.length} matching group(s) for ${name}`);
        for (const group of groups) {
            await sleep(randomBetween(GROUP_DELAY_MS));
            try {
                await sendGroupAnnouncement(phone, group);
                groupsSent++;
            } catch (err) {
                groupsFailed++;
                console.warn(`⚠️ Group failed in ${group.subject}: ${err.message}`);
            }
        }
    } catch (err) {
        console.warn(`⚠️ Could not fetch groups: ${err.message}`);
    }
    return { groupsSent, groupsFailed };
}

function validate(data) {
    if (!data || typeof data !== 'object') return 'Body must be a JSON object';
    if (typeof data.name !== 'string' || !data.name.trim() || data.name.length > 100) return 'Invalid name';
    if (typeof data.phone !== 'string' || !/^\d{10,15}$/.test(data.phone)) return 'Invalid phone';
    if (!Array.isArray(data.messages) || data.messages.length > 20) return 'messages must be an array of up to 20 items';
    for (const m of data.messages) {
        if (!m || typeof m.text !== 'string' || typeof m.from !== 'string') return 'Each message needs string "text" and "from"';
    }
    return null;
}

function reply(res, status, payload) {
    res.writeHead(status, {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*'
    });
    res.end(JSON.stringify(payload));
}

// ---------------------------------------------------------- Ladder UI ----
const DASHBOARD_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Birthday System</title>
  <script src="https://cdn.jsdelivr.net/npm/qrcode@1.5.4/build/qrcode.min.js"></script>
  <style>
    :root {
      --bg: #0b1220;
      --card: #111827;
      --line: #1f2937;
      --green: #22c55e;
      --green-dim: #16a34a;
      --blue: #3b82f6;
      --text: #f8fafc;
      --muted: #94a3b8;
      --warn: #f59e0b;
      --danger: #ef4444;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
      background: var(--bg);
      color: var(--text);
      min-height: 100vh;
      display: flex;
      flex-direction: column;
      align-items: center;
      padding: 2.5rem 1rem 3rem;
    }
    h1 {
      font-size: 1.6rem;
      font-weight: 700;
      letter-spacing: -0.02em;
      margin-bottom: 0.35rem;
    }
    .tag {
      color: var(--muted);
      font-size: 0.9rem;
      margin-bottom: 2.2rem;
    }
    .ladder {
      width: 100%;
      max-width: 440px;
      display: flex;
      flex-direction: column;
      gap: 0;
    }
    .step {
      background: var(--card);
      border: 1px solid var(--line);
      border-radius: 12px;
      padding: 1.25rem 1.4rem;
      position: relative;
      transition: border-color 0.2s;
    }
    .step + .step { margin-top: 12px; }
    .step.active { border-color: var(--green); }
    .step.done { border-color: #166534; opacity: 0.85; }
    .step-header {
      display: flex;
      align-items: center;
      gap: 0.75rem;
      margin-bottom: 0.6rem;
    }
    .badge {
      width: 28px;
      height: 28px;
      border-radius: 50%;
      background: #1e293b;
      color: var(--muted);
      font-size: 0.85rem;
      font-weight: 700;
      display: flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
    }
    .step.active .badge { background: var(--green); color: #052e16; }
    .step.done .badge { background: #166534; color: #bbf7d0; }
    .step-title { font-weight: 600; font-size: 1rem; }
    .step-body { color: var(--muted); font-size: 0.88rem; line-height: 1.45; }
    .status-box {
      margin-top: 0.9rem;
      padding: 0.7rem 0.9rem;
      background: #0b1220;
      border-radius: 8px;
      font-size: 0.9rem;
      min-height: 2.6rem;
      display: flex;
      align-items: center;
    }
    .status-box.ok { color: var(--green); }
    .status-box.warn { color: var(--warn); }
    .status-box.err { color: var(--danger); }
    #qr-wrap {
      display: none;
      margin: 1rem auto 0;
      padding: 12px;
      background: #fff;
      border-radius: 10px;
      width: fit-content;
    }
    .actions {
      margin-top: 1rem;
      display: flex;
      flex-wrap: wrap;
      gap: 0.5rem;
    }
    .btn {
      border: none;
      border-radius: 8px;
      padding: 0.7rem 1.25rem;
      font-size: 0.95rem;
      font-weight: 600;
      cursor: pointer;
      transition: transform 0.12s, background 0.15s;
    }
    .btn:active { transform: scale(0.97); }
    .btn-primary { background: var(--green); color: #052e16; }
    .btn-primary:hover { background: var(--green-dim); }
    .btn-primary:disabled { background: #334155; color: #64748b; cursor: not-allowed; }
    .btn-secondary { background: var(--blue); color: #fff; }
    .btn-secondary:hover { background: #2563eb; }
    .btn-secondary:disabled { background: #334155; color: #64748b; cursor: not-allowed; }
    .foot {
      margin-top: 2.5rem;
      color: var(--muted);
      font-size: 0.8rem;
      text-align: center;
      max-width: 360px;
      line-height: 1.5;
    }
  </style>
</head>
<body>
  <h1>Birthday System</h1>
  <p class="tag">One ladder. Three steps. Done.</p>

  <div class="ladder">
    <!-- Step 1 -->
    <div class="step" id="step1">
      <div class="step-header">
        <div class="badge">1</div>
        <div class="step-title">Connect WhatsApp</div>
      </div>
      <div class="step-body">
        Link the number that will send the birthday messages.
      </div>
      <div class="actions">
        <button id="btn-connect" class="btn btn-primary" onclick="connect()">Connect WhatsApp</button>
      </div>
    </div>

    <!-- Step 2 -->
    <div class="step" id="step2">
      <div class="step-header">
        <div class="badge">2</div>
        <div class="step-title">Scan the QR code</div>
      </div>
      <div class="step-body">
        Open WhatsApp → Linked devices → Link a device → point the camera at the code.
      </div>
      <div id="status" class="status-box">Waiting for connection…</div>
      <div id="qr-wrap"><canvas id="qrcode"></canvas></div>
    </div>

    <!-- Step 3 -->
    <div class="step" id="step3">
      <div class="step-header">
        <div class="badge">3</div>
        <div class="step-title">Get Form</div>
      </div>
      <div class="step-body">
        After WhatsApp is connected, open the form so people can submit birthdays &amp; messages.
      </div>
      <div class="actions">
        <button id="btn-form" class="btn btn-secondary" onclick="getForm()" disabled>Get Form</button>
      </div>
    </div>
  </div>

  <p class="foot">
    Keep this process running after you connect.<br>
    The daily notifier talks to it automatically.
  </p>

  <script>
    const statusEl   = document.getElementById('status');
    const qrWrap     = document.getElementById('qr-wrap');
    const canvas     = document.getElementById('qrcode');
    const btnConnect = document.getElementById('btn-connect');
    const btnForm    = document.getElementById('btn-form');
    const step1      = document.getElementById('step1');
    const step2      = document.getElementById('step2');
    const step3      = document.getElementById('step3');

    let lastQR = null;

    function setStatus(text, type = '') {
      statusEl.textContent = text;
      statusEl.className = 'status-box ' + type;
    }

    function setLadder(connected, hasQR) {
      step1.classList.remove('active', 'done');
      step2.classList.remove('active', 'done');
      step3.classList.remove('active', 'done');

      if (connected) {
        step1.classList.add('done');
        step2.classList.add('done');
        step3.classList.add('active');
        btnForm.disabled = false;
        btnConnect.textContent = 'Reconnect';
      } else if (hasQR) {
        step1.classList.add('done');
        step2.classList.add('active');
        btnForm.disabled = true;
        btnConnect.textContent = 'Refresh QR';
      } else {
        step1.classList.add('active');
        btnForm.disabled = true;
        btnConnect.textContent = 'Connect WhatsApp';
      }
    }

    async function poll() {
      try {
        const res  = await fetch('/api/status');
        const data = await res.json();

        if (data.connected) {
          setStatus(data.statusMessage || 'Connected', 'ok');
          qrWrap.style.display = 'none';
          lastQR = null;
          setLadder(true, false);
        } else {
          if (data.qr) {
            setStatus(data.statusMessage || 'Scan the QR code', 'warn');
            if (data.qr !== lastQR) {
              lastQR = data.qr;
              qrWrap.style.display = 'block';
              QRCode.toCanvas(canvas, data.qr, {
                width: 240,
                margin: 2,
                color: { dark: '#000', light: '#fff' }
              });
            }
            setLadder(false, true);
          } else {
            setStatus(data.statusMessage || 'Waiting…', '');
            qrWrap.style.display = 'none';
            lastQR = null;
            setLadder(false, false);
          }
        }
      } catch (e) {
        setStatus('Server not reachable. Is the bot running?', 'err');
      }
    }

    async function connect() {
      btnConnect.disabled = true;
      setStatus('Starting…', 'warn');
      try {
        await fetch('/api/connect', { method: 'POST' });
      } catch (e) {
        setStatus('Could not start connection', 'err');
      }
      btnConnect.disabled = false;
      poll();
    }

    function getForm() {
      const url = '${FORM_URL}'.includes('YOUR_FORM_ID')
        ? 'https://docs.google.com/forms/u/0/create'
        : '${FORM_URL}';
      window.open(url, '_blank');
    }

    poll();
    setInterval(poll, 2000);
  </script>
</body>
</html>`;

// ---------------------------------------------------------- HTTP server ----
const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host}`);

    // Protect the public dashboard and its QR/status/connect endpoints.
    // The machine-to-machine /send endpoint uses its separate Bearer token.
    if (process.env.NODE_ENV === 'production' && !(req.method === 'POST' && url.pathname === '/send')) {
        if (!DASHBOARD_PASSWORD) {
            return reply(res, 503, { status: 'error', message: 'DASHBOARD_PASSWORD is not configured' });
        }
        const expected = `Basic ${Buffer.from(`${DASHBOARD_USER}:${DASHBOARD_PASSWORD}`).toString('base64')}`;
        if (req.headers.authorization !== expected) {
            res.writeHead(401, {
                'Content-Type': 'text/plain; charset=utf-8',
                'WWW-Authenticate': 'Basic realm="Birthday System Dashboard", charset="UTF-8"'
            });
            return res.end('Authentication required');
        }
    }

    if (req.method === 'OPTIONS') {
        res.writeHead(204, {
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type'
        });
        return res.end();
    }

    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end(DASHBOARD_HTML);
    }

    if (req.method === 'GET' && url.pathname === '/api/status') {
        return reply(res, 200, {
            connected,
            qr: currentQR,
            statusMessage,
            error: lastError
        });
    }

    if (req.method === 'POST' && url.pathname === '/api/connect') {
        try {
            if (!connected) {
                await startBot(true);
            }
            return reply(res, 200, { status: 'ok' });
        } catch (err) {
            return reply(res, 500, { status: 'error', message: err.message });
        }
    }

    if (req.method === 'POST' && url.pathname === '/send') {
        if (process.env.NODE_ENV === 'production' && !BOT_API_TOKEN) {
            return reply(res, 503, { status: 'error', message: 'BOT_API_TOKEN is not configured' });
        }
        if (BOT_API_TOKEN && req.headers.authorization !== `Bearer ${BOT_API_TOKEN}`) {
            return reply(res, 401, { status: 'error', message: 'Unauthorized' });
        }
        let body = '';
        let tooBig = false;
        req.on('data', (chunk) => {
            body += chunk;
            if (body.length > MAX_BODY_BYTES) {
                tooBig = true;
                req.destroy();
            }
        });
        req.on('end', async () => {
            if (tooBig) return;
            let data;
            try { data = JSON.parse(body); }
            catch { return reply(res, 400, { status: 'error', message: 'Invalid JSON' }); }

            const problem = validate(data);
            if (problem) return reply(res, 400, { status: 'error', message: problem });
            if (!connected) return reply(res, 503, { status: 'error', message: 'WhatsApp not connected yet' });

            console.log(`\n📨 Birthday request for: ${data.name}`);
            try {
                const result = await enqueue(() => handleBirthday(data));
                reply(res, 200, { status: 'success', ...result });
            } catch (err) {
                console.error('❌ Send failed:', err.message);
                reply(res, 500, { status: 'error', message: err.message });
            }
        });
        return;
    }

    reply(res, 404, { status: 'error', message: 'Not found' });
});

server.listen(PORT, HOST, () => {
    console.log('');
    console.log('  Birthday System');
    console.log('  ─────────────────────────────────');
    console.log(`  Dashboard →  http://localhost:${PORT}`);
    console.log('  1. Open the link');
    console.log('  2. Click Connect → scan QR');
    console.log('  3. Click Get Form');
    console.log('');
});

process.on('unhandledRejection', (err) => console.error('Unhandled rejection:', err));
startBot().catch(onStartError);
