import { useEffect, useRef, useState, useCallback } from "react";
import { Signaling, fetchIceServers } from "../lib/signaling.js";
import { fmtClock } from "../lib/capture.js";
import { Button } from "./ui/button.jsx";
import { Card, CardContent } from "./ui/card.jsx";
import { cn } from "../lib/utils.js";

// Listener page (PRD 4.2). One gesture unlocks audio and notifications, then
// the page tracks live state, plays incoming audio, and renders a waveform.
export default function Listener() {
  const [connected, setConnected] = useState(false); // has the user tapped Connect
  const [phase, setPhase] = useState("offline"); // offline | connecting | live
  const [reconnecting, setReconnecting] = useState(false);
  const [captions, setCaptions] = useState([]); // {offsetMs, text}

  const sig = useRef(null);
  const pcRef = useRef(null);
  const pending = useRef([]);
  const ice = useRef(null);
  const audioEl = useRef(null);
  const canvasEl = useRef(null);
  const audioCtx = useRef(null);
  const raf = useRef(null);
  const notifiedThisSession = useRef(false);

  const notifyLive = useCallback(() => {
    if (notifiedThisSession.current) return;
    notifiedThisSession.current = true;
    if ("Notification" in window && Notification.permission === "granted") {
      try {
        new Notification("LiveCast is on air", {
          body: "The broadcast just started. Tap to listen.",
          tag: "livecast-live",
        });
      } catch {
        // some browsers require a service worker; ignore failures
      }
    }
  }, []);

  const stopWaveform = useCallback(() => {
    if (raf.current) cancelAnimationFrame(raf.current);
    raf.current = null;
    const canvas = canvasEl.current;
    if (canvas) {
      const ctx = canvas.getContext("2d");
      ctx?.clearRect(0, 0, canvas.width, canvas.height);
    }
  }, []);

  const startWaveform = useCallback((stream) => {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!audioCtx.current) audioCtx.current = new Ctx();
    const ctx = audioCtx.current;
    ctx.resume().catch(() => {});
    const source = ctx.createMediaStreamSource(stream);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 1024;
    source.connect(analyser);
    const buf = new Uint8Array(analyser.fftSize);

    const draw = () => {
      const canvas = canvasEl.current;
      if (!canvas) return;
      const c = canvas.getContext("2d");
      const w = canvas.width;
      const h = canvas.height;
      analyser.getByteTimeDomainData(buf);
      c.clearRect(0, 0, w, h);
      c.lineWidth = 2;
      c.strokeStyle = "#ef4444";
      c.beginPath();
      const slice = w / buf.length;
      for (let i = 0; i < buf.length; i++) {
        const v = buf[i] / 128;
        const y = (v * h) / 2;
        const x = i * slice;
        if (i === 0) c.moveTo(x, y);
        else c.lineTo(x, y);
      }
      c.stroke();
      raf.current = requestAnimationFrame(draw);
    };
    draw();
  }, []);

  const closePeer = useCallback(() => {
    if (pcRef.current) {
      try {
        pcRef.current.close();
      } catch {
        // ignore
      }
      pcRef.current = null;
    }
    pending.current = [];
    stopWaveform();
    if (audioEl.current) audioEl.current.srcObject = null;
  }, [stopWaveform]);

  const handleOffer = useCallback(
    async (sdp) => {
      closePeer();
      setPhase("connecting");
      const pc = new RTCPeerConnection(ice.current);
      pcRef.current = pc;

      pc.ontrack = (e) => {
        const stream = e.streams[0];
        if (audioEl.current) {
          audioEl.current.srcObject = stream;
          audioEl.current.play().catch(() => {});
        }
        startWaveform(stream);
        setPhase("live");
      };

      pc.onicecandidate = (e) => {
        if (e.candidate) sig.current?.send({ type: "ice-candidate", candidate: e.candidate });
      };

      pc.onconnectionstatechange = () => {
        if (["failed", "disconnected"].includes(pc.connectionState)) {
          // Wait for the broadcaster to re-offer; show connecting meanwhile.
          setPhase("connecting");
        }
      };

      await pc.setRemoteDescription(sdp);
      for (const c of pending.current) pc.addIceCandidate(c).catch(() => {});
      pending.current = [];

      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      sig.current?.send({ type: "answer", sdp: pc.localDescription });
    },
    [closePeer, startWaveform]
  );

  const connect = useCallback(async () => {
    // One-time gesture: satisfy autoplay and request notification permission.
    if ("Notification" in window && Notification.permission === "default") {
      try {
        await Notification.requestPermission();
      } catch {
        // ignore
      }
    }
    // Prime the audio element and audio context within the gesture (iOS Safari).
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      audioCtx.current = new Ctx();
      await audioCtx.current.resume();
    } catch {
      // ignore
    }
    if (audioEl.current) audioEl.current.play().catch(() => {});

    setConnected(true);
    ice.current = await fetchIceServers();

    const s = new Signaling("listener");
    sig.current = s;

    s.on("welcome", (m) => {
      if (m.broadcasterOnline) {
        setPhase("connecting");
        notifyLive();
      } else {
        setPhase("offline");
      }
    });

    s.on("broadcaster-online", () => {
      setPhase("connecting");
      notifyLive();
    });

    s.on("broadcaster-offline", () => {
      notifiedThisSession.current = false;
      closePeer();
      setPhase("offline");
      setCaptions([]);
    });

    s.on("transcript", (m) => {
      if (m.text) setCaptions((c) => [...c, { offsetMs: m.offsetMs, text: m.text }]);
    });

    s.on("offer", (m) => {
      handleOffer(m.sdp).catch((e) => console.warn("answer failed", e));
    });

    s.on("ice-candidate", (m) => {
      const pc = pcRef.current;
      if (pc && pc.remoteDescription) {
        pc.addIceCandidate(m.candidate).catch(() => {});
      } else {
        pending.current.push(m.candidate);
      }
    });

    s.onReconnecting(() => setReconnecting(true));
    s.onOpen(() => setReconnecting(false));
    s.onClose(() => {
      // Connection to signaling lost; the broadcaster state is unknown.
      if (phase === "live") setPhase("connecting");
    });

    s.connect();
  }, [closePeer, handleOffer, notifyLive, phase]);

  useEffect(() => {
    const onHide = () => {
      closePeer();
      sig.current?.close();
    };
    window.addEventListener("pagehide", onHide);
    return () => {
      window.removeEventListener("pagehide", onHide);
      closePeer();
      sig.current?.close();
      if (audioCtx.current) audioCtx.current.close().catch(() => {});
    };
  }, [closePeer]);

  return (
    <div className="mx-auto flex min-h-full max-w-md flex-col items-center justify-center gap-6 px-5 py-10">
      <header className="flex flex-col items-center gap-2 text-center">
        <span className="text-sm font-medium uppercase tracking-[0.2em] text-neutral-500">
          LiveCast
        </span>
        <h1 className="text-2xl font-bold">Listen</h1>
      </header>

      <Card className="w-full">
        <CardContent className="flex flex-col items-center gap-6 py-10">
          <LiveIndicator phase={phase} reconnecting={reconnecting} />

          <canvas
            ref={canvasEl}
            width={320}
            height={96}
            className="h-24 w-full max-w-xs rounded-xl bg-neutral-900/60"
          />

          {!connected ? (
            <Button size="xl" variant="live" className="w-full" onClick={connect}>
              Connect &amp; Enable Audio
            </Button>
          ) : (
            <p className="text-center text-sm text-neutral-500">
              {phase === "live"
                ? "You are listening live."
                : phase === "connecting"
                  ? "Connecting to the broadcast..."
                  : "Waiting for the broadcast to start."}
            </p>
          )}
        </CardContent>
      </Card>

      {connected && captions.length > 0 ? <CaptionsPanel captions={captions} /> : null}

      {/* Hidden audio sink for the incoming stream (FR-L3). */}
      <audio ref={audioEl} autoPlay playsInline className="hidden" />

      <p className="max-w-xs text-center text-xs text-neutral-600">
        Audio plays automatically once the broadcast is live. Keep this tab open.
      </p>
    </div>
  );
}

function CaptionsPanel({ captions }) {
  const endRef = useRef(null);
  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [captions]);
  return (
    <Card className="w-full">
      <CardContent className="py-5">
        <span className="text-xs font-semibold uppercase tracking-wide text-neutral-500">Live captions</span>
        <div className="mt-2 max-h-48 space-y-2 overflow-y-auto pr-1 text-sm">
          {captions.map((c, i) => (
            <p key={i} className="leading-snug">
              <span className="mr-2 tabular-nums text-xs text-neutral-600">{fmtClock(c.offsetMs)}</span>
              <span className="text-neutral-200">{c.text}</span>
            </p>
          ))}
          <div ref={endRef} />
        </div>
      </CardContent>
    </Card>
  );
}

function LiveIndicator({ phase, reconnecting }) {
  const live = phase === "live";
  const connecting = phase === "connecting";
  return (
    <div className="flex flex-col items-center gap-2">
      <div className="flex items-center gap-2">
        <span
          className={cn(
            "inline-block h-4 w-4 rounded-full",
            live ? "bg-live animate-pulse-live" : connecting ? "bg-amber-400" : "bg-neutral-600"
          )}
        />
        <span
          className={cn(
            "text-lg font-bold uppercase tracking-wide",
            live ? "text-live" : connecting ? "text-amber-400" : "text-neutral-500"
          )}
        >
          {live ? "Live" : connecting ? "Connecting" : "Offline"}
        </span>
      </div>
      {reconnecting ? (
        <span className="text-xs text-neutral-500">Reconnecting to server...</span>
      ) : null}
    </div>
  );
}
