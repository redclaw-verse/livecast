import { useEffect, useRef, useState, useCallback } from "react";
import { Signaling, fetchIceServers } from "../lib/signaling.js";
import { Button } from "./ui/button.jsx";
import { Card, CardContent } from "./ui/card.jsx";
import { cn } from "../lib/utils.js";

// Broadcaster page (PRD 4.1). Captures the mic and creates one peer connection
// per listener, attaching the local audio track to each.
export default function Broadcaster() {
  const [status, setStatus] = useState("idle"); // idle | starting | live | error
  const [error, setError] = useState("");
  const [listenerCount, setListenerCount] = useState(0);
  const [micLevel, setMicLevel] = useState(0);

  const sig = useRef(null);
  const stream = useRef(null);
  const peers = useRef(new Map()); // listenerId -> { pc, pending: [] }
  const ice = useRef(null);
  const audioCtx = useRef(null);
  const raf = useRef(null);

  const updateCount = useCallback(() => setListenerCount(peers.current.size), []);

  const teardown = useCallback(() => {
    if (raf.current) cancelAnimationFrame(raf.current);
    raf.current = null;
    for (const { pc } of peers.current.values()) {
      try {
        pc.close();
      } catch {
        // ignore
      }
    }
    peers.current.clear();
    if (stream.current) {
      stream.current.getTracks().forEach((t) => t.stop());
      stream.current = null;
    }
    if (audioCtx.current) {
      audioCtx.current.close().catch(() => {});
      audioCtx.current = null;
    }
    if (sig.current) {
      sig.current.close();
      sig.current = null;
    }
    setListenerCount(0);
    setMicLevel(0);
  }, []);

  const createPeerFor = useCallback(async (listenerId) => {
    const pc = new RTCPeerConnection(ice.current);
    const record = { pc, pending: [] };
    peers.current.set(listenerId, record);
    updateCount();

    for (const track of stream.current.getTracks()) {
      pc.addTrack(track, stream.current);
    }

    pc.onicecandidate = (e) => {
      if (e.candidate) {
        sig.current?.send({ type: "ice-candidate", listenerId, candidate: e.candidate });
      }
    };

    pc.onconnectionstatechange = () => {
      if (["failed", "closed", "disconnected"].includes(pc.connectionState)) {
        // Listener will re-request an offer if it comes back.
        if (peers.current.get(listenerId) === record) {
          try {
            pc.close();
          } catch {
            // ignore
          }
          peers.current.delete(listenerId);
          updateCount();
        }
      }
    };

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    sig.current?.send({ type: "offer", listenerId, sdp: pc.localDescription });
  }, [updateCount]);

  const startMeter = useCallback(() => {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    const ctx = new Ctx();
    audioCtx.current = ctx;
    ctx.resume().catch(() => {});
    const source = ctx.createMediaStreamSource(stream.current);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 512;
    source.connect(analyser);
    const buf = new Uint8Array(analyser.fftSize);

    const tick = () => {
      analyser.getByteTimeDomainData(buf);
      let sum = 0;
      for (let i = 0; i < buf.length; i++) {
        const v = (buf[i] - 128) / 128;
        sum += v * v;
      }
      const rms = Math.sqrt(sum / buf.length);
      setMicLevel(Math.min(1, rms * 2.2));
      raf.current = requestAnimationFrame(tick);
    };
    tick();
  }, []);

  const start = useCallback(async () => {
    setError("");
    setStatus("starting");
    try {
      stream.current = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
        video: false,
      });
    } catch (err) {
      setStatus("error");
      if (err && err.name === "NotAllowedError") {
        setError("Microphone permission was denied. Allow mic access and try again.");
      } else if (err && err.name === "NotFoundError") {
        setError("No microphone was found on this device.");
      } else {
        setError("Could not start the microphone. " + (err?.message || ""));
      }
      return;
    }

    ice.current = await fetchIceServers();

    const s = new Signaling("broadcaster");
    sig.current = s;

    s.on("listener-wants-offer", (m) => {
      // Replace any stale peer for this listener id before offering.
      const existing = peers.current.get(m.listenerId);
      if (existing) {
        try {
          existing.pc.close();
        } catch {
          // ignore
        }
        peers.current.delete(m.listenerId);
      }
      createPeerFor(m.listenerId).catch((e) => console.warn("offer failed", e));
    });

    s.on("answer", async (m) => {
      const rec = peers.current.get(m.listenerId);
      if (!rec) return;
      await rec.pc.setRemoteDescription(m.sdp);
      for (const c of rec.pending) {
        rec.pc.addIceCandidate(c).catch(() => {});
      }
      rec.pending = [];
    });

    s.on("ice-candidate", (m) => {
      const rec = peers.current.get(m.listenerId);
      if (!rec) return;
      if (rec.pc.remoteDescription) {
        rec.pc.addIceCandidate(m.candidate).catch(() => {});
      } else {
        rec.pending.push(m.candidate);
      }
    });

    s.on("listener-left", (m) => {
      const rec = peers.current.get(m.listenerId);
      if (rec) {
        try {
          rec.pc.close();
        } catch {
          // ignore
        }
        peers.current.delete(m.listenerId);
        updateCount();
      }
    });

    s.connect();
    startMeter();
    setStatus("live");
  }, [createPeerFor, startMeter, updateCount]);

  const stop = useCallback(() => {
    teardown();
    setStatus("idle");
  }, [teardown]);

  // Tear down on unmount and when the page is hidden/closed (FR-B6).
  useEffect(() => {
    const onHide = () => teardown();
    window.addEventListener("pagehide", onHide);
    return () => {
      window.removeEventListener("pagehide", onHide);
      teardown();
    };
  }, [teardown]);

  const live = status === "live";

  return (
    <div className="mx-auto flex min-h-full max-w-md flex-col items-center justify-center gap-6 px-5 py-10">
      <header className="flex flex-col items-center gap-2 text-center">
        <span className="text-sm font-medium uppercase tracking-[0.2em] text-neutral-500">
          LiveCast
        </span>
        <h1 className="text-2xl font-bold">Broadcast</h1>
      </header>

      <Card className="w-full">
        <CardContent className="flex flex-col items-center gap-6 py-8">
          <StatusBadge live={live} />

          {/* Mic level meter (FR-B3) */}
          <div className="w-full">
            <div className="mb-2 flex justify-between text-xs text-neutral-500">
              <span>Mic level</span>
              <span>{live ? `${Math.round(micLevel * 100)}%` : "off"}</span>
            </div>
            <div className="h-3 w-full overflow-hidden rounded-full bg-neutral-800">
              <div
                className={cn(
                  "h-full rounded-full transition-[width] duration-75",
                  micLevel > 0.85 ? "bg-live" : "bg-emerald-400"
                )}
                style={{ width: `${Math.round(micLevel * 100)}%` }}
              />
            </div>
          </div>

          {/* Listener count (FR-B5) */}
          <div className="flex flex-col items-center">
            <span className="text-4xl font-bold tabular-nums">{listenerCount}</span>
            <span className="text-xs uppercase tracking-wide text-neutral-500">
              {listenerCount === 1 ? "listener" : "listeners"}
            </span>
          </div>

          {!live ? (
            <Button
              size="xl"
              variant="live"
              className="w-full"
              disabled={status === "starting"}
              onClick={start}
            >
              {status === "starting" ? "Starting..." : "Go Live"}
            </Button>
          ) : (
            <Button size="xl" variant="outline" className="w-full" onClick={stop}>
              Stop
            </Button>
          )}

          {error ? (
            <p className="text-center text-sm text-live" role="alert">
              {error}
            </p>
          ) : null}
        </CardContent>
      </Card>

      <p className="max-w-xs text-center text-xs text-neutral-600">
        Tap Go Live and grant microphone access. Listeners hear you in real time.
      </p>
    </div>
  );
}

function StatusBadge({ live }) {
  return (
    <div className="flex items-center gap-2">
      <span
        className={cn(
          "inline-block h-3 w-3 rounded-full",
          live ? "bg-live animate-pulse-live" : "bg-neutral-600"
        )}
      />
      <span
        className={cn(
          "text-sm font-semibold uppercase tracking-wide",
          live ? "text-live" : "text-neutral-500"
        )}
      >
        {live ? "On Air" : "Offline"}
      </span>
    </div>
  );
}
