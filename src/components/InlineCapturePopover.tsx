import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Camera, Mic, Square, X } from 'lucide-react';
import { saveBlobToEncryptedDrive } from '../core/nativeApis';
import type { DriveNode } from '../core/types';
import { Button, IconButton, ModalFrame } from './ui/primitives';

interface InlineCaptureModalProps {
  open: boolean;
  mode: 'photo' | 'voice';
  onClose: () => void;
  onCaptured: (node: DriveNode) => void;
  onNotify: (msg: string, tone?: 'neutral' | 'ok' | 'warn' | 'err') => void;
}

export const InlineCaptureModal: React.FC<InlineCaptureModalProps> = ({
  open,
  mode,
  onClose,
  onCaptured,
  onNotify,
}) => {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const timerRef = useRef<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [recording, setRecording] = useState(false);
  const [seconds, setSeconds] = useState(0);

  const stopTracks = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
    if (recorderRef.current && recorderRef.current.state !== 'inactive') {
      try {
        recorderRef.current.stop();
      } catch {
        // Ignore
      }
    }
    recorderRef.current = null;
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }
    setRecording(false);
    setSeconds(0);
  }, []);

  useEffect(() => {
    if (!open) {
      stopTracks();
      setError(null);
      return;
    }
    if (mode !== 'photo') return;

    let cancelled = false;
    setError(null);
    void (async () => {
      if (!navigator.mediaDevices?.getUserMedia) {
        setError('Camera API is unavailable in this browser.');
        return;
      }
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: 'user', width: { ideal: 1280 }, height: { ideal: 720 } },
          audio: false,
        });
        if (cancelled) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        streamRef.current = stream;
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          await videoRef.current.play().catch(() => undefined);
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Camera permission denied.');
      }
    })();

    return () => {
      cancelled = true;
      stopTracks();
    };
  }, [open, mode, stopTracks]);

  const handleSnapPhoto = async () => {
    const video = videoRef.current;
    if (!video || !video.videoWidth || busy) return;
    setBusy(true);
    try {
      const canvas = document.createElement('canvas');
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('Canvas unavailable.');
      ctx.drawImage(video, 0, 0);
      const blob = await new Promise<Blob>((resolve, reject) =>
        canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('Failed to encode photo.'))), 'image/jpeg', 0.88)
      );
      const name = `photo-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}.jpg`;
      const node = await saveBlobToEncryptedDrive(name, 'image/jpeg', blob);
      onNotify(`Saved & encrypted ${name} to Drive.`, 'ok');
      onCaptured(node);
      onClose();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Photo capture failed.', 'err');
    } finally {
      setBusy(false);
    }
  };

  const handleStartVoice = async () => {
    setError(null);
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      setError('Microphone recording is unavailable in this browser.');
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      streamRef.current = stream;
      chunksRef.current = [];
      const mimeType = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
        ? 'audio/webm;codecs=opus'
        : 'audio/webm';
      const rec = new MediaRecorder(stream, { mimeType });
      rec.ondataavailable = (ev) => {
        if (ev.data.size > 0) chunksRef.current.push(ev.data);
      };
      rec.onstop = () => {
        const blob = new Blob(chunksRef.current, { type: mimeType });
        stream.getTracks().forEach((t) => t.stop());
        streamRef.current = null;
        if (blob.size < 100) return;
        setBusy(true);
        const name = `voice-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}.webm`;
        void saveBlobToEncryptedDrive(name, mimeType, blob)
          .then((node) => {
            onNotify(`Saved & encrypted ${name} to Drive.`, 'ok');
            onCaptured(node);
            onClose();
          })
          .catch((err) => {
            onNotify(err instanceof Error ? err.message : 'Failed to save voice memo.', 'err');
          })
          .finally(() => setBusy(false));
      };
      recorderRef.current = rec;
      rec.start();
      setRecording(true);
      setSeconds(0);
      timerRef.current = window.setInterval(() => setSeconds((s) => s + 1), 1000);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Microphone permission denied.');
    }
  };

  const handleStopVoice = () => {
    if (timerRef.current !== null) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
    setRecording(false);
    recorderRef.current?.stop();
  };

  const fmtTime = (s: number) =>
    `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;

  return (
    <ModalFrame
      open={open}
      onClose={onClose}
      ariaLabel={mode === 'photo' ? 'Capture photo' : 'Record voice memo'}
      maxWidthClass="max-w-sm"
    >
      <div className="p-4">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-[13px] font-semibold">
            {mode === 'photo' ? (
              <Camera className="h-4 w-4" strokeWidth={1.5} />
            ) : (
              <Mic className="h-4 w-4" strokeWidth={1.5} />
            )}
            <span>{mode === 'photo' ? 'Quick Photo Capture' : 'Quick Voice Memo'}</span>
          </div>
          <IconButton size="xs" onClick={onClose} aria-label="Close">
            <X className="h-3.5 w-3.5" strokeWidth={1.5} />
          </IconButton>
        </div>

        {error ? (
          <p className="mt-4 rounded-[6px] border p-3 text-xs" style={{ borderColor: 'var(--semantic-warn)', color: 'var(--semantic-warn)' }}>
            {error}
          </p>
        ) : mode === 'photo' ? (
          <div className="mt-3 space-y-3">
            <div className="overflow-hidden rounded-[6px] border bg-black" style={{ borderColor: 'var(--border-hairline)' }}>
              <video ref={videoRef} playsInline muted className="aspect-video w-full object-cover" />
            </div>
            <div className="flex justify-end gap-2">
              <Button variant="ghost" size="sm" onClick={onClose}>
                Cancel
              </Button>
              <Button variant="primary" size="sm" disabled={busy} onClick={() => void handleSnapPhoto()}>
                <Camera className="h-3.5 w-3.5" strokeWidth={1.5} />
                {busy ? 'Encrypting…' : 'Snap & Attach'}
              </Button>
            </div>
          </div>
        ) : (
          <div className="mt-4 space-y-4">
            <div
              className="flex flex-col items-center justify-center rounded-[6px] border py-6"
              style={{ borderColor: 'var(--border-hairline)', backgroundColor: 'var(--bg-rail)' }}
            >
              <span className="font-mono-tabular text-2xl font-semibold tracking-tight">
                {fmtTime(seconds)}
              </span>
              <span className="mt-1 text-[11px]" style={{ color: 'var(--text-faint)' }}>
                {busy ? 'Encrypting to Drive…' : recording ? 'Recording audio locally…' : 'Ready to record'}
              </span>
            </div>
            <div className="flex justify-end gap-2">
              <Button variant="ghost" size="sm" onClick={onClose} disabled={busy}>
                Cancel
              </Button>
              {recording ? (
                <Button variant="accent" size="sm" onClick={handleStopVoice}>
                  <Square className="h-3.5 w-3.5" strokeWidth={1.5} />
                  Stop &amp; Attach
                </Button>
              ) : (
                <Button variant="primary" size="sm" disabled={busy} onClick={() => void handleStartVoice()}>
                  <Mic className="h-3.5 w-3.5" strokeWidth={1.5} />
                  Start Recording
                </Button>
              )}
            </div>
          </div>
        )}
      </div>
    </ModalFrame>
  );
};
