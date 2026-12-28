import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Copy,
  MessageSquare,
  Mic,
  MicOff,
  MonitorUp,
  PhoneCall,
  PhoneOff,
  Send,
  Users,
  Video,
  VideoOff,
} from 'lucide-react';
import { StatusMark } from '../../components/ui/marks';
import { AdaptiveInspector, Button, EmptyState, Input } from '../../components/ui/primitives';
import { recordActivity } from '../../core/activityLog';
import { randomId } from '../../core/crypto';
import type { HarnessPrefs, VaultRecord } from '../../core/types';

interface TalkModuleProps {
  vault: VaultRecord | null;
  prefs: HarnessPrefs;
  onBreadcrumbChange: (label: string) => void;
  onNotify: (msg: string, tone?: 'neutral' | 'ok' | 'warn' | 'err') => void;
}

interface RemoteParticipant {
  peerId: string;
  stream: MediaStream | null;
  connected: boolean;
}

interface TalkChatLine {
  id: string;
  sender: string;
  text: string;
  ts: number;
}

function buildTalkWsUrl(prefs: HarnessPrefs): string {
  const configured = prefs.byoServer?.enabled && prefs.byoServer.baseUrl
    ? prefs.byoServer.baseUrl.trim()
    : window.location.origin;
  try {
    const u = new URL(configured);
    u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
    u.pathname = '/v1/ws';
    u.search = '';
    u.hash = '';
    return u.toString();
  } catch {
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${proto}//${window.location.host}/v1/ws`;
  }
}

function sanitizeRoomId(raw: string): string {
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9._-]/g, '-').slice(0, 64);
  return cleaned.length >= 2 ? cleaned : 'afno-huddle-main';
}

export const TalkModule: React.FC<TalkModuleProps> = ({
  vault,
  prefs,
  onBreadcrumbChange,
  onNotify,
}) => {
  const [roomId, setRoomId] = useState('afno-huddle-main');
  const [joined, setJoined] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [micEnabled, setMicEnabled] = useState(true);
  const [camEnabled, setCamEnabled] = useState(false);
  const [sharingScreen, setSharingScreen] = useState(false);
  const [remotePeers, setRemotePeers] = useState<RemoteParticipant[]>([]);
  const [chatInput, setChatInput] = useState('');
  const [chatLines, setChatLines] = useState<TalkChatLine[]>([]);
  const [chatOpen, setChatOpen] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.innerWidth >= 1024 : true
  );

  const wsRef = useRef<WebSocket | null>(null);
  const localPeerIdRef = useRef(`talk-${randomId(6)}`);
  const localStreamRef = useRef<MediaStream | null>(null);
  const screenStreamRef = useRef<MediaStream | null>(null);
  const localVideoRef = useRef<HTMLVideoElement | null>(null);
  const pcsRef = useRef<Map<string, RTCPeerConnection>>(new Map());

  useEffect(() => {
    onBreadcrumbChange(joined ? roomId : 'Afno Talk');
  }, [joined, roomId, onBreadcrumbChange]);

  const stopAllMediaAndPeers = useCallback(() => {
    for (const [, pc] of pcsRef.current) {
      try {
        pc.close();
      } catch {
        // Ignore close errors
      }
    }
    pcsRef.current.clear();
    if (wsRef.current) {
      try {
        wsRef.current.send(
          JSON.stringify({
            type: 'leave',
            roomId,
            peerId: localPeerIdRef.current,
          })
        );
        wsRef.current.close();
      } catch {
        // Ignore WS close errors
      }
      wsRef.current = null;
    }
    localStreamRef.current?.getTracks().forEach((t) => t.stop());
    localStreamRef.current = null;
    screenStreamRef.current?.getTracks().forEach((t) => t.stop());
    screenStreamRef.current = null;
    if (localVideoRef.current) {
      localVideoRef.current.srcObject = null;
    }
    setRemotePeers([]);
    setSharingScreen(false);
    setJoined(false);
    setConnecting(false);
  }, [roomId]);

  useEffect(() => {
    return () => {
      stopAllMediaAndPeers();
    };
  }, [stopAllMediaAndPeers]);

  const createPeerConnection = useCallback(
    (targetPeerId: string, initiator: boolean) => {
      const existing = pcsRef.current.get(targetPeerId);
      if (existing) return existing;

      const pc = new RTCPeerConnection({
        iceServers: [{ urls: 'stun:stun.l.google.com:19302' }],
      });
      pcsRef.current.set(targetPeerId, pc);

      const local = localStreamRef.current;
      if (local) {
        for (const track of local.getTracks()) {
          pc.addTrack(track, local);
        }
      }

      pc.onicecandidate = (ev) => {
        if (ev.candidate && wsRef.current?.readyState === WebSocket.OPEN) {
          wsRef.current.send(
            JSON.stringify({
              type: 'talk-signal',
              roomId,
              peerId: localPeerIdRef.current,
              targetPeerId,
              signal: { kind: 'ice', candidate: ev.candidate },
            })
          );
        }
      };

      pc.ontrack = (ev) => {
        const stream = ev.streams[0] ?? null;
        setRemotePeers((prev) => {
          const exists = prev.some((p) => p.peerId === targetPeerId);
          if (exists) {
            return prev.map((p) => (p.peerId === targetPeerId ? { ...p, stream, connected: true } : p));
          }
          return [...prev, { peerId: targetPeerId, stream, connected: true }];
        });
      };

      pc.onconnectionstatechange = () => {
        if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
          pcsRef.current.delete(targetPeerId);
          setRemotePeers((prev) => prev.filter((p) => p.peerId !== targetPeerId));
        }
      };

      setRemotePeers((prev) =>
        prev.some((p) => p.peerId === targetPeerId)
          ? prev
          : [...prev, { peerId: targetPeerId, stream: null, connected: false }]
      );

      if (initiator) {
        void pc
          .createOffer()
          .then((offer) => pc.setLocalDescription(offer).then(() => offer))
          .then((offer) => {
            wsRef.current?.send(
              JSON.stringify({
                type: 'talk-signal',
                roomId,
                peerId: localPeerIdRef.current,
                targetPeerId,
                signal: { kind: 'offer', sdp: offer },
              })
            );
          })
          .catch(() => {
            // Peer disconnected before offer completed
          });
      }

      return pc;
    },
    [roomId]
  );

  const handleJoinRoom = async () => {
    const cleanRoom = sanitizeRoomId(roomId);
    setRoomId(cleanRoom);
    setConnecting(true);

    // Attempt local audio/video capture; degrade gracefully to chat/listen-only if unavailable
    try {
      if (navigator.mediaDevices?.getUserMedia) {
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: micEnabled,
          video: camEnabled,
        });
        localStreamRef.current = stream;
        if (localVideoRef.current) {
          localVideoRef.current.srcObject = stream;
        }
      }
    } catch {
      onNotify('Camera/mic access unavailable — joining room in listen & chat mode.', 'warn');
    }

    const wsUrl = buildTalkWsUrl(prefs);
    const ws = new WebSocket(wsUrl);
    wsRef.current = ws;

    ws.onopen = () => {
      const token = prefs.byoServer?.apiToken?.trim();
      if (token) {
        ws.send(JSON.stringify({ type: 'auth', token }));
      }
      setConnecting(false);
      setJoined(true);
      ws.send(
        JSON.stringify({
          type: 'join',
          roomId: cleanRoom,
          peerId: localPeerIdRef.current,
          handle: vault?.handle || 'Guest',
        })
      );
      void recordActivity({
        actorHandle: vault?.handle,
        action: 'talk:join',
        targetKind: 'talk',
        targetTitle: cleanRoom,
      });
      onNotify(`Joined Afno Talk room "${cleanRoom}".`, 'ok');
    };

    ws.onerror = () => {
      setConnecting(false);
      onNotify('Could not reach WebSocket signaling relay at /v1/ws.', 'err');
      stopAllMediaAndPeers();
    };

    ws.onmessage = async (event) => {
      try {
        const msg = JSON.parse(String(event.data)) as {
          type?: string;
          peerId?: string;
          fromPeerId?: string;
          peers?: Array<string | { peerId?: string; handle?: string }>;
          signal?: {
            kind?: string;
            sdp?: RTCSessionDescriptionInit;
            candidate?: RTCIceCandidateInit;
            text?: string;
            sender?: string;
          };
        };

        if (msg.type === 'peers' && Array.isArray(msg.peers)) {
          for (const entry of msg.peers) {
            const pid = typeof entry === 'string' ? entry : entry?.peerId;
            if (pid && pid !== localPeerIdRef.current) {
              createPeerConnection(pid, true);
            }
          }
          return;
        }

        const senderPeerId = msg.fromPeerId || msg.peerId;
        if (msg.type === 'talk-signal' && senderPeerId && senderPeerId !== localPeerIdRef.current && msg.signal) {
          if (msg.signal.kind === 'chat' && typeof msg.signal.text === 'string' && msg.signal.text.trim()) {
            const cleanText = msg.signal.text.slice(0, 1000);
            setChatLines((prev) => [
              ...prev.slice(-80),
              {
                id: `${Date.now()}-${randomId(3)}`,
                sender: (msg.signal?.sender || senderPeerId).slice(0, 80),
                text: cleanText,
                ts: Date.now(),
              },
            ]);
            return;
          }

          if (msg.signal.kind === 'offer' && msg.signal.sdp) {
            const pc = createPeerConnection(senderPeerId, false);
            await pc.setRemoteDescription(new RTCSessionDescription(msg.signal.sdp));
            const answer = await pc.createAnswer();
            await pc.setLocalDescription(answer);
            ws.send(
              JSON.stringify({
                type: 'talk-signal',
                roomId: cleanRoom,
                peerId: localPeerIdRef.current,
                targetPeerId: senderPeerId,
                signal: { kind: 'answer', sdp: answer },
              })
            );
          } else if (msg.signal.kind === 'answer' && msg.signal.sdp) {
            const pc = pcsRef.current.get(senderPeerId);
            if (pc) {
              await pc.setRemoteDescription(new RTCSessionDescription(msg.signal.sdp));
            }
          } else if (msg.signal.kind === 'ice' && msg.signal.candidate) {
            const pc = pcsRef.current.get(senderPeerId);
            if (pc) {
              await pc.addIceCandidate(new RTCIceCandidate(msg.signal.candidate));
            }
          }
        }
      } catch {
        // Ignore malformed signaling packets
      }
    };
  };

  const handleToggleMic = async () => {
    const next = !micEnabled;
    setMicEnabled(next);
    const tracks = localStreamRef.current?.getAudioTracks() ?? [];
    for (const t of tracks) t.enabled = next;
  };

  const handleToggleCam = async () => {
    const next = !camEnabled;
    setCamEnabled(next);
    if (!joined) return;
    if (next && (localStreamRef.current?.getVideoTracks().length ?? 0) === 0) {
      try {
        const camStream = await navigator.mediaDevices.getUserMedia({ video: true });
        const track = camStream.getVideoTracks()[0];
        if (track) {
          if (!localStreamRef.current) {
            localStreamRef.current = new MediaStream([track]);
          } else {
            localStreamRef.current.addTrack(track);
          }
          if (localVideoRef.current) localVideoRef.current.srcObject = localStreamRef.current;
          for (const [, pc] of pcsRef.current) {
            pc.addTrack(track, localStreamRef.current);
          }
        }
      } catch {
        setCamEnabled(false);
        onNotify('Camera permission denied or unavailable.', 'warn');
      }
    } else {
      for (const t of localStreamRef.current?.getVideoTracks() ?? []) {
        t.enabled = next;
      }
    }
  };

  const handleToggleScreenShare = async () => {
    if (!joined) return;
    if (sharingScreen) {
      screenStreamRef.current?.getTracks().forEach((t) => t.stop());
      screenStreamRef.current = null;
      setSharingScreen(false);
      return;
    }
    try {
      const display = await navigator.mediaDevices.getDisplayMedia({ video: true });
      screenStreamRef.current = display;
      setSharingScreen(true);
      const track = display.getVideoTracks()[0];
      if (track) {
        for (const [, pc] of pcsRef.current) {
          pc.addTrack(track, display);
        }
        track.onended = () => {
          setSharingScreen(false);
        };
      }
    } catch {
      onNotify('Screen sharing cancelled.', 'neutral');
    }
  };

  const handleSendChat = (e: React.FormEvent) => {
    e.preventDefault();
    const text = chatInput.trim();
    if (!text || !wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) return;
    const sender = vault?.handle || localPeerIdRef.current;
    wsRef.current.send(
      JSON.stringify({
        type: 'talk-signal',
        roomId,
        peerId: localPeerIdRef.current,
        signal: { kind: 'chat', text, sender },
      })
    );
    setChatLines((prev) => [
      ...prev.slice(-80),
      { id: `${Date.now()}`, sender: `${sender} (you)`, text, ts: Date.now() },
    ]);
    setChatInput('');
  };

  return (
    <div className="flex h-full w-full flex-col overflow-hidden">
      {/* Top Room Header */}
      <div
        className="flex flex-wrap items-center justify-between gap-2.5 border-b px-3.5 py-2.5 sm:px-5 sm:py-3"
        style={{ borderColor: 'var(--border-hairline)', backgroundColor: 'var(--bg-rail)' }}
      >
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
          <Video className="h-4 w-4 shrink-0" strokeWidth={1.5} style={{ color: 'var(--accent)' }} />
          <Input
            mono
            value={roomId}
            disabled={joined}
            onChange={(e) => setRoomId(e.target.value)}
            placeholder="Room ID (e.g. afno-standup)"
            className="h-[32px] min-w-0 flex-1 text-xs sm:w-[220px] sm:flex-initial"
          />
          <Button
            variant="secondary"
            size="xs"
            onClick={() => {
              void navigator.clipboard.writeText(roomId);
              onNotify(`Copied Talk room code "${roomId}".`, 'ok');
            }}
          >
            <Copy className="h-3 w-3" strokeWidth={1.5} />
            <span className="hidden sm:inline">Copy Room</span>
          </Button>
          <span className="inline-flex items-center gap-1.5 text-xs" style={{ color: 'var(--text-muted)' }}>
            <StatusMark variant={joined ? 'connected' : 'queued'} size={12} />
            {joined ? `Live · ${remotePeers.length + 1}` : 'Ready'}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
          <Button variant="secondary" size="xs" onClick={() => void handleToggleMic()}>
            {micEnabled ? <Mic className="h-3.5 w-3.5" strokeWidth={1.5} /> : <MicOff className="h-3.5 w-3.5" strokeWidth={1.5} />}
            {micEnabled ? 'Mic' : 'Muted'}
          </Button>
          <Button variant="secondary" size="xs" onClick={() => void handleToggleCam()}>
            {camEnabled ? <Video className="h-3.5 w-3.5" strokeWidth={1.5} /> : <VideoOff className="h-3.5 w-3.5" strokeWidth={1.5} />}
            {camEnabled ? 'Cam' : 'Off'}
          </Button>
          <Button variant="secondary" size="xs" onClick={() => setChatOpen((v) => !v)}>
            <MessageSquare className="h-3.5 w-3.5" strokeWidth={1.5} />
            Chat{chatLines.length > 0 ? ` (${chatLines.length})` : ''}
          </Button>
          {joined && (
            <Button variant="secondary" size="xs" onClick={() => void handleToggleScreenShare()}>
              <MonitorUp className="h-3.5 w-3.5" strokeWidth={1.5} />
              <span className="hidden sm:inline">{sharingScreen ? 'Stop Share' : 'Share Screen'}</span>
            </Button>
          )}
          {joined ? (
            <Button variant="danger" size="sm" onClick={stopAllMediaAndPeers}>
              <PhoneOff className="h-3.5 w-3.5" strokeWidth={1.5} />
              Leave
            </Button>
          ) : (
            <Button variant="primary" size="sm" disabled={connecting} onClick={() => void handleJoinRoom()}>
              <PhoneCall className="h-3.5 w-3.5" strokeWidth={1.5} />
              {connecting ? 'Connecting…' : 'Join'}
            </Button>
          )}
        </div>
      </div>

      {/* Main Stage + Ephemeral Chat */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        <div className="flex-1 overflow-y-auto p-6">
          {!joined ? (
            <div className="flex h-full items-center justify-center">
              <EmptyState
                icon={<Users className="h-5 w-5" strokeWidth={1.5} />}
                title="Afno Talk (Encrypted WebRTC)"
                description="Peer-to-peer DTLS/SRTP audio, video, and screen sharing signaled directly through your Express /v1/ws relay. Join the same room code from another tab or device to connect."
                action={
                  <Button variant="primary" onClick={() => void handleJoinRoom()}>
                    <PhoneCall className="h-3.5 w-3.5" strokeWidth={1.5} />
                    Join Room &ldquo;{roomId}&rdquo;
                  </Button>
                }
              />
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
              {/* Local Preview Tile */}
              <div
                className="relative flex aspect-video items-center justify-center overflow-hidden rounded-[8px] border"
                style={{ borderColor: 'var(--border-hairline)', backgroundColor: 'var(--bg-rail)' }}
              >
                <video
                  ref={localVideoRef}
                  autoPlay
                  muted
                  playsInline
                  className="h-full w-full object-cover"
                />
                <div
                  className="absolute bottom-2 left-2 rounded-[4px] px-2 py-0.5 font-mono-tabular text-[11px]"
                  style={{ backgroundColor: 'rgba(0,0,0,0.65)', color: '#fff' }}
                >
                  {vault?.handle || 'You'} · {micEnabled ? 'Mic' : 'Muted'}
                </div>
              </div>

              {/* Remote Participants */}
              {remotePeers.map((peer) => (
                <RemoteVideoTile key={peer.peerId} peer={peer} />
              ))}
            </div>
          )}
        </div>

        {/* Ephemeral Room Chat (Docked lg+ · Slide-over drawer <1024px) */}
        <AdaptiveInspector
          open={chatOpen}
          onClose={() => setChatOpen(false)}
          title="Room Chat (ephemeral)"
          widthClass="w-[280px]"
        >
          <div className="flex h-full flex-col">
            <div
              className="hidden border-b px-4 py-2.5 text-[12px] font-semibold lg:block"
              style={{ borderColor: 'var(--border-hairline)' }}
            >
              Room Chat (ephemeral)
            </div>
            <div className="flex-1 space-y-2 overflow-y-auto p-3 text-xs">
              {chatLines.length === 0 ? (
                <p className="py-6 text-center text-[11px]" style={{ color: 'var(--text-faint)' }}>
                  {joined ? 'Messages sent here exist only in RAM during the call.' : 'Join the room to chat with peers.'}
                </p>
              ) : (
                chatLines.map((line) => (
                  <div
                    key={line.id}
                    className="rounded-[6px] border px-2.5 py-2"
                    style={{ borderColor: 'var(--border-hairline)', backgroundColor: 'var(--bg-canvas)' }}
                  >
                    <p className="font-mono-tabular text-[10.5px] font-medium" style={{ color: 'var(--accent)' }}>
                      {line.sender}
                    </p>
                    <p className="mt-0.5 text-[12px]" style={{ color: 'var(--text-primary)' }}>
                      {line.text}
                    </p>
                  </div>
                ))
              )}
            </div>
            <form
              onSubmit={handleSendChat}
              className="flex items-center gap-1.5 border-t p-2.5"
              style={{ borderColor: 'var(--border-hairline)' }}
            >
              <Input
                value={chatInput}
                disabled={!joined}
                onChange={(e) => setChatInput(e.target.value)}
                placeholder={joined ? 'Message room…' : 'Join room first…'}
                className="h-[32px] flex-1 text-xs"
              />
              <Button type="submit" variant="primary" size="xs" disabled={!joined || !chatInput.trim()}>
                <Send className="h-3 w-3" strokeWidth={1.5} />
              </Button>
            </form>
          </div>
        </AdaptiveInspector>
      </div>
    </div>
  );
};

const RemoteVideoTile: React.FC<{ peer: RemoteParticipant }> = ({ peer }) => {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  useEffect(() => {
    if (videoRef.current && peer.stream) {
      videoRef.current.srcObject = peer.stream;
    }
  }, [peer.stream]);

  return (
    <div
      className="relative flex aspect-video items-center justify-center overflow-hidden rounded-[8px] border"
      style={{ borderColor: 'var(--border-hairline)', backgroundColor: 'var(--bg-rail)' }}
    >
      {peer.stream ? (
        <video ref={videoRef} autoPlay playsInline className="h-full w-full object-cover" />
      ) : (
        <span className="font-mono-tabular text-xs" style={{ color: 'var(--text-muted)' }}>
          Connecting audio/video…
        </span>
      )}
      <div
        className="absolute bottom-2 left-2 rounded-[4px] px-2 py-0.5 font-mono-tabular text-[11px]"
        style={{ backgroundColor: 'rgba(0,0,0,0.65)', color: '#fff' }}
      >
        {peer.peerId}
      </div>
    </div>
  );
};
