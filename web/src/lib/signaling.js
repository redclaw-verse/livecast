// WebSocket signaling client for LiveCast.
//
// Wraps the raw WebSocket with:
//   - role registration on connect (broadcaster | listener)
//   - automatic reconnect with exponential backoff (FR-L6, reliability)
//   - per-message-type handlers
//   - runtime fetch of ICE servers from /ice (TURN creds stay ephemeral and
//     server-controlled; the client never hardcodes them, PRD engineering notes)

function signalUrl() {
  const configured = import.meta.env.VITE_SIGNAL_URL;
  if (configured) return configured;
  // Same-origin: works behind the Caddy proxy in prod and the Vite proxy in dev.
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${window.location.host}/ws`;
}

// Fetch the ICE configuration (STUN, plus ephemeral TURN in production).
export async function fetchIceServers() {
  try {
    const res = await fetch("/ice", { cache: "no-store" });
    if (!res.ok) throw new Error(`ice status ${res.status}`);
    const data = await res.json();
    return {
      iceServers: data.iceServers || [],
      iceTransportPolicy: data.iceTransportPolicy || "all",
    };
  } catch (err) {
    console.warn("[signaling] /ice fetch failed, falling back to public STUN", err);
    return {
      iceServers: [{ urls: "stun:stun.l.google.com:19302" }],
      iceTransportPolicy: "all",
    };
  }
}

export class Signaling {
  constructor(role) {
    this.role = role; // "broadcaster" | "listener"
    this.ws = null;
    this.handlers = new Map(); // type -> Set<fn>
    this.lifecycle = { open: new Set(), close: new Set(), reconnecting: new Set() };
    this.closedByUser = false;
    this.backoff = 500; // ms, doubles up to a cap
    this.backoffMax = 10_000;
    this.reconnectTimer = null;
  }

  connect() {
    this.closedByUser = false;
    this._open();
  }

  _open() {
    const ws = new WebSocket(signalUrl());
    this.ws = ws;

    ws.onopen = () => {
      this.backoff = 500;
      this.send({ type: `register-${this.role}` });
      this.lifecycle.open.forEach((fn) => fn());
    };

    ws.onmessage = (event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      const set = this.handlers.get(msg.type);
      if (set) set.forEach((fn) => fn(msg));
    };

    ws.onclose = () => {
      this.lifecycle.close.forEach((fn) => fn());
      if (!this.closedByUser) this._scheduleReconnect();
    };

    ws.onerror = () => {
      // onclose will follow and drive the reconnect.
      try {
        ws.close();
      } catch {
        // ignore
      }
    };
  }

  _scheduleReconnect() {
    if (this.reconnectTimer) return;
    const delay = this.backoff;
    this.backoff = Math.min(this.backoff * 2, this.backoffMax);
    this.lifecycle.reconnecting.forEach((fn) => fn(delay));
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this._open();
    }, delay);
  }

  // Register a handler for a server message type. Returns an unsubscribe fn.
  on(type, fn) {
    if (!this.handlers.has(type)) this.handlers.set(type, new Set());
    this.handlers.get(type).add(fn);
    return () => this.handlers.get(type)?.delete(fn);
  }

  onOpen(fn) {
    this.lifecycle.open.add(fn);
    return () => this.lifecycle.open.delete(fn);
  }

  onClose(fn) {
    this.lifecycle.close.add(fn);
    return () => this.lifecycle.close.delete(fn);
  }

  onReconnecting(fn) {
    this.lifecycle.reconnecting.add(fn);
    return () => this.lifecycle.reconnecting.delete(fn);
  }

  send(obj) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(obj));
    }
  }

  close() {
    this.closedByUser = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
  }
}
