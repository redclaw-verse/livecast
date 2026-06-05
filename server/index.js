// LiveCast signaling server.
//
// Responsibilities (PRD section 4.3):
//   - Relay the WebRTC handshake (SDP offers/answers, ICE candidates) between a
//     single broadcaster and an arbitrary set of listeners, routed by listener id.
//   - Track single-channel live state and notify listeners on change.
//   - GET /health  -> JSON status including broadcaster online state.
//   - GET /ice     -> iceServers config with ephemeral, time-limited TURN creds.
//
// Audio never passes through this server. It only brokers the connection.

import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Minimal .env loader (no dependency). Real env vars always win.
loadEnvFile(path.join(__dirname, ".env"));

const PORT = parseInt(process.env.PORT || "8080", 10);
const TURN_HOST = process.env.TURN_HOST || "turn.redclaw.dev";
const STUN_HOST = process.env.STUN_HOST || "stun.l.google.com:19302";
const TURN_SECRET = process.env.TURN_SECRET || "";
const TURN_REALM = process.env.TURN_REALM || TURN_HOST;
const TURN_TTL_SECONDS = parseInt(process.env.TURN_TTL_SECONDS || "43200", 10);
// TURN ports. TURN_TLS_PORT="0" omits the turns: (TLS) entry, for deployments
// where coturn cannot own 443 and TURN-over-TLS is not configured.
const TURN_PORT = process.env.TURN_PORT || "3478";
const TURN_TLS_PORT = process.env.TURN_TLS_PORT || "443";
// Optional: serve the built SPA from this directory (single-process production
// deployment behind a reverse proxy). Unset in dev, where Vite serves the SPA.
const STATIC_DIR = process.env.STATIC_DIR || "";

// Groq transcription (OpenAI-compatible audio endpoint). The key stays here and
// never reaches the browser; the broadcaster posts audio windows to /transcribe.
const GROQ_API_KEY = process.env.GROQ_API_KEY || "";
const GROQ_MODEL = process.env.GROQ_MODEL || "whisper-large-v3-turbo";
const GROQ_LANGUAGE = process.env.GROQ_LANGUAGE || ""; // optional ISO code, e.g. "en"
const GROQ_URL = "https://api.groq.com/openai/v1/audio/transcriptions";

// Where saved recordings (audio + markers JSON sidecar) live.
const RECORDINGS_DIR = process.env.RECORDINGS_DIR || path.join(__dirname, "recordings");
const MAX_UPLOAD_BYTES = parseInt(process.env.MAX_UPLOAD_BYTES || "209715200", 10); // 200 MB

const startedAt = Date.now();

// ---------------------------------------------------------------------------
// Channel state (single channel, single broadcaster).
// ---------------------------------------------------------------------------
let broadcaster = null; // the broadcaster WebSocket, or null when offline
const listeners = new Map(); // listenerId -> WebSocket

let nextListenerId = 1;

function send(socket, obj) {
  if (socket && socket.readyState === socket.OPEN) {
    socket.send(JSON.stringify(obj));
  }
}

function broadcastToListeners(obj) {
  for (const socket of listeners.values()) {
    send(socket, obj);
  }
}

// Transcript goes to every listener (live captions) and back to the broadcaster.
function broadcastTranscript(obj) {
  broadcastToListeners(obj);
  send(broadcaster, obj);
}

// ---------------------------------------------------------------------------
// Ephemeral TURN credentials (PRD sections 6.4, 6.5).
// coturn use-auth-secret / REST mechanism:
//   username   = <unix expiry timestamp>
//   credential = base64( HMAC-SHA1( static-auth-secret, username ) )
// The static secret stays on the server and never reaches the browser.
// ---------------------------------------------------------------------------
function buildIceServers() {
  if (!TURN_SECRET) {
    // Local-development fallback: public STUN only, no TURN relay.
    return {
      iceServers: [{ urls: `stun:${STUN_HOST}` }],
      iceTransportPolicy: "all",
      turn: false,
    };
  }

  const expiry = Math.floor(Date.now() / 1000) + TURN_TTL_SECONDS;
  const username = String(expiry);
  const credential = crypto
    .createHmac("sha1", TURN_SECRET)
    .update(username)
    .digest("base64");

  const turnUrls = [
    `turn:${TURN_HOST}:${TURN_PORT}?transport=udp`,
    `turn:${TURN_HOST}:${TURN_PORT}?transport=tcp`,
  ];
  if (TURN_TLS_PORT && TURN_TLS_PORT !== "0") {
    turnUrls.push(`turns:${TURN_HOST}:${TURN_TLS_PORT}?transport=tcp`);
  }

  return {
    iceServers: [
      { urls: `stun:${TURN_HOST}:${TURN_PORT}` },
      { urls: turnUrls, username, credential },
    ],
    iceTransportPolicy: "all",
    turn: true,
  };
}

// ---------------------------------------------------------------------------
// HTTP server: /health and /ice. Everything else 404s.
// ---------------------------------------------------------------------------
const httpServer = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);

  // Permissive CORS: /ice creds are public and short-lived; /health is status.
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }

  if (url.pathname === "/health") {
    sendJson(res, 200, {
      status: "ok",
      broadcasterOnline: broadcaster !== null,
      listeners: listeners.size,
      transcription: GROQ_API_KEY ? "enabled" : "disabled",
      uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
    });
    return;
  }

  if (url.pathname === "/ice") {
    const config = buildIceServers();
    sendJson(res, 200, { iceServers: config.iceServers, iceTransportPolicy: config.iceTransportPolicy });
    return;
  }

  if (url.pathname === "/transcribe" && req.method === "POST") {
    await handleTranscribe(req, res, url);
    return;
  }

  // Recordings: upload audio, attach markers, list, fetch audio and markers.
  if (url.pathname === "/recordings" && req.method === "POST") {
    await handleRecordingUpload(req, res, url);
    return;
  }
  if (url.pathname === "/recordings" && req.method === "GET") {
    await handleRecordingList(res);
    return;
  }
  const recMatch = url.pathname.match(/^\/recordings\/([A-Za-z0-9_-]+)(\/markers)?$/);
  if (recMatch) {
    const id = recMatch[1];
    if (recMatch[2]) {
      if (req.method === "POST") return void (await handleMarkersUpload(req, res, id));
      if (req.method === "GET") return void (await handleMarkersGet(res, id));
    } else if (req.method === "GET") {
      return void (await handleRecordingGet(req, res, id));
    }
  }

  // Serve the built SPA when STATIC_DIR is configured (production single
  // process). Otherwise everything else is a 404.
  if (STATIC_DIR && (req.method === "GET" || req.method === "HEAD")) {
    serveStatic(req, res, url.pathname);
    return;
  }

  sendJson(res, 404, { error: "not found" });
});

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
  });
  res.end(body);
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
  ".map": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json",
  ".txt": "text/plain; charset=utf-8",
};

// Minimal static file server with SPA fallback. Resolves within STATIC_DIR and
// rejects path traversal; unknown paths fall back to index.html so client-side
// routes (/broadcast, /listen) work on reload.
function serveStatic(req, res, pathname) {
  const root = path.resolve(STATIC_DIR);
  const decoded = decodeURIComponent(pathname);
  let filePath = path.resolve(root, "." + decoded);
  if (filePath !== root && !filePath.startsWith(root + path.sep)) {
    sendJson(res, 403, { error: "forbidden" });
    return;
  }

  fs.stat(filePath, (err, stat) => {
    if (!err && stat.isDirectory()) {
      filePath = path.join(filePath, "index.html");
    }
    fs.readFile(filePath, (readErr, data) => {
      if (readErr) {
        // SPA fallback: hand back index.html for unknown routes.
        fs.readFile(path.join(root, "index.html"), (fbErr, html) => {
          if (fbErr) {
            sendJson(res, 404, { error: "not found" });
            return;
          }
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end(req.method === "HEAD" ? undefined : html);
        });
        return;
      }
      const ext = path.extname(filePath).toLowerCase();
      const isAsset = filePath.includes(`${path.sep}assets${path.sep}`);
      res.writeHead(200, {
        "Content-Type": MIME[ext] || "application/octet-stream",
        // Vite fingerprints asset filenames, so they can cache aggressively.
        "Cache-Control": isAsset ? "public, max-age=31536000, immutable" : "no-cache",
      });
      res.end(req.method === "HEAD" ? undefined : data);
    });
  });
}

// ---------------------------------------------------------------------------
// Transcription (Groq) and recordings.
// ---------------------------------------------------------------------------
const AUDIO_MIME = {
  webm: "audio/webm",
  ogg: "audio/ogg",
  mp4: "audio/mp4",
  m4a: "audio/mp4",
  wav: "audio/wav",
  mp3: "audio/mpeg",
};

function readBody(req, maxBytes = MAX_UPLOAD_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > maxBytes) {
        reject(new Error("too-large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

// Forward an audio buffer to Groq's Whisper endpoint and return the text.
async function transcribeWithGroq(buffer, filename, mime) {
  const form = new FormData();
  form.append("file", new Blob([buffer], { type: mime }), filename);
  form.append("model", GROQ_MODEL);
  form.append("response_format", "json");
  form.append("temperature", "0");
  if (GROQ_LANGUAGE) form.append("language", GROQ_LANGUAGE);

  const resp = await fetch(GROQ_URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${GROQ_API_KEY}` },
    body: form,
  });
  if (!resp.ok) {
    const t = await resp.text().catch(() => "");
    throw new Error(`groq ${resp.status}: ${t.slice(0, 200)}`);
  }
  const data = await resp.json();
  return (data.text || "").trim();
}

async function handleTranscribe(req, res, url) {
  if (!GROQ_API_KEY) {
    sendJson(res, 503, { error: "transcription-disabled" });
    return;
  }
  let body;
  try {
    body = await readBody(req);
  } catch {
    sendJson(res, 413, { error: "too-large" });
    return;
  }
  if (!body.length) {
    sendJson(res, 400, { error: "empty" });
    return;
  }
  const offsetMs = parseInt(url.searchParams.get("offset") || "0", 10) || 0;
  const mime = req.headers["content-type"] || "audio/wav";
  const ext = mime.includes("webm") ? "webm" : mime.includes("mp4") || mime.includes("m4a") ? "m4a" : "wav";
  try {
    const text = await transcribeWithGroq(body, `chunk.${ext}`, mime);
    if (text) broadcastTranscript({ type: "transcript", offsetMs, text, ts: Date.now() });
    sendJson(res, 200, { text, offsetMs });
  } catch (e) {
    console.warn("[transcribe]", e.message);
    sendJson(res, 502, { error: "transcription-failed" });
  }
}

function ensureRecordingsDir() {
  fs.mkdirSync(RECORDINGS_DIR, { recursive: true });
}

function newRecordingId() {
  return `${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
}

async function handleRecordingUpload(req, res, url) {
  let body;
  try {
    body = await readBody(req);
  } catch {
    sendJson(res, 413, { error: "too-large" });
    return;
  }
  if (!body.length) {
    sendJson(res, 400, { error: "empty" });
    return;
  }
  let ext = (url.searchParams.get("ext") || "webm").toLowerCase().replace(/[^a-z0-9]/g, "");
  if (!AUDIO_MIME[ext]) ext = "webm";
  const id = newRecordingId();
  ensureRecordingsDir();
  fs.writeFileSync(path.join(RECORDINGS_DIR, `${id}.${ext}`), body);
  const meta = {
    id,
    ext,
    createdAt: new Date().toISOString(),
    startedAt: url.searchParams.get("startedAt") || null,
    durationMs: parseInt(url.searchParams.get("durationMs") || "0", 10) || null,
    sizeBytes: body.length,
    markers: [],
    transcript: [],
  };
  fs.writeFileSync(path.join(RECORDINGS_DIR, `${id}.json`), JSON.stringify(meta, null, 2));
  sendJson(res, 200, { id });
}

async function handleMarkersUpload(req, res, id) {
  const metaPath = path.join(RECORDINGS_DIR, `${id}.json`);
  if (!fs.existsSync(metaPath)) {
    sendJson(res, 404, { error: "not-found" });
    return;
  }
  let body;
  try {
    body = await readBody(req, 8_000_000);
  } catch {
    sendJson(res, 413, { error: "too-large" });
    return;
  }
  let incoming;
  try {
    incoming = JSON.parse(body.toString("utf8"));
  } catch {
    sendJson(res, 400, { error: "bad-json" });
    return;
  }
  const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
  if (Array.isArray(incoming.markers)) meta.markers = incoming.markers;
  if (Array.isArray(incoming.transcript)) meta.transcript = incoming.transcript;
  if (incoming.durationMs) meta.durationMs = incoming.durationMs;
  if (incoming.title) meta.title = String(incoming.title).slice(0, 200);
  fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2));
  sendJson(res, 200, { ok: true, id });
}

async function handleRecordingList(res) {
  ensureRecordingsDir();
  const items = fs
    .readdirSync(RECORDINGS_DIR)
    .filter((f) => f.endsWith(".json"))
    .map((f) => {
      try {
        const m = JSON.parse(fs.readFileSync(path.join(RECORDINGS_DIR, f), "utf8"));
        return {
          id: m.id,
          title: m.title || null,
          createdAt: m.createdAt,
          durationMs: m.durationMs,
          sizeBytes: m.sizeBytes,
          ext: m.ext,
          markerCount: (m.markers || []).length,
          transcriptCount: (m.transcript || []).length,
        };
      } catch {
        return null;
      }
    })
    .filter(Boolean)
    .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
  sendJson(res, 200, { recordings: items });
}

async function handleMarkersGet(res, id) {
  const metaPath = path.join(RECORDINGS_DIR, `${id}.json`);
  if (!fs.existsSync(metaPath)) {
    sendJson(res, 404, { error: "not-found" });
    return;
  }
  res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(fs.readFileSync(metaPath));
}

// Stream the recorded audio with HTTP range support so the review player can seek.
async function handleRecordingGet(req, res, id) {
  const metaPath = path.join(RECORDINGS_DIR, `${id}.json`);
  if (!fs.existsSync(metaPath)) {
    sendJson(res, 404, { error: "not-found" });
    return;
  }
  const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
  const audioPath = path.join(RECORDINGS_DIR, `${id}.${meta.ext}`);
  if (!fs.existsSync(audioPath)) {
    sendJson(res, 404, { error: "no-audio" });
    return;
  }
  const stat = fs.statSync(audioPath);
  const type = AUDIO_MIME[meta.ext] || "application/octet-stream";
  const range = req.headers.range;
  if (range) {
    const m = /bytes=(\d*)-(\d*)/.exec(range);
    let start = m && m[1] ? parseInt(m[1], 10) : 0;
    let end = m && m[2] ? parseInt(m[2], 10) : stat.size - 1;
    if (isNaN(start) || start < 0) start = 0;
    if (isNaN(end) || end >= stat.size) end = stat.size - 1;
    if (start > end) {
      res.writeHead(416, { "Content-Range": `bytes */${stat.size}` });
      res.end();
      return;
    }
    res.writeHead(206, {
      "Content-Type": type,
      "Content-Range": `bytes ${start}-${end}/${stat.size}`,
      "Accept-Ranges": "bytes",
      "Content-Length": end - start + 1,
    });
    fs.createReadStream(audioPath, { start, end }).pipe(res);
  } else {
    res.writeHead(200, { "Content-Type": type, "Content-Length": stat.size, "Accept-Ranges": "bytes" });
    fs.createReadStream(audioPath).pipe(res);
  }
}

// ---------------------------------------------------------------------------
// WebSocket signaling on path /ws.
// ---------------------------------------------------------------------------
const wss = new WebSocketServer({ noServer: true });

httpServer.on("upgrade", (req, socket, head) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  if (url.pathname !== "/ws") {
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    wss.emit("connection", ws, req);
  });
});

wss.on("connection", (ws) => {
  ws.role = null; // "broadcaster" | "listener", set on register
  ws.listenerId = null;
  ws.isAlive = true;
  ws.on("pong", () => {
    ws.isAlive = true;
  });

  ws.on("message", (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      send(ws, { type: "error", error: "invalid-json" });
      return;
    }
    handleMessage(ws, msg);
  });

  ws.on("close", () => handleClose(ws));
  ws.on("error", () => {}); // closing is handled by the close event
});

function handleMessage(ws, msg) {
  switch (msg.type) {
    case "register-broadcaster": {
      if (broadcaster && broadcaster !== ws) {
        // Single channel only (PRD non-goal: multi-broadcaster).
        send(ws, { type: "error", error: "broadcaster-exists" });
        return;
      }
      broadcaster = ws;
      ws.role = "broadcaster";
      send(ws, { type: "registered", role: "broadcaster", listeners: listeners.size });
      broadcastToListeners({ type: "broadcaster-online" });
      // Ask the broadcaster to offer to listeners already waiting.
      for (const id of listeners.keys()) {
        send(ws, { type: "listener-wants-offer", listenerId: id });
      }
      break;
    }

    case "register-listener": {
      const id = nextListenerId++;
      ws.role = "listener";
      ws.listenerId = id;
      listeners.set(id, ws);
      send(ws, { type: "welcome", id, broadcasterOnline: broadcaster !== null });
      if (broadcaster) {
        send(broadcaster, { type: "listener-wants-offer", listenerId: id });
      }
      break;
    }

    case "offer": {
      // From broadcaster to a specific listener.
      if (ws.role !== "broadcaster") return;
      const target = listeners.get(msg.listenerId);
      send(target, { type: "offer", sdp: msg.sdp });
      break;
    }

    case "answer": {
      // From a listener back to the broadcaster.
      if (ws.role !== "listener") return;
      send(broadcaster, { type: "answer", listenerId: ws.listenerId, sdp: msg.sdp });
      break;
    }

    case "ice-candidate": {
      if (ws.role === "broadcaster") {
        const target = listeners.get(msg.listenerId);
        send(target, { type: "ice-candidate", candidate: msg.candidate });
      } else if (ws.role === "listener") {
        send(broadcaster, {
          type: "ice-candidate",
          listenerId: ws.listenerId,
          candidate: msg.candidate,
        });
      }
      break;
    }

    default:
      send(ws, { type: "error", error: "unknown-type" });
  }
}

function handleClose(ws) {
  if (ws.role === "broadcaster" && broadcaster === ws) {
    broadcaster = null;
    broadcastToListeners({ type: "broadcaster-offline" });
  } else if (ws.role === "listener" && ws.listenerId !== null) {
    listeners.delete(ws.listenerId);
    send(broadcaster, { type: "listener-left", listenerId: ws.listenerId });
  }
}

// Heartbeat: drop sockets that stop responding (PRD reliability).
const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    ws.ping();
  }
}, 30_000);

wss.on("close", () => clearInterval(heartbeat));

// ---------------------------------------------------------------------------
httpServer.listen(PORT, () => {
  console.log(`[livecast] signaling listening on :${PORT}  (ws path /ws)`);
  if (!TURN_SECRET) {
    console.warn(
      "[livecast] TURN_SECRET is not set. /ice serves public STUN only " +
        "(local-dev fallback). Set TURN_SECRET for production TURN relay."
    );
  } else {
    console.log(`[livecast] TURN enabled for realm ${TURN_REALM} (ttl ${TURN_TTL_SECONDS}s)`);
  }
  console.log(
    `[livecast] transcription ${GROQ_API_KEY ? `enabled (${GROQ_MODEL})` : "disabled (set GROQ_API_KEY)"}; ` +
      `recordings dir ${RECORDINGS_DIR}`
  );
});

function loadEnvFile(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    const key = m[1];
    let val = m[2];
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = val;
  }
}
