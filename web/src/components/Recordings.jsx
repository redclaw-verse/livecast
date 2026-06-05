import { useEffect, useRef, useState, useCallback } from "react";
import { Link } from "react-router-dom";
import { fmtClock } from "../lib/capture.js";
import { Button } from "./ui/button.jsx";
import { Card, CardContent } from "./ui/card.jsx";
import { cn } from "../lib/utils.js";

// Recordings library: list saved sessions and review one with its audio,
// markers, and time-aligned transcript. Clicking any marker or line seeks the
// audio to that exact point.
export default function Recordings() {
  const [list, setList] = useState(null); // null = loading
  const [selected, setSelected] = useState(null); // full meta
  const [curMs, setCurMs] = useState(0);
  const audioRef = useRef(null);

  useEffect(() => {
    fetch("/recordings")
      .then((r) => r.json())
      .then((d) => setList(d.recordings || []))
      .catch(() => setList([]));
  }, []);

  const open = useCallback(async (id) => {
    setCurMs(0);
    try {
      const meta = await fetch(`/recordings/${id}/markers`).then((r) => r.json());
      setSelected(meta);
    } catch {
      setSelected(null);
    }
  }, []);

  const seek = useCallback((ms) => {
    const a = audioRef.current;
    if (!a) return;
    a.currentTime = ms / 1000;
    a.play().catch(() => {});
  }, []);

  if (selected) {
    return (
      <Detail
        meta={selected}
        audioRef={audioRef}
        curMs={curMs}
        setCurMs={setCurMs}
        onSeek={seek}
        onBack={() => setSelected(null)}
      />
    );
  }

  return (
    <div className="mx-auto flex min-h-full max-w-lg flex-col gap-4 px-5 py-10">
      <div className="flex items-center justify-between">
        <h1 className="text-2xl font-bold">Recordings</h1>
        <Link to="/broadcast" className="text-sm text-neutral-400 underline">Broadcast</Link>
      </div>

      {list === null ? (
        <p className="text-neutral-500">Loading...</p>
      ) : list.length === 0 ? (
        <p className="text-neutral-500">No recordings yet. Go live and save a session.</p>
      ) : (
        list.map((r) => (
          <button key={r.id} onClick={() => open(r.id)} className="text-left">
            <Card className="transition-colors hover:border-neutral-600">
              <CardContent className="flex items-center justify-between py-4">
                <div className="flex flex-col">
                  <span className="font-semibold">{r.title || "Untitled session"}</span>
                  <span className="text-xs text-neutral-500">
                    {new Date(r.createdAt).toLocaleString()} · {fmtClock(r.durationMs || 0)}
                  </span>
                </div>
                <span className="text-xs text-neutral-500">
                  {r.markerCount} markers · {r.transcriptCount} lines
                </span>
              </CardContent>
            </Card>
          </button>
        ))
      )}
    </div>
  );
}

function Detail({ meta, audioRef, curMs, setCurMs, onSeek, onBack }) {
  const transcript = meta.transcript || [];
  const markers = meta.markers || [];
  const activeIdx = lastIndexAtOrBefore(transcript, curMs);

  return (
    <div className="mx-auto flex min-h-full max-w-lg flex-col gap-4 px-5 py-10">
      <button onClick={onBack} className="self-start text-sm text-neutral-400 underline">
        &larr; All recordings
      </button>
      <h1 className="text-xl font-bold">{meta.title || "Untitled session"}</h1>

      <audio
        ref={audioRef}
        src={`/recordings/${meta.id}`}
        controls
        className="w-full"
        onTimeUpdate={(e) => setCurMs(e.currentTarget.currentTime * 1000)}
      />

      {markers.length ? (
        <div>
          <span className="text-xs font-semibold uppercase tracking-wide text-neutral-500">Markers</span>
          <div className="mt-2 flex flex-wrap gap-2">
            {markers.map((m, i) => (
              <button
                key={i}
                onClick={() => onSeek(m.offsetMs)}
                className={cn(
                  "rounded-full border px-3 py-1 text-xs",
                  m.type === "event"
                    ? "border-neutral-700 text-neutral-400"
                    : "border-amber-500/40 text-amber-300 hover:bg-amber-500/10"
                )}
              >
                <span className="tabular-nums">{fmtClock(m.offsetMs)}</span> · {m.label}
              </button>
            ))}
          </div>
        </div>
      ) : null}

      <div>
        <span className="text-xs font-semibold uppercase tracking-wide text-neutral-500">Transcript</span>
        <div className="mt-2 space-y-1">
          {transcript.length === 0 ? (
            <p className="text-sm text-neutral-600">No transcript for this recording.</p>
          ) : (
            transcript.map((t, i) => (
              <button
                key={i}
                onClick={() => onSeek(t.offsetMs)}
                className={cn(
                  "block w-full rounded-lg px-2 py-1 text-left text-sm leading-snug",
                  i === activeIdx ? "bg-neutral-800 text-white" : "text-neutral-300 hover:bg-neutral-900"
                )}
              >
                <span className="mr-2 tabular-nums text-xs text-neutral-600">{fmtClock(t.offsetMs)}</span>
                {t.text}
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  );
}

function lastIndexAtOrBefore(items, ms) {
  let idx = -1;
  for (let i = 0; i < items.length; i++) {
    if (items[i].offsetMs <= ms) idx = i;
    else break;
  }
  return idx;
}
