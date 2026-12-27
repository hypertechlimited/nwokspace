import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Bell,
  Camera,
  Check,
  Clipboard,
  Copy,
  Download,
  FilePlus2,
  HardDrive,
  MapPin,
  Mic,
  Pause,
  Pin,
  Play,
  RefreshCw,
  Search,
  Square,
  Sun,
  Trash2,
  Video,
} from 'lucide-react';
import { copySensitiveText } from '../../core/clipboard';
import { db, formatBytes, formatRelativeTime } from '../../core/db';
import {
  addClipboardHistoryEntry,
  buildGeoUri,
  createDocWithSeed,
  escapeDocHtml,
  formatDms,
  formatLocationMarkdown,
  saveBlobToEncryptedDrive,
  sendDesktopNotification,
  type GeoSnapshot,
} from '../../core/nativeApis';
import { recordDiagnostic, safeDbQuery, useMountedRef } from '../../core/safeAsync';
import type {
  CaptureTab,
  ClipboardEntryRecord,
  HarnessPrefs,
  VaultRecord,
} from '../../core/types';
import {
  Button,
  IconButton,
  Input,
  SectionCard,
  SegmentedControl,
  SettingRow,
  Textarea,
} from '../../components/ui/primitives';

interface CaptureModuleProps {
  vault: VaultRecord | null;
  prefs: HarnessPrefs;
  initialTab?: CaptureTab;
  onUpdatePrefs: (patch: Partial<HarnessPrefs>) => void;
  onOpenDoc: (docId: string) => void;
  onOpenDriveNode: (nodeId: string, parentId: string | null) => void;
  onBreadcrumbChange: (label: string) => void;
  onNotify: (message: string, tone?: 'neutral' | 'ok' | 'warn' | 'err') => void;
}

function formatDuration(ms: number): string {
  const totalSec = Math.floor(ms / 1000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export const CaptureModule: React.FC<CaptureModuleProps> = ({
  vault,
  prefs,
  initialTab,
  onUpdatePrefs,
  onOpenDoc,
  onOpenDriveNode,
  onBreadcrumbChange,
  onNotify,
}) => {
  const mountedRef = useMountedRef();
  const [activeTab, setActiveTab] = useState<CaptureTab>(initialTab ?? 'camera');

  useEffect(() => {
    if (initialTab) setActiveTab(initialTab);
  }, [initialTab]);

  useEffect(() => {
    const labels: Record<CaptureTab, string> = {
      camera: 'Camera',
      voice: 'Voice Memo',
      location: 'Location',
      utilities: 'Utilities',
    };
    onBreadcrumbChange(labels[activeTab]);
  }, [activeTab, onBreadcrumbChange]);

  // ---------------------------------------------------------------------------
  // Camera State
  // ---------------------------------------------------------------------------
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const cameraStreamRef = useRef<MediaStream | null>(null);
  const videoRecorderRef = useRef<MediaRecorder | null>(null);
  const videoChunksRef = useRef<Blob[]>([]);
  const videoTimerRef = useRef<number | null>(null);
  const [cameraActive, setCameraActive] = useState(false);
  const [cameraMode, setCameraMode] = useState<'photo' | 'video'>('photo');
  const [videoDevices, setVideoDevices] = useState<MediaDeviceInfo[]>([]);
  const [selectedDeviceId, setSelectedDeviceId] = useState('');
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [recordingVideo, setRecordingVideo] = useState(false);
  const [videoElapsedMs, setVideoElapsedMs] = useState(0);
  const [capturedMedia, setCapturedMedia] = useState<{
    blob: Blob;
    url: string;
    kind: 'photo' | 'video';
    name: string;
    mimeType: string;
  } | null>(null);
  const [savingMedia, setSavingMedia] = useState(false);

  const stopCamera = useCallback(() => {
    if (videoTimerRef.current !== null) {
      window.clearInterval(videoTimerRef.current);
      videoTimerRef.current = null;
    }
    if (videoRecorderRef.current && videoRecorderRef.current.state !== 'inactive') {
      try {
        videoRecorderRef.current.stop();
      } catch {
        // Ignore stop race
      }
    }
    videoRecorderRef.current = null;
    if (cameraStreamRef.current) {
      cameraStreamRef.current.getTracks().forEach((t) => t.stop());
      cameraStreamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
    if (mountedRef.current) {
      setRecordingVideo(false);
      setCameraActive(false);
      setVideoElapsedMs(0);
    }
  }, [mountedRef]);

  const startCamera = useCallback(
    async (deviceId?: string) => {
      setCameraError(null);
      stopCamera();
      if (!navigator.mediaDevices?.getUserMedia) {
        setCameraError('Camera API is not available in this browser context.');
        return;
      }
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          video: deviceId ? { deviceId: { exact: deviceId } } : { facingMode: 'environment' },
          audio: cameraMode === 'video',
        });
        if (!mountedRef.current) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        cameraStreamRef.current = stream;
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          await videoRef.current.play().catch(() => undefined);
        }
        setCameraActive(true);
        const allDevices = await navigator.mediaDevices.enumerateDevices().catch(() => []);
        if (mountedRef.current) {
          const cams = allDevices.filter((d) => d.kind === 'videoinput');
          setVideoDevices(cams);
          if (!selectedDeviceId && cams.length > 0) {
            setSelectedDeviceId(cams[0].deviceId);
          }
        }
      } catch (err) {
        recordDiagnostic('camera.start', err);
        if (mountedRef.current) {
          setCameraError(
            err instanceof Error
              ? err.message
              : 'Camera permission was denied or no camera device was found.'
          );
        }
      }
    },
    [cameraMode, selectedDeviceId, stopCamera, mountedRef]
  );

  const takePhoto = () => {
    const video = videoRef.current;
    if (!video || !video.videoWidth || !video.videoHeight) return;
    const canvas = document.createElement('canvas');
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    canvas.toBlob(
      (blob) => {
        if (!blob || !mountedRef.current) return;
        setCapturedMedia((prev) => {
          if (prev?.url) URL.revokeObjectURL(prev.url);
          return {
            blob,
            url: URL.createObjectURL(blob),
            kind: 'photo',
            name: `capture-${new Date().toISOString().replace(/[:.]/g, '-')}.png`,
            mimeType: 'image/png',
          };
        });
      },
      'image/png',
      0.92
    );
  };

  const toggleVideoRecording = () => {
    if (recordingVideo) {
      if (videoTimerRef.current !== null) {
        window.clearInterval(videoTimerRef.current);
        videoTimerRef.current = null;
      }
      videoRecorderRef.current?.stop();
      setRecordingVideo(false);
      return;
    }
    const stream = cameraStreamRef.current;
    if (!stream || typeof MediaRecorder === 'undefined') {
      setCameraError('Video recording is not supported in this browser.');
      return;
    }
    videoChunksRef.current = [];
    const mimeType = MediaRecorder.isTypeSupported('video/webm;codecs=vp9,opus')
      ? 'video/webm;codecs=vp9,opus'
      : MediaRecorder.isTypeSupported('video/webm')
        ? 'video/webm'
        : '';
    const recorder = mimeType
      ? new MediaRecorder(stream, { mimeType })
      : new MediaRecorder(stream);
    recorder.ondataavailable = (ev) => {
      if (ev.data.size > 0) videoChunksRef.current.push(ev.data);
    };
    recorder.onstop = () => {
      const actualMime = recorder.mimeType || 'video/webm';
      const blob = new Blob(videoChunksRef.current, { type: actualMime });
      if (!mountedRef.current || blob.size === 0) return;
      setCapturedMedia((prev) => {
        if (prev?.url) URL.revokeObjectURL(prev.url);
        return {
          blob,
          url: URL.createObjectURL(blob),
          kind: 'video',
          name: `video-${new Date().toISOString().replace(/[:.]/g, '-')}.webm`,
          mimeType: actualMime,
        };
      });
    };
    recorder.start(250);
    videoRecorderRef.current = recorder;
    setRecordingVideo(true);
    setVideoElapsedMs(0);
    const startAt = Date.now();
    videoTimerRef.current = window.setInterval(() => {
      if (mountedRef.current) setVideoElapsedMs(Date.now() - startAt);
    }, 250);
  };

  const handleSaveCapturedMedia = async (openAsDoc: boolean) => {
    if (!capturedMedia) return;
    setSavingMedia(true);
    try {
      const node = await saveBlobToEncryptedDrive(
        capturedMedia.name,
        capturedMedia.mimeType,
        capturedMedia.blob
      );
      if (openAsDoc) {
        const title = `${capturedMedia.kind === 'photo' ? 'Photo' : 'Video'} Note — ${new Date().toLocaleDateString()}`;
        const html = `<h1>${escapeDocHtml(title)}</h1><p>Saved encrypted capture to Drive: <strong>${escapeDocHtml(node.name)}</strong> (${formatBytes(node.size)}).</p><p>Captured ${escapeDocHtml(new Date().toLocaleString())}.</p>`;
        const docId = await createDocWithSeed(
          title,
          `Drive attachment: ${node.name}`,
          html,
          vault?.handle,
          vault?.fingerprint
        );
        onNotify(`Saved ${node.name} and created doc note.`, 'ok');
        onOpenDoc(docId);
      } else {
        onNotify(`Saved ${node.name} to encrypted Drive.`, 'ok');
        onOpenDriveNode(node.id, node.parentId);
      }
    } catch (err) {
      recordDiagnostic('camera.save', err);
      onNotify(
        err instanceof Error &&
        (err.message.startsWith('Unlock or create a vault') ||
          err.message.startsWith('Encrypted Drive currently supports'))
          ? err.message
          : 'Failed to save capture to Drive.',
        'err'
      );
    } finally {
      if (mountedRef.current) setSavingMedia(false);
    }
  };

  // ---------------------------------------------------------------------------
  // Voice Memo State + Web Audio Live Waveform
  // ---------------------------------------------------------------------------
  const waveCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const micStreamRef = useRef<MediaStream | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const rafRef = useRef<number | null>(null);
  const audioRecorderRef = useRef<MediaRecorder | null>(null);
  const audioChunksRef = useRef<Blob[]>([]);
  const voiceTimerRef = useRef<number | null>(null);
  const voiceAccumMsRef = useRef(0);
  const voiceStartedAtRef = useRef(0);

  const [voiceStatus, setVoiceStatus] = useState<'idle' | 'recording' | 'paused'>('idle');
  const [voiceElapsedMs, setVoiceElapsedMs] = useState(0);
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const [voiceClip, setVoiceClip] = useState<{
    blob: Blob;
    url: string;
    name: string;
    mimeType: string;
    durationMs: number;
  } | null>(null);
  const [savingVoice, setSavingVoice] = useState(false);

  const cleanupVoiceResources = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (voiceTimerRef.current !== null) {
      window.clearInterval(voiceTimerRef.current);
      voiceTimerRef.current = null;
    }
    if (micStreamRef.current) {
      micStreamRef.current.getTracks().forEach((t) => t.stop());
      micStreamRef.current = null;
    }
    if (audioCtxRef.current) {
      void audioCtxRef.current.close().catch(() => undefined);
      audioCtxRef.current = null;
    }
    analyserRef.current = null;
  }, []);

  const stopVoiceRecording = useCallback(() => {
    if (audioRecorderRef.current && audioRecorderRef.current.state !== 'inactive') {
      try {
        audioRecorderRef.current.stop();
      } catch {
        // Ignore stop race
      }
    }
    cleanupVoiceResources();
    if (mountedRef.current) setVoiceStatus('idle');
  }, [cleanupVoiceResources, mountedRef]);

  const drawWaveform = useCallback(() => {
    const canvas = waveCanvasRef.current;
    const analyser = analyserRef.current;
    if (!canvas || !analyser) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const buffer = new Uint8Array(analyser.frequencyBinCount);
    const render = () => {
      if (!analyserRef.current || !mountedRef.current) return;
      rafRef.current = requestAnimationFrame(render);
      analyserRef.current.getByteTimeDomainData(buffer);

      const { width, height } = canvas;
      ctx.clearRect(0, 0, width, height);

      const styles = getComputedStyle(document.documentElement);
      const lineColor = styles.getPropertyValue('--accent').trim() || '#6E77E5';
      const railColor = styles.getPropertyValue('--border-hairline').trim() || 'rgba(255,255,255,0.1)';

      ctx.strokeStyle = railColor;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(0, height / 2);
      ctx.lineTo(width, height / 2);
      ctx.stroke();

      ctx.strokeStyle = lineColor;
      ctx.lineWidth = 1.75;
      ctx.beginPath();
      const slice = width / buffer.length;
      let x = 0;
      for (let i = 0; i < buffer.length; i++) {
        const v = buffer[i] / 128.0;
        const y = (v * height) / 2;
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
        x += slice;
      }
      ctx.lineTo(width, height / 2);
      ctx.stroke();
    };
    render();
  }, [mountedRef]);

  const startVoiceRecording = async () => {
    setVoiceError(null);
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      setVoiceError('Microphone recording is not available in this browser.');
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (!mountedRef.current) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      micStreamRef.current = stream;
      const AudioCtor = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      if (AudioCtor) {
        const audioCtx = new AudioCtor();
        const source = audioCtx.createMediaStreamSource(stream);
        const analyser = audioCtx.createAnalyser();
        analyser.fftSize = 512;
        source.connect(analyser);
        audioCtxRef.current = audioCtx;
        analyserRef.current = analyser;
      }

      audioChunksRef.current = [];
      const mimeType = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
        ? 'audio/webm;codecs=opus'
        : MediaRecorder.isTypeSupported('audio/webm')
          ? 'audio/webm'
          : '';
      const recorder = mimeType
        ? new MediaRecorder(stream, { mimeType })
        : new MediaRecorder(stream);

      voiceAccumMsRef.current = 0;
      voiceStartedAtRef.current = Date.now();
      recorder.ondataavailable = (ev) => {
        if (ev.data.size > 0) audioChunksRef.current.push(ev.data);
      };
      recorder.onstop = () => {
        const actualMime = recorder.mimeType || 'audio/webm';
        const blob = new Blob(audioChunksRef.current, { type: actualMime });
        if (!mountedRef.current || blob.size === 0) return;
        const totalDuration = voiceAccumMsRef.current + (voiceStartedAtRef.current ? Date.now() - voiceStartedAtRef.current : 0);
        setVoiceClip((prev) => {
          if (prev?.url) URL.revokeObjectURL(prev.url);
          return {
            blob,
            url: URL.createObjectURL(blob),
            name: `voice-memo-${new Date().toISOString().replace(/[:.]/g, '-')}.webm`,
            mimeType: actualMime,
            durationMs: totalDuration,
          };
        });
      };
      recorder.start(200);
      audioRecorderRef.current = recorder;
      setVoiceStatus('recording');
      setVoiceElapsedMs(0);
      voiceTimerRef.current = window.setInterval(() => {
        if (mountedRef.current && voiceStartedAtRef.current > 0) {
          setVoiceElapsedMs(voiceAccumMsRef.current + (Date.now() - voiceStartedAtRef.current));
        }
      }, 150);
      drawWaveform();
    } catch (err) {
      recordDiagnostic('voice.start', err);
      if (mountedRef.current) {
        setVoiceError(
          err instanceof Error ? err.message : 'Microphone permission was denied.'
        );
      }
    }
  };

  const togglePauseVoice = () => {
    const rec = audioRecorderRef.current;
    if (!rec) return;
    if (voiceStatus === 'recording' && rec.state === 'recording') {
      rec.pause();
      voiceAccumMsRef.current += Date.now() - voiceStartedAtRef.current;
      voiceStartedAtRef.current = 0;
      setVoiceStatus('paused');
    } else if (voiceStatus === 'paused' && rec.state === 'paused') {
      rec.resume();
      voiceStartedAtRef.current = Date.now();
      setVoiceStatus('recording');
    }
  };

  const handleSaveVoice = async (openAsDoc: boolean) => {
    if (!voiceClip) return;
    setSavingVoice(true);
    try {
      const node = await saveBlobToEncryptedDrive(
        voiceClip.name,
        voiceClip.mimeType,
        voiceClip.blob
      );
      if (openAsDoc) {
        const title = `Voice Memo — ${new Date().toLocaleDateString()}`;
        const html = `<h1>${escapeDocHtml(title)}</h1><p>Duration: ${formatDuration(voiceClip.durationMs)} · Drive file: <strong>${escapeDocHtml(node.name)}</strong> (${formatBytes(node.size)}).</p><h2>Summary</h2><p></p>`;
        const docId = await createDocWithSeed(
          title,
          `Voice memo (${formatDuration(voiceClip.durationMs)}): ${node.name}`,
          html,
          vault?.handle,
          vault?.fingerprint
        );
        onNotify(`Saved ${node.name} and created note.`, 'ok');
        onOpenDoc(docId);
      } else {
        onNotify(`Saved ${node.name} to encrypted Drive.`, 'ok');
        onOpenDriveNode(node.id, node.parentId);
      }
    } catch (err) {
      recordDiagnostic('voice.save', err);
      onNotify(
        err instanceof Error &&
        (err.message.startsWith('Unlock or create a vault') ||
          err.message.startsWith('Encrypted Drive currently supports'))
          ? err.message
          : 'Failed to save voice memo.',
        'err'
      );
    } finally {
      if (mountedRef.current) setSavingVoice(false);
    }
  };

  // ---------------------------------------------------------------------------
  // GPS Location State
  // ---------------------------------------------------------------------------
  const watchIdRef = useRef<number | null>(null);
  const [geoSnapshot, setGeoSnapshot] = useState<GeoSnapshot | null>(null);
  const [geoLabel, setGeoLabel] = useState('');
  const [geoError, setGeoError] = useState<string | null>(null);
  const [geoBusy, setGeoBusy] = useState(false);
  const [geoWatching, setGeoWatching] = useState(false);
  const [copiedGeo, setCopiedGeo] = useState(false);

  const stopGeoWatch = useCallback(() => {
    if (watchIdRef.current !== null && navigator.geolocation) {
      navigator.geolocation.clearWatch(watchIdRef.current);
      watchIdRef.current = null;
    }
    if (mountedRef.current) setGeoWatching(false);
  }, [mountedRef]);

  const toSnapshot = (pos: GeolocationPosition): GeoSnapshot => ({
    latitude: pos.coords.latitude,
    longitude: pos.coords.longitude,
    accuracy: pos.coords.accuracy,
    altitude: pos.coords.altitude,
    heading: pos.coords.heading,
    speed: pos.coords.speed,
    timestamp: pos.timestamp,
  });

  const handleGetLocationOnce = () => {
    setGeoError(null);
    if (!navigator.geolocation) {
      setGeoError('Geolocation is not supported in this browser.');
      return;
    }
    setGeoBusy(true);
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        if (!mountedRef.current) return;
        setGeoSnapshot(toSnapshot(pos));
        setGeoBusy(false);
      },
      (err) => {
        recordDiagnostic('geo.current', err);
        if (!mountedRef.current) return;
        setGeoError(err.message || 'Unable to acquire GPS fix.');
        setGeoBusy(false);
      },
      { enableHighAccuracy: true, timeout: 12_000, maximumAge: 10_000 }
    );
  };

  const toggleGeoWatch = () => {
    if (geoWatching) {
      stopGeoWatch();
      return;
    }
    setGeoError(null);
    if (!navigator.geolocation) {
      setGeoError('Geolocation is not supported in this browser.');
      return;
    }
    const id = navigator.geolocation.watchPosition(
      (pos) => {
        if (mountedRef.current) setGeoSnapshot(toSnapshot(pos));
      },
      (err) => {
        recordDiagnostic('geo.watch', err);
        if (mountedRef.current) {
          setGeoError(err.message || 'Location watch error.');
          stopGeoWatch();
        }
      },
      { enableHighAccuracy: true, timeout: 15_000 }
    );
    watchIdRef.current = id;
    setGeoWatching(true);
  };

  const handleSaveLocationCard = async (openAsDoc: boolean) => {
    if (!geoSnapshot) return;
    const title = geoLabel.trim() || `Location ${new Date(geoSnapshot.timestamp).toLocaleDateString()}`;
    const md = formatLocationMarkdown(title, geoSnapshot);
    const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
    const fileName = `${title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'location'}.md`;
    try {
      const node = await saveBlobToEncryptedDrive(fileName, 'text/markdown', blob);
      if (openAsDoc) {
        const html = `<h1>${escapeDocHtml(title)}</h1><p><strong>Coordinates:</strong> ${geoSnapshot.latitude.toFixed(6)}, ${geoSnapshot.longitude.toFixed(6)} (±${Math.round(geoSnapshot.accuracy)} m)</p><p><strong>DMS:</strong> ${escapeDocHtml(formatDms(geoSnapshot.latitude, true))}, ${escapeDocHtml(formatDms(geoSnapshot.longitude, false))}</p><p><strong>Geo URI:</strong> <code>${escapeDocHtml(buildGeoUri(geoSnapshot))}</code></p>`;
        const docId = await createDocWithSeed(
          title,
          `${geoSnapshot.latitude.toFixed(4)}, ${geoSnapshot.longitude.toFixed(4)}`,
          html,
          vault?.handle,
          vault?.fingerprint
        );
        onNotify(`Saved location card to Drive and Docs.`, 'ok');
        onOpenDoc(docId);
      } else {
        onNotify(`Saved ${node.name} to encrypted Drive.`, 'ok');
        onOpenDriveNode(node.id, node.parentId);
      }
    } catch (err) {
      recordDiagnostic('geo.save', err);
      onNotify(
        err instanceof Error &&
        (err.message.startsWith('Unlock or create a vault') ||
          err.message.startsWith('Encrypted Drive currently supports'))
          ? err.message
          : 'Failed to save location snapshot card.',
        'err'
      );
    }
  };

  // ---------------------------------------------------------------------------
  // Utilities: Clipboard History, Notifications, Screen Wake Lock
  // ---------------------------------------------------------------------------
  const [clips, setClips] = useState<ClipboardEntryRecord[]>([]);
  const [clipSearch, setClipSearch] = useState('');
  const [manualClip, setManualClip] = useState('');
  const [notifPerm, setNotifPerm] = useState<string>(
    typeof window !== 'undefined' && 'Notification' in window
      ? Notification.permission
      : 'unsupported'
  );
  const wakeLockRef = useRef<WakeLockSentinel | null>(null);
  const [wakeActive, setWakeActive] = useState(false);

  const loadClips = useCallback(async () => {
    const rows = await safeDbQuery(
      () => db.clipboardHistory.orderBy('createdAt').reverse().toArray(),
      [],
      'clipboard.load'
    );
    if (!mountedRef.current) return;
    rows.sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      return b.createdAt - a.createdAt;
    });
    setClips(rows);
  }, [mountedRef]);

  useEffect(() => {
    if (activeTab === 'utilities') {
      void loadClips();
    }
  }, [activeTab, loadClips]);

  const handleReadClipboard = async () => {
    try {
      const text = await navigator.clipboard.readText();
      if (!text.trim()) {
        onNotify('Clipboard is currently empty.', 'neutral');
        return;
      }
      await addClipboardHistoryEntry(text, 'clipboard', prefs.clipboardHistoryLimit ?? 40);
      await loadClips();
      onNotify('Saved current clipboard text.', 'ok');
    } catch (err) {
      recordDiagnostic('clipboard.read', err);
      onNotify('Clipboard read permission denied. Paste manually below.', 'warn');
    }
  };

  const handleAddManualClip = async () => {
    if (!manualClip.trim()) return;
    await addClipboardHistoryEntry(manualClip, 'manual', prefs.clipboardHistoryLimit ?? 40);
    setManualClip('');
    await loadClips();
    onNotify('Added entry to clipboard history.', 'ok');
  };

  const handleRequestNotificationPerm = async () => {
    if (typeof window === 'undefined' || !('Notification' in window)) {
      setNotifPerm('unsupported');
      return;
    }
    try {
      const res = await Notification.requestPermission();
      setNotifPerm(res);
      if (res === 'granted') {
        onUpdatePrefs({ notificationsEnabled: true });
        onNotify('Desktop notifications enabled.', 'ok');
      } else {
        onNotify('Notification permission was not granted.', 'warn');
      }
    } catch (err) {
      recordDiagnostic('notification.request', err);
    }
  };

  const releaseWakeLock = useCallback(async () => {
    if (wakeLockRef.current) {
      try {
        await wakeLockRef.current.release();
      } catch {
        // Ignore already released sentinel
      }
      wakeLockRef.current = null;
    }
    if (mountedRef.current) setWakeActive(false);
  }, [mountedRef]);

  const toggleWakeLock = async () => {
    if (wakeActive) {
      await releaseWakeLock();
      onNotify('Screen Wake Lock released.', 'neutral');
      return;
    }
    if (!('wakeLock' in navigator)) {
      onNotify('Wake Lock API is not supported in this browser.', 'warn');
      return;
    }
    try {
      const sentinel = await navigator.wakeLock.request('screen');
      wakeLockRef.current = sentinel;
      sentinel.addEventListener('release', () => {
        if (mountedRef.current) setWakeActive(false);
      });
      if (mountedRef.current) setWakeActive(true);
      onNotify('Screen Wake Lock active.', 'ok');
    } catch (err) {
      recordDiagnostic('wakelock.request', err);
      onNotify('Could not acquire Screen Wake Lock.', 'warn');
    }
  };

  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === 'visible' && wakeActive && 'wakeLock' in navigator) {
        void navigator.wakeLock
          .request('screen')
          .then((sentinel) => {
            wakeLockRef.current = sentinel;
          })
          .catch(() => undefined);
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, [wakeActive]);

  // Guaranteed cleanup of media tracks, watchers, wake lock, and blob URLs
  useEffect(() => {
    if (activeTab !== 'camera') stopCamera();
    if (activeTab !== 'voice' && voiceStatus !== 'idle') stopVoiceRecording();
    if (activeTab !== 'location') stopGeoWatch();
  }, [activeTab, stopCamera, stopVoiceRecording, stopGeoWatch, voiceStatus]);

  useEffect(() => {
    return () => {
      stopCamera();
      stopVoiceRecording();
      stopGeoWatch();
      void releaseWakeLock();
    };
  }, [stopCamera, stopVoiceRecording, stopGeoWatch, releaseWakeLock]);

  useEffect(() => {
    const url = capturedMedia?.url;
    return () => {
      if (url) URL.revokeObjectURL(url);
    };
  }, [capturedMedia?.url]);

  useEffect(() => {
    const url = voiceClip?.url;
    return () => {
      if (url) URL.revokeObjectURL(url);
    };
  }, [voiceClip?.url]);

  const filteredClips = useMemo(() => {
    const q = clipSearch.trim().toLowerCase();
    if (!q) return clips;
    return clips.filter((c) => c.text.toLowerCase().includes(q));
  }, [clips, clipSearch]);

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-[960px] space-y-6 px-6 py-7">
        {/* Header & Segmented Tabs */}
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div>
            <h1
              className="text-[20px] font-semibold tracking-[-0.022em]"
              style={{ color: 'var(--text-primary)' }}
            >
              Capture & Device Tools
            </h1>
            <p className="mt-1 text-[13px]" style={{ color: 'var(--text-muted)' }}>
              Direct local camera, microphone, GPS, clipboard, notifications, and screen wake lock.
            </p>
          </div>
          <SegmentedControl<CaptureTab>
            ariaLabel="Capture tool tab"
            value={activeTab}
            onChange={setActiveTab}
            options={[
              { value: 'camera', label: 'Camera' },
              { value: 'voice', label: 'Voice' },
              { value: 'location', label: 'Location' },
              { value: 'utilities', label: 'Utilities' },
            ]}
          />
        </div>

        {/* CAMERA TAB */}
        {activeTab === 'camera' && (
          <SectionCard
            title="Camera Capture"
            description="Snap high-resolution photos or record video locally and save straight to encrypted Drive or Docs."
          >
            <div className="space-y-4 p-5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <SegmentedControl<'photo' | 'video'>
                  ariaLabel="Camera mode"
                  value={cameraMode}
                  onChange={(m) => {
                    setCameraMode(m);
                    if (cameraActive) stopCamera();
                  }}
                  options={[
                    { value: 'photo', label: 'Photo' },
                    { value: 'video', label: 'Video' },
                  ]}
                />

                <div className="flex flex-wrap items-center gap-2">
                  {videoDevices.length > 1 && (
                    <select
                      value={selectedDeviceId}
                      onChange={(e) => {
                        setSelectedDeviceId(e.target.value);
                        if (cameraActive) void startCamera(e.target.value);
                      }}
                      className="h-[30px] rounded-[6px] border px-2.5 text-xs outline-none"
                      style={{
                        borderColor: 'var(--border-hairline)',
                        backgroundColor: 'var(--bg-input)',
                        color: 'var(--text-primary)',
                      }}
                    >
                      {videoDevices.map((d, idx) => (
                        <option key={d.deviceId || idx} value={d.deviceId}>
                          {d.label || `Camera ${idx + 1}`}
                        </option>
                      ))}
                    </select>
                  )}

                  {!cameraActive ? (
                    <Button variant="primary" size="sm" onClick={() => void startCamera(selectedDeviceId || undefined)}>
                      {cameraMode === 'photo' ? (
                        <Camera className="h-3.5 w-3.5" strokeWidth={1.5} />
                      ) : (
                        <Video className="h-3.5 w-3.5" strokeWidth={1.5} />
                      )}
                      Enable Camera
                    </Button>
                  ) : (
                    <>
                      {cameraMode === 'photo' ? (
                        <Button variant="accent" size="sm" onClick={takePhoto}>
                          <Camera className="h-3.5 w-3.5" strokeWidth={1.5} />
                          Take Photo
                        </Button>
                      ) : (
                        <Button
                          variant={recordingVideo ? 'danger' : 'accent'}
                          size="sm"
                          onClick={toggleVideoRecording}
                        >
                          {recordingVideo ? (
                            <Square className="h-3.5 w-3.5" strokeWidth={1.5} />
                          ) : (
                            <Video className="h-3.5 w-3.5" strokeWidth={1.5} />
                          )}
                          {recordingVideo ? `Stop · ${formatDuration(videoElapsedMs)}` : 'Record Video'}
                        </Button>
                      )}
                      <Button variant="secondary" size="sm" onClick={stopCamera}>
                        Stop Camera
                      </Button>
                    </>
                  )}
                </div>
              </div>

              {cameraError && (
                <p className="text-xs" style={{ color: 'var(--semantic-err)' }}>
                  {cameraError}
                </p>
              )}

              <div
                className="relative flex aspect-video w-full items-center justify-center overflow-hidden rounded-[8px] border"
                style={{
                  borderColor: 'var(--border-hairline)',
                  backgroundColor: 'var(--bg-rail)',
                }}
              >
                <video
                  ref={videoRef}
                  muted
                  playsInline
                  className={`h-full w-full object-cover ${cameraActive ? 'block' : 'hidden'}`}
                />
                {!cameraActive && (
                  <p className="text-xs" style={{ color: 'var(--text-faint)' }}>
                    Camera preview is off. Click Enable Camera to request local access.
                  </p>
                )}
              </div>

              {capturedMedia && (
                <div
                  className="space-y-3 border-t pt-4"
                  style={{ borderColor: 'var(--border-hairline)' }}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-mono-tabular text-xs" style={{ color: 'var(--text-secondary)' }}>
                      {capturedMedia.name} · {formatBytes(capturedMedia.blob.size)}
                    </span>
                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        variant="accent"
                        size="xs"
                        disabled={savingMedia}
                        onClick={() => void handleSaveCapturedMedia(false)}
                      >
                        <HardDrive className="h-3 w-3" strokeWidth={1.5} />
                        Save to Drive
                      </Button>
                      <Button
                        variant="secondary"
                        size="xs"
                        disabled={savingMedia}
                        onClick={() => void handleSaveCapturedMedia(true)}
                      >
                        <FilePlus2 className="h-3 w-3" strokeWidth={1.5} />
                        Save & Open Doc
                      </Button>
                      <a
                        href={capturedMedia.url}
                        download={capturedMedia.name}
                        className="inline-flex h-[26px] items-center gap-1.5 rounded-[6px] border px-2.5 text-[11.5px] font-medium transition-colors hover:bg-[var(--bg-hover)]"
                        style={{
                          borderColor: 'var(--border-hairline)',
                          color: 'var(--text-secondary)',
                        }}
                      >
                        <Download className="h-3 w-3" strokeWidth={1.5} />
                        Download
                      </a>
                      <IconButton
                        size="xs"
                        aria-label="Discard capture"
                        onClick={() => setCapturedMedia(null)}
                      >
                        <Trash2 className="h-3.5 w-3.5" strokeWidth={1.5} />
                      </IconButton>
                    </div>
                  </div>
                  {capturedMedia.kind === 'photo' ? (
                    <img
                      src={capturedMedia.url}
                      alt="Captured snapshot preview"
                      className="max-h-[340px] w-full rounded-[6px] object-contain"
                      style={{ backgroundColor: 'var(--bg-rail)' }}
                    />
                  ) : (
                    <video
                      src={capturedMedia.url}
                      controls
                      className="max-h-[340px] w-full rounded-[6px]"
                      style={{ backgroundColor: 'var(--bg-rail)' }}
                    />
                  )}
                </div>
              )}
            </div>
          </SectionCard>
        )}

        {/* VOICE MEMO TAB */}
        {activeTab === 'voice' && (
          <SectionCard
            title="Voice Memo Recorder"
            description="Capture audio locally with a live Web Audio waveform and save encrypted recordings into Drive or Docs."
          >
            <div className="space-y-4 p-5">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <span
                  className="font-mono-tabular text-[24px] font-semibold tracking-[-0.02em]"
                  style={{ color: 'var(--text-primary)' }}
                >
                  {formatDuration(voiceElapsedMs)}
                </span>

                <div className="flex items-center gap-2">
                  {voiceStatus === 'idle' ? (
                    <Button variant="primary" size="sm" onClick={() => void startVoiceRecording()}>
                      <Mic className="h-3.5 w-3.5" strokeWidth={1.5} />
                      Start Recording
                    </Button>
                  ) : (
                    <>
                      <Button variant="secondary" size="sm" onClick={togglePauseVoice}>
                        {voiceStatus === 'paused' ? (
                          <Play className="h-3.5 w-3.5" strokeWidth={1.5} />
                        ) : (
                          <Pause className="h-3.5 w-3.5" strokeWidth={1.5} />
                        )}
                        {voiceStatus === 'paused' ? 'Resume' : 'Pause'}
                      </Button>
                      <Button variant="danger" size="sm" onClick={stopVoiceRecording}>
                        <Square className="h-3.5 w-3.5" strokeWidth={1.5} />
                        Stop
                      </Button>
                    </>
                  )}
                </div>
              </div>

              {voiceError && (
                <p className="text-xs" style={{ color: 'var(--semantic-err)' }}>
                  {voiceError}
                </p>
              )}

              <div
                className="overflow-hidden rounded-[8px] border p-2"
                style={{
                  borderColor: 'var(--border-hairline)',
                  backgroundColor: 'var(--bg-rail)',
                }}
              >
                <canvas
                  ref={waveCanvasRef}
                  width={840}
                  height={110}
                  className="h-[110px] w-full"
                />
              </div>

              {voiceClip && (
                <div
                  className="space-y-3 border-t pt-4"
                  style={{ borderColor: 'var(--border-hairline)' }}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-mono-tabular text-xs" style={{ color: 'var(--text-secondary)' }}>
                      {voiceClip.name} · {formatDuration(voiceClip.durationMs)} ·{' '}
                      {formatBytes(voiceClip.blob.size)}
                    </span>
                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        variant="accent"
                        size="xs"
                        disabled={savingVoice}
                        onClick={() => void handleSaveVoice(false)}
                      >
                        <HardDrive className="h-3 w-3" strokeWidth={1.5} />
                        Save to Drive
                      </Button>
                      <Button
                        variant="secondary"
                        size="xs"
                        disabled={savingVoice}
                        onClick={() => void handleSaveVoice(true)}
                      >
                        <FilePlus2 className="h-3 w-3" strokeWidth={1.5} />
                        Save & Open Doc
                      </Button>
                      <a
                        href={voiceClip.url}
                        download={voiceClip.name}
                        className="inline-flex h-[26px] items-center gap-1.5 rounded-[6px] border px-2.5 text-[11.5px] font-medium transition-colors hover:bg-[var(--bg-hover)]"
                        style={{
                          borderColor: 'var(--border-hairline)',
                          color: 'var(--text-secondary)',
                        }}
                      >
                        <Download className="h-3 w-3" strokeWidth={1.5} />
                        Download
                      </a>
                      <IconButton
                        size="xs"
                        aria-label="Discard memo"
                        onClick={() => setVoiceClip(null)}
                      >
                        <Trash2 className="h-3.5 w-3.5" strokeWidth={1.5} />
                      </IconButton>
                    </div>
                  </div>
                  <audio src={voiceClip.url} controls className="w-full" />
                </div>
              )}
            </div>
          </SectionCard>
        )}

        {/* GPS LOCATION TAB */}
        {activeTab === 'location' && (
          <SectionCard
            title="GPS Location Snapshot"
            description="Read device coordinates strictly on-device with zero external map calls or tracking requests."
          >
            <div className="space-y-4 p-5">
              <div className="flex flex-wrap items-center gap-2">
                <Button variant="primary" size="sm" disabled={geoBusy} onClick={handleGetLocationOnce}>
                  <MapPin className="h-3.5 w-3.5" strokeWidth={1.5} />
                  {geoBusy ? 'Locating…' : 'Capture Location'}
                </Button>
                <Button
                  variant={geoWatching ? 'accent' : 'secondary'}
                  size="sm"
                  onClick={toggleGeoWatch}
                >
                  <RefreshCw className="h-3.5 w-3.5" strokeWidth={1.5} />
                  {geoWatching ? 'Stop Live Tracking' : 'Start Live Tracking'}
                </Button>
              </div>

              {geoError && (
                <p className="text-xs" style={{ color: 'var(--semantic-err)' }}>
                  {geoError}
                </p>
              )}

              {geoSnapshot && (
                <div className="space-y-4">
                  <dl
                    className="grid grid-cols-2 gap-4 rounded-[8px] border p-4 sm:grid-cols-3"
                    style={{
                      borderColor: 'var(--border-hairline)',
                      backgroundColor: 'var(--bg-rail)',
                    }}
                  >
                    <div>
                      <dt className="text-[11px]" style={{ color: 'var(--text-faint)' }}>
                        Latitude
                      </dt>
                      <dd className="font-mono-tabular mt-0.5 text-[13px] font-medium">
                        {geoSnapshot.latitude.toFixed(6)}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-[11px]" style={{ color: 'var(--text-faint)' }}>
                        Longitude
                      </dt>
                      <dd className="font-mono-tabular mt-0.5 text-[13px] font-medium">
                        {geoSnapshot.longitude.toFixed(6)}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-[11px]" style={{ color: 'var(--text-faint)' }}>
                        Accuracy
                      </dt>
                      <dd className="font-mono-tabular mt-0.5 text-[13px] font-medium">
                        ±{Math.round(geoSnapshot.accuracy)} m
                      </dd>
                    </div>
                    <div className="col-span-2 sm:col-span-3">
                      <dt className="text-[11px]" style={{ color: 'var(--text-faint)' }}>
                        DMS & Geo URI
                      </dt>
                      <dd className="font-mono-tabular mt-0.5 text-xs" style={{ color: 'var(--text-secondary)' }}>
                        {formatDms(geoSnapshot.latitude, true)}, {formatDms(geoSnapshot.longitude, false)} ·{' '}
                        {buildGeoUri(geoSnapshot)}
                      </dd>
                    </div>
                    {geoSnapshot.altitude !== null && (
                      <div>
                        <dt className="text-[11px]" style={{ color: 'var(--text-faint)' }}>
                          Altitude
                        </dt>
                        <dd className="font-mono-tabular mt-0.5 text-xs">
                          {geoSnapshot.altitude.toFixed(1)} m
                        </dd>
                      </div>
                    )}
                    {geoSnapshot.speed !== null && Number.isFinite(geoSnapshot.speed) && (
                      <div>
                        <dt className="text-[11px]" style={{ color: 'var(--text-faint)' }}>
                          Speed
                        </dt>
                        <dd className="font-mono-tabular mt-0.5 text-xs">
                          {(geoSnapshot.speed * 3.6).toFixed(1)} km/h
                        </dd>
                      </div>
                    )}
                  </dl>

                  <div className="flex flex-wrap items-center gap-2">
                    <Input
                      value={geoLabel}
                      onChange={(e) => setGeoLabel(e.target.value)}
                      placeholder="Optional label (e.g. Site visit, Studio)"
                      className="min-w-[200px] flex-1"
                    />
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => {
                        const uri = buildGeoUri(geoSnapshot);
                        void copySensitiveText(uri, prefs.clipboardClearSeconds ?? 30);
                        void addClipboardHistoryEntry(uri, 'gps', prefs.clipboardHistoryLimit ?? 40);
                        setCopiedGeo(true);
                        onNotify('Copied geo URI.', 'ok');
                        window.setTimeout(() => setCopiedGeo(false), 1500);
                      }}
                    >
                      {copiedGeo ? (
                        <Check className="h-3.5 w-3.5" strokeWidth={1.5} />
                      ) : (
                        <Copy className="h-3.5 w-3.5" strokeWidth={1.5} />
                      )}
                      Copy URI
                    </Button>
                    <Button
                      variant="accent"
                      size="sm"
                      onClick={() => void handleSaveLocationCard(false)}
                    >
                      <HardDrive className="h-3.5 w-3.5" strokeWidth={1.5} />
                      Save Card to Drive
                    </Button>
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => void handleSaveLocationCard(true)}
                    >
                      <FilePlus2 className="h-3.5 w-3.5" strokeWidth={1.5} />
                      Save & Open Doc
                    </Button>
                  </div>
                </div>
              )}
            </div>
          </SectionCard>
        )}

        {/* UTILITIES TAB */}
        {activeTab === 'utilities' && (
          <div className="space-y-6">
            <SectionCard
              title="Notifications & Screen Wake Lock"
              description="Manage desktop alert permissions and keep the screen awake during long transfers or recordings."
            >
              <SettingRow
                label="Desktop notifications"
                description={`Browser status: ${notifPerm}`}
              >
                <div className="flex items-center gap-2">
                  {notifPerm !== 'granted' ? (
                    <Button
                      variant="secondary"
                      size="xs"
                      disabled={notifPerm === 'unsupported'}
                      onClick={() => void handleRequestNotificationPerm()}
                    >
                      <Bell className="h-3 w-3" strokeWidth={1.5} />
                      Enable
                    </Button>
                  ) : (
                    <>
                      <Button
                        variant="secondary"
                        size="xs"
                        onClick={() => {
                          const ok = sendDesktopNotification(
                            'nWokspace Alert Test',
                            'Local notifications are active.'
                          );
                          onNotify(ok ? 'Sent test notification.' : 'Blocked by browser.', ok ? 'ok' : 'warn');
                        }}
                      >
                        Send Test
                      </Button>
                      <Button
                        variant={prefs.notificationsEnabled ? 'accent' : 'secondary'}
                        size="xs"
                        onClick={() =>
                          onUpdatePrefs({ notificationsEnabled: !prefs.notificationsEnabled })
                        }
                      >
                        {prefs.notificationsEnabled ? 'Enabled' : 'Muted'}
                      </Button>
                    </>
                  )}
                </div>
              </SettingRow>

              <SettingRow
                label="Screen Wake Lock"
                description="Prevent display sleep while active; automatically released when leaving Capture."
              >
                <Button
                  variant={wakeActive ? 'accent' : 'secondary'}
                  size="xs"
                  onClick={() => void toggleWakeLock()}
                >
                  <Sun className="h-3 w-3" strokeWidth={1.5} />
                  {wakeActive ? 'Active · Release' : 'Keep Screen Awake'}
                </Button>
              </SettingRow>
            </SectionCard>

            <SectionCard
              title="Local Clipboard History"
              description="Save snippets locally in IndexedDB with pinning, instant search, and auto-clear copy support."
            >
              <div className="space-y-4 p-5">
                <div className="flex flex-wrap items-center gap-2">
                  <Button variant="primary" size="sm" onClick={() => void handleReadClipboard()}>
                    <Clipboard className="h-3.5 w-3.5" strokeWidth={1.5} />
                    Read Clipboard
                  </Button>
                  <div className="relative flex-1 min-w-[180px]">
                    <Search
                      className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2"
                      strokeWidth={1.5}
                      style={{ color: 'var(--text-faint)' }}
                    />
                    <Input
                      value={clipSearch}
                      onChange={(e) => setClipSearch(e.target.value)}
                      placeholder="Search clips…"
                      className="pl-8"
                    />
                  </div>
                  {clips.some((c) => !c.pinned) && (
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={async () => {
                        const unpinnedIds = clips.filter((c) => !c.pinned).map((c) => c.id);
                        await db.clipboardHistory.bulkDelete(unpinnedIds);
                        await loadClips();
                        onNotify('Cleared unpinned clipboard entries.', 'neutral');
                      }}
                    >
                      Clear unpinned
                    </Button>
                  )}
                </div>

                <div className="flex items-start gap-2">
                  <Textarea
                    value={manualClip}
                    onChange={(e) => setManualClip(e.target.value)}
                    rows={2}
                    placeholder="Or paste text manually to store in local clipboard history…"
                    className="flex-1"
                  />
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={!manualClip.trim()}
                    onClick={() => void handleAddManualClip()}
                  >
                    Save
                  </Button>
                </div>

                {filteredClips.length === 0 ? (
                  <p className="py-4 text-center text-xs" style={{ color: 'var(--text-faint)' }}>
                    No saved clips yet.
                  </p>
                ) : (
                  <div
                    className="divide-y rounded-[8px] border"
                    style={{
                      borderColor: 'var(--border-hairline)',
                      backgroundColor: 'var(--bg-canvas)',
                    }}
                  >
                    {filteredClips.map((clip) => (
                      <div
                        key={clip.id}
                        className="flex items-start justify-between gap-3 px-3.5 py-2.5"
                        style={{ borderColor: 'var(--border-hairline)' }}
                      >
                        <div className="min-w-0 flex-1">
                          <p
                            className="line-clamp-2 whitespace-pre-wrap break-words font-mono-tabular text-xs"
                            style={{ color: 'var(--text-primary)' }}
                          >
                            {clip.text}
                          </p>
                          <p className="mt-1 text-[11px]" style={{ color: 'var(--text-faint)' }}>
                            {clip.source} · {formatRelativeTime(clip.createdAt)}
                          </p>
                        </div>
                        <div className="flex shrink-0 items-center gap-1">
                          <IconButton
                            size="xs"
                            active={clip.pinned}
                            aria-label={clip.pinned ? 'Unpin clip' : 'Pin clip'}
                            onClick={async () => {
                              await db.clipboardHistory.update(clip.id, { pinned: !clip.pinned });
                              await loadClips();
                            }}
                          >
                            <Pin className="h-3 w-3" strokeWidth={1.5} />
                          </IconButton>
                          <IconButton
                            size="xs"
                            aria-label="Copy clip"
                            onClick={() => {
                              void copySensitiveText(clip.text, prefs.clipboardClearSeconds ?? 30);
                              onNotify('Copied clip.', 'ok');
                            }}
                          >
                            <Copy className="h-3 w-3" strokeWidth={1.5} />
                          </IconButton>
                          <IconButton
                            size="xs"
                            aria-label="Delete clip"
                            onClick={async () => {
                              await db.clipboardHistory.delete(clip.id);
                              await loadClips();
                            }}
                          >
                            <Trash2 className="h-3 w-3" strokeWidth={1.5} />
                          </IconButton>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </SectionCard>
          </div>
        )}
      </div>
    </div>
  );
};
