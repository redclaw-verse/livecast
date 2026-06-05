import { useEffect, useRef, useState, useCallback } from "react";
import { Link } from "react-router-dom";
import { Signaling, fetchIceServers } from "../lib/signaling.js";
import { startMicCapture, pickRecordingMime, fmtClock } from "../lib/capture.js";
import { Button } from "./ui/button.jsx";
import { Card, CardContent } from "./ui/card.jsx";
import { cn } from "../lib/utils.js";

const TRANSCRIBE_INTERVAL_MS = 3000;

// Broadcaster page (PRD 4.1) plus near-live transcription, session recording,
// and markers. One mic stream feeds the listeners (WebRTC), the level meter,
// the transcription windows, and the full-session recorder.
export default function Broadcaster() {
  const [status, setStatus] = useState("idle"); // idle | starting | live | error
  const [error, setError] = useState("");
  const [listenerCount, setListenerCount] = useState(0);
  const [micLevel, setMicLevel] = useState(0);
  const [transcript, setTranscript] = useState([]); // {offsetMs, text}
  const [markers, setMarkers] = useState([]); // {offsetMs, type, label}
  const [transcribeOn, setTranscribeOn] = useState(true);
  const [pending, setPending] = useState(null); // {blob, ext, durationMs}
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(null); // {id}
  const [title, setTitle] = useState("");

  const sig = useRef(null);
  const stream = useRef(null);
  const peers = useRef(new Map());
  const ice = useRef(null);
  const capture = useRef(null); // mic capture controller
  const raf = useRef(null);
  const recorder = useRef(null);
  const recChunks = useRef([]);
  const recMime = useRef(null);
  const recStartMs = useRef(0);
  const markerSeq = useRef(0);

  const updateCount = useCallback(() => setListenerCount(peers.current.size), []);

  // Send a captured WAV window to the server for transcription.
  const postChunk = useCallback(async (wavBlob, offsetMs) => {
    try {
      const res = await fetch(`/transcribe?offset=${offsetMs}`, {
        method: "POST",
        headers: { "Content-Type": "audio/wav" },
        body: wavBlob,
      });
      if (res.status === 503) {
        setTranscribeOn(false);
        return;
      }
      if (!res.ok) return;
      const data = await res.json();
      if (data.text) {
        setTranscript((t) => [...t, { offsetMs, text: data.text }]);
      }
    } catch {
      // transient network error; the next window will retry
    }
  }, []);

  const addMarker = useCallback(() => {
    if (status !== "live") return;
    const offsetMs = Date.now() - recStartMs.current;
    markerSeq.current += 1;
    setMarkers((m) => [...m, { offsetMs, type: "manual", label: `Marker ${markerSeq.current}` }]);
  }, [status]);

  const createPeerFor = useCallback(async (listenerId) => {
    const pc = new RTCPeerConnection(ice.current);
    const record = { pc, pending: [] };
    peers.current.set(listenerId, record);
    updateCount();

    for (const track of stream.current.getTracks()) pc.addTrack(track, stream.current);

    pc.onicecandidate = (e) => {
      if (e.candidate) sig.current?.send({ type: "ice-candidate", listenerId, candidate: e.candidate });
    };
    pc.onconnectionstatechange = () => {
      if (["failed", "closed", "disconnected"].includes(pc.connectionState)) {
        if (peers.current.get(listenerId) === record) {
          try { pc.close(); } catch { /* ignore */ }
          peers.current.delete(listenerId);
          updateCount();
        }
      }
    };

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    sig.current?.send({ type: "offer", listenerId, sdp: pc.localDescription });
  }, [updateCount]);

  const startRecorder = useCallback(() => {
    if (typeof MediaRecorder === "undefined") return;
    const picked = pickRecordingMime();
    recMime.current = picked;
    recChunks.current = [];
    try {
      const mr = picked.mime
        ? new MediaRecorder(stream.current, { mimeType: picked.mime })
        : new MediaRecorder(stream.current);
      mr.ondataavailable = (e) => {
        if (e.data && e.data.size > 0) recChunks.current.push(e.data);
      };
      mr.onstop = () => {
        const blob = new Blob(recChunks.current, { type: picked.mime || "audio/webm" });
        const durationMs = Date.now() - recStartMs.current;
        setPending({ blob, ext: picked.ext, durationMs });
        // Mic is fully released only after the recorder has flushed.
        if (stream.current) {
          stream.current.getTracks().forEach((t) => t.stop());
          stream.current = null;
        }
      };
      recorder.current = mr;
      mr.start(1000);
    } catch {
      recorder.current = null;
    }
  }, []);

  const runMeter = useCallback((analyser) => {
    const buf = new Uint8Array(analyser.fftSize);
    const tick = () => {
      analyser.getByteTimeDomainData(buf);
      let sum = 0;
      for (let i = 0; i < buf.length; i++) {
        const v = (buf[i] - 128) / 128;
        sum += v * v;
      }
      setMicLevel(Math.min(1, Math.sqrt(sum / buf.length) * 2.2));
      raf.current = requestAnimationFrame(tick);
    };
    tick();
  }, []);

  const start = useCallback(async () => {
    setError("");
    setStatus("starting");
    setTranscript([]);
    setMarkers([]);
    setSaved(null);
    setPending(null);
    markerSeq.current = 0;
    try {
      stream.current = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        video: false,
      });
    } catch (err) {
      setStatus("error");
      if (err && err.name === "NotAllowedError") setError("Microphone permission was denied. Allow mic access and try again.");
      else if (err && err.name === "NotFoundError") setError("No microphone was found on this device.");
      else setError("Could not start the microphone. " + (err?.message || ""));
      return;
    }

    ice.current = await fetchIceServers();

    const s = new Signaling("broadcaster");
    sig.current = s;
    s.on("listener-wants-offer", (m) => {
      const existing = peers.current.get(m.listenerId);
      if (existing) {
        try { existing.pc.close(); } catch { /* ignore */ }
        peers.current.delete(m.listenerId);
      }
      createPeerFor(m.listenerId).catch((e) => console.warn("offer failed", e));
    });
    s.on("answer", async (m) => {
      const rec = peers.current.get(m.listenerId);
      if (!rec) return;
      await rec.pc.setRemoteDescription(m.sdp);
      for (const c of rec.pending) rec.pc.addIceCandidate(c).catch(() => {});
      rec.pending = [];
    });
    s.on("ice-candidate", (m) => {
      const rec = peers.current.get(m.listenerId);
      if (!rec) return;
      if (rec.pc.remoteDescription) rec.pc.addIceCandidate(m.candidate).catch(() => {});
      else rec.pending.push(m.candidate);
    });
    s.on("listener-left", (m) => {
      const rec = peers.current.get(m.listenerId);
      if (rec) {
        try { rec.pc.close(); } catch { /* ignore */ }
        peers.current.delete(m.listenerId);
        updateCount();
      }
    });
    s.connect();

    recStartMs.current = Date.now();
    setMarkers([{ offsetMs: 0, type: "event", label: "Broadcast started" }]);
    startRecorder();
    capture.current = startMicCapture(stream.current, {
      intervalMs: TRANSCRIBE_INTERVAL_MS,
      onChunk: postChunk,
    });
    runMeter(capture.current.analyser);

    setStatus("live");
  }, [createPeerFor, postChunk, runMeter, startRecorder, updateCount]);

  const stop = useCallback(() => {
    if (raf.current) cancelAnimationFrame(raf.current);
    raf.current = null;
    for (const { pc } of peers.current.values()) {
      try { pc.close(); } catch { /* ignore */ }
    }
    peers.current.clear();
    setListenerCount(0);
    setMicLevel(0);
    if (capture.current) { capture.current.stop(); capture.current = null; }
    if (sig.current) { sig.current.close(); sig.current = null; }
    // Flush the recorder; its onstop assembles the blob and releases the mic.
    if (recorder.current && recorder.current.state !== "inactive") {
      try { recorder.current.stop(); } catch { /* ignore */ }
    } else if (stream.current) {
      stream.current.getTracks().forEach((t) => t.stop());
      stream.current = null;
    }
    recorder.current = null;
    setStatus("idle");
  }, []);

  const discard = useCallback(() => {
    setPending(null);
    setTranscript([]);
    setMarkers([]);
    setTitle("");
  }, []);

  const save = useCallback(async () => {
    if (!pending) return;
    setSaving(true);
    try {
      const qs = new URLSearchParams({
        ext: pending.ext,
        startedAt: new Date(recStartMs.current).toISOString(),
        durationMs: String(pending.durationMs),
      });
      const up = await fetch(`/recordings?${qs}`, {
        method: "POST",
        headers: { "Content-Type": pending.blob.type || "audio/webm" },
        body: pending.blob,
      });
      const { id } = await up.json();
      await fetch(`/recordings/${id}/markers`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          markers,
          transcript,
          durationMs: pending.durationMs,
          title: title.trim() || null,
        }),
      });
      setSaved({ id });
      setPending(null);
      setTitle("");
    } catch (e) {
      setError("Could not save the recording. " + (e?.message || ""));
    } finally {
      setSaving(false);
    }
  }, [pending, markers, transcript, title]);

  useEffect(() => {
    const onHide = () => {
      if (capture.current) capture.current.stop();
      if (recorder.current && recorder.current.state !== "inactive") {
        try { recorder.current.stop(); } catch { /* ignore */ }
      }
      if (stream.current) stream.current.getTracks().forEach((t) => t.stop());
      sig.current?.close();
    };
    window.addEventListener("pagehide", onHide);
    return () => {
      window.removeEventListener("pagehide", onHide);
      onHide();
    };
  }, []);

  const live = status === "live";

  return (
    <div className="mx-auto flex min-h-full max-w-md flex-col items-center justify-center gap-5 px-5 py-10">
      <Header />

      <Card className="w-full">
        <CardContent className="flex flex-col items-center gap-5 py-7">
          <StatusBadge live={live} />

          <div className="w-full">
            <div className="mb-2 flex justify-between text-xs text-neutral-500">
              <span>Mic level</span>
              <span>{live ? `${Math.round(micLevel * 100)}%` : "off"}</span>
            </div>
            <div className="h-3 w-full overflow-hidden rounded-full bg-neutral-800">
              <div
                className={cn("h-full rounded-full transition-[width] duration-75", micLevel > 0.85 ? "bg-live" : "bg-emerald-400")}
                style={{ width: `${Math.round(micLevel * 100)}%` }}
              />
            </div>
          </div>

          <div className="flex w-full items-center justify-between">
            <div className="flex flex-col">
              <span className="text-3xl font-bold tabular-nums">{listenerCount}</span>
              <span className="text-xs uppercase tracking-wide text-neutral-500">
                {listenerCount === 1 ? "listener" : "listeners"}
              </span>
            </div>
            {live ? (
              <Button variant="outline" onClick={addMarker} className="h-12 px-5">
                + Marker{markers.length ? ` (${markers.length})` : ""}
              </Button>
            ) : null}
          </div>

          {!live ? (
            <Button size="xl" variant="live" className="w-full" disabled={status === "starting"} onClick={start}>
              {status === "starting" ? "Starting..." : "Go Live"}
            </Button>
          ) : (
            <Button size="xl" variant="outline" className="w-full" onClick={stop}>
              Stop
            </Button>
          )}

          {error ? <p className="text-center text-sm text-live" role="alert">{error}</p> : null}
        </CardContent>
      </Card>

      {live && transcribeOn ? (
        <TranscriptPanel transcript={transcript} />
      ) : live ? (
        <p className="text-center text-xs text-neutral-600">Transcription is disabled on the server.</p>
      ) : null}

      {pending ? (
        <SaveCard
          title={title}
          setTitle={setTitle}
          saving={saving}
          durationMs={pending.durationMs}
          markerCount={markers.length}
          lineCount={transcript.length}
          onSave={save}
          onDiscard={discard}
        />
      ) : null}

      {saved ? (
        <Card className="w-full">
          <CardContent className="flex flex-col items-center gap-2 py-5">
            <span className="text-sm font-semibold text-emerald-400">Recording saved</span>
            <Link to="/recordings" className="text-sm text-neutral-300 underline">
              Open the recordings library
            </Link>
          </CardContent>
        </Card>
      ) : null}

      <Link to="/recordings" className="text-xs text-neutral-600 underline">
        Recordings library
      </Link>
    </div>
  );
}

function Header() {
  return (
    <header className="flex flex-col items-center gap-2 text-center">
      <span className="text-sm font-medium uppercase tracking-[0.2em] text-neutral-500">LiveCast</span>
      <h1 className="text-2xl font-bold">Broadcast</h1>
    </header>
  );
}

function StatusBadge({ live }) {
  return (
    <div className="flex items-center gap-2">
      <span className={cn("inline-block h-3 w-3 rounded-full", live ? "bg-live animate-pulse-live" : "bg-neutral-600")} />
      <span className={cn("text-sm font-semibold uppercase tracking-wide", live ? "text-live" : "text-neutral-500")}>
        {live ? "On Air" : "Offline"}
      </span>
    </div>
  );
}

function TranscriptPanel({ transcript }) {
  const endRef = useRef(null);
  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [transcript]);
  return (
    <Card className="w-full">
      <CardContent className="py-5">
        <div className="mb-2 flex items-center justify-between">
          <span className="text-xs font-semibold uppercase tracking-wide text-neutral-500">Live transcript</span>
          <span className="text-xs text-neutral-600">{transcript.length} lines</span>
        </div>
        <div className="max-h-48 space-y-2 overflow-y-auto pr-1 text-sm">
          {transcript.length === 0 ? (
            <p className="text-neutral-600">Listening...</p>
          ) : (
            transcript.map((t, i) => (
              <p key={i} className="leading-snug">
                <span className="mr-2 tabular-nums text-xs text-neutral-600">{fmtClock(t.offsetMs)}</span>
                <span className="text-neutral-200">{t.text}</span>
              </p>
            ))
          )}
          <div ref={endRef} />
        </div>
      </CardContent>
    </Card>
  );
}

function SaveCard({ title, setTitle, saving, durationMs, markerCount, lineCount, onSave, onDiscard }) {
  return (
    <Card className="w-full">
      <CardContent className="flex flex-col gap-4 py-6">
        <div className="flex items-center justify-between">
          <span className="text-sm font-semibold">Save this recording?</span>
          <span className="text-xs text-neutral-500">{fmtClock(durationMs)}</span>
        </div>
        <p className="text-xs text-neutral-500">
          {markerCount} markers, {lineCount} transcript lines aligned to the audio.
        </p>
        <input
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder="Title (optional)"
          className="h-11 rounded-xl border border-neutral-700 bg-neutral-900 px-4 text-sm text-neutral-100 outline-none focus:border-neutral-500"
        />
        <div className="flex gap-3">
          <Button variant="outline" className="flex-1" onClick={onDiscard} disabled={saving}>
            Discard
          </Button>
          <Button className="flex-1" onClick={onSave} disabled={saving}>
            {saving ? "Saving..." : "Save"}
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
