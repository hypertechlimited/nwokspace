import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import jsQR from 'jsqr';
import QRCode from 'qrcode';
import {
  AlertTriangle,
  Camera,
  Check,
  Copy,
  CreditCard,
  Download,
  Eye,
  EyeOff,
  FileText,
  ImagePlus,
  KeyRound,
  Lock,
  Plus,
  QrCode,
  RefreshCw,
  Search,
  ShieldCheck,
  Star,
  Trash2,
  Upload,
  UserCheck,
  X,
} from 'lucide-react';
import { copySensitiveText } from '../../core/clipboard';
import { db, formatRelativeTime } from '../../core/db';
import { toSafeErrorMessage } from '../../core/safeError';
import { safeDbQuery, useMountedRef } from '../../core/safeAsync';
import { downloadTextFile } from '../../core/selfHost';
import { hasSessionDek } from '../../core/sessionDek';
import {
  BROWSER_EXTENSION_BRIDGE_SPEC,
  buildOtpAuthUri,
  cleanBase32Secret,
  computePasswordHealthAudit,
  createVaultItemId,
  decryptVaultSecret,
  encryptVaultSecret,
  estimatePasswordStrength,
  exportEncryptedAuthenticatorBundle,
  formatOtpCode,
  generateHotpCode,
  generateStrongPassword,
  generateTotpCode,
  importEncryptedAuthenticatorBundle,
  isValidBase32Secret,
  maskCardNumber,
  normalizeOriginHost,
  parseAutofillImport,
  parseOtpAuthUri,
  type AuthenticatorExportEntry,
  type DecryptedVaultItem,
  type OtpAlgorithm,
  type OtpType,
  type ParsedImportItem,
  type VaultSecretPayload,
} from '../../core/vaultAutofill';
import { filterByVault, getActiveMode, getActiveVaultId } from '../../core/vaultScope';
import type { VaultItemKind, VaultItemRecord, VaultRecord } from '../../core/types';
import {
  Button,
  EmptyState,
  FieldLabel,
  IconButton,
  Input,
  MetaLine,
  ModalFrame,
  SectionCard,
  SegmentedControl,
  Textarea,
} from '../../components/ui/primitives';

export type AutofillTab =
  | 'login'
  | 'authenticator'
  | 'card'
  | 'identity'
  | 'secure_note'
  | 'audit'
  | 'bridge';

interface VaultAutofillPanelProps {
  vault?: VaultRecord | null;
  initialTab?: AutofillTab;
  clearSeconds?: number;
  onNotify: (msg: string, tone?: 'neutral' | 'ok' | 'warn' | 'err') => void;
}

interface BarcodeDetectorLike {
  detect(source: ImageBitmapSource): Promise<Array<{ rawValue?: string }>>;
}

declare global {
  interface Window {
    BarcodeDetector?: new (opts?: { formats?: string[] }) => BarcodeDetectorLike;
  }
}

export const VaultAutofillPanel: React.FC<VaultAutofillPanelProps> = ({
  vault,
  initialTab = 'login',
  clearSeconds = 30,
  onNotify,
}) => {
  const activeMode = getActiveMode();
  const mountedRef = useMountedRef();

  const [tab, setTab] = useState<AutofillTab>(initialTab);
  const [records, setRecords] = useState<VaultItemRecord[]>([]);
  const [decryptedMap, setDecryptedMap] = useState<Record<string, VaultSecretPayload>>({});
  const [loading, setLoading] = useState(true);
  const [vaultSealed, setVaultSealed] = useState(false);
  const [search, setSearch] = useState('');
  const [revealedIds, setRevealedIds] = useState<Record<string, boolean>>({});
  const [totpNow, setTotpNow] = useState<number>(Date.now());
  const [totpCodes, setTotpCodes] = useState<
    Record<string, { code: string; remainingSec: number; period: number; algorithm: OtpAlgorithm; digits: number }>
  >({});
  const [hotpCodes, setHotpCodes] = useState<
    Record<string, { code: string; counter: number; algorithm: OtpAlgorithm; digits: number }>
  >({});
  const [copiedId, setCopiedId] = useState<string | null>(null);

  // Create / Edit modal state
  const [editorOpen, setEditorOpen] = useState(false);
  const [editing, setEditing] = useState<VaultItemRecord | null>(null);
  const [formKind, setFormKind] = useState<VaultItemKind>('login');
  const [formTitle, setFormTitle] = useState('');
  const [formOrigins, setFormOrigins] = useState('');
  const [formFavorite, setFormFavorite] = useState(false);
  const [formSecret, setFormSecret] = useState<VaultSecretPayload>({});
  const [otpInputRaw, setOtpInputRaw] = useState('');
  const [showGen, setShowGen] = useState(false);
  const [genMode, setGenMode] = useState<'random' | 'passphrase'>('random');
  const [genLen, setGenLen] = useState(18);
  const [genSymbols, setGenSymbols] = useState(true);

  // Camera & image QR scanner state
  const [scannerOpen, setScannerOpen] = useState(false);
  const [scannerError, setScannerError] = useState<string | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const scanRafRef = useRef<number | null>(null);
  const qrImageRef = useRef<HTMLInputElement | null>(null);

  // Per-token QR export confirmation modal
  const [qrExportTarget, setQrExportTarget] = useState<{ rec: VaultItemRecord; sec: VaultSecretPayload } | null>(null);
  const [qrExportConfirmed, setQrExportConfirmed] = useState(false);
  const [qrExportDataUrl, setQrExportDataUrl] = useState('');
  const [qrExportUri, setQrExportUri] = useState('');

  // Encrypted Authenticator migration export/import modal
  const [migrateOpen, setMigrateOpen] = useState(false);
  const [migrateMode, setMigrateMode] = useState<'export' | 'import'>('export');
  const [migratePassphrase, setMigratePassphrase] = useState('');
  const [migrateConfirmPass, setMigrateConfirmPass] = useState('');
  const [migrateWorking, setMigrateWorking] = useState(false);
  const [migrateFileName, setMigrateFileName] = useState('');
  const [migrateFileJson, setMigrateFileJson] = useState('');
  const [migratePreview, setMigratePreview] = useState<AuthenticatorExportEntry[] | null>(null);
  const migrateFileRef = useRef<HTMLInputElement | null>(null);

  // Bitwarden / CSV Import preview state
  const [importOpen, setImportOpen] = useState(false);
  const [importPreview, setImportPreview] = useState<{ format: string; items: ParsedImportItem[] } | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setTab(initialTab);
  }, [initialTab]);

  const wipeSensitiveUiState = useCallback(() => {
    setDecryptedMap({});
    setTotpCodes({});
    setHotpCodes({});
    setRevealedIds({});
    setFormSecret({});
    setOtpInputRaw('');
    setQrExportTarget(null);
    setQrExportConfirmed(false);
    setQrExportDataUrl('');
    setQrExportUri('');
    setMigratePassphrase('');
    setMigrateConfirmPass('');
    setMigratePreview(null);
    setMigrateFileJson('');
  }, []);

  const stopCameraScanner = useCallback(() => {
    if (scanRafRef.current !== null) {
      window.cancelAnimationFrame(scanRafRef.current);
      scanRafRef.current = null;
    }
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) {
        track.stop();
      }
      streamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
    setScannerOpen(false);
  }, []);

  useEffect(() => {
    const onVaultLocked = () => {
      setVaultSealed(true);
      stopCameraScanner();
      wipeSensitiveUiState();
    };
    window.addEventListener('afno:vault-locked', onVaultLocked);
    return () => {
      window.removeEventListener('afno:vault-locked', onVaultLocked);
    };
  }, [stopCameraScanner, wipeSensitiveUiState]);

  useEffect(() => () => stopCameraScanner(), [stopCameraScanner]);

  const loadItems = useCallback(async () => {
    setLoading(true);
    try {
      if (vault && !hasSessionDek()) {
        setVaultSealed(true);
        wipeSensitiveUiState();
        setRecords([]);
        return;
      }
      setVaultSealed(false);
      const rows = filterByVault(
        await safeDbQuery(() => db.vaultItems.orderBy('updatedAt').reverse().toArray(), [], 'vaultAutofill.load')
      );
      if (!mountedRef.current) return;
      setRecords(rows);
      const nextMap: Record<string, VaultSecretPayload> = {};
      for (const r of rows) {
        try {
          nextMap[r.id] = await decryptVaultSecret(r.encryptedPayloadB64, r.ivB64);
        } catch {
          nextMap[r.id] = {};
        }
      }
      if (!mountedRef.current) return;
      setDecryptedMap(nextMap);
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, [mountedRef, vault, wipeSensitiveUiState]);

  useEffect(() => {
    void loadItems();
  }, [loadItems]);

  const otpRecords = useMemo(
    () =>
      records
        .filter((r) => r.kind === 'totp' || r.hasTotp)
        .sort((a, b) => Number(Boolean(b.favorite)) - Number(Boolean(a.favorite)) || b.updatedAt - a.updatedAt),
    [records]
  );

  // Live 1s ticker for RFC 6238 TOTP countdown
  useEffect(() => {
    if (otpRecords.length === 0 || vaultSealed) return;
    const t = window.setInterval(() => setTotpNow(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [otpRecords.length, vaultSealed]);

  useEffect(() => {
    if (otpRecords.length === 0 || vaultSealed) {
      setTotpCodes({});
      setHotpCodes({});
      return;
    }
    let cancelled = false;
    void (async () => {
      const nextTotp: Record<
        string,
        { code: string; remainingSec: number; period: number; algorithm: OtpAlgorithm; digits: number }
      > = {};
      const nextHotp: Record<
        string,
        { code: string; counter: number; algorithm: OtpAlgorithm; digits: number }
      > = {};

      for (const item of otpRecords) {
        const sec = decryptedMap[item.id];
        const seed = sec?.totpSecret;
        if (!seed) continue;
        try {
          if (sec.otpType === 'hotp') {
            nextHotp[item.id] = await generateHotpCode(seed, sec.otpCounter ?? 0, {
              algorithm: sec.otpAlgorithm,
              digits: sec.otpDigits,
            });
          } else {
            nextTotp[item.id] = await generateTotpCode(seed, totpNow, {
              algorithm: sec.otpAlgorithm,
              digits: sec.otpDigits,
              period: sec.otpPeriod,
            });
          }
        } catch {
          // Invalid Base32 secret
        }
      }
      if (!cancelled && mountedRef.current) {
        setTotpCodes(nextTotp);
        setHotpCodes(nextHotp);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [otpRecords, decryptedMap, totpNow, vaultSealed, mountedRef]);

  const decryptedList = useMemo<DecryptedVaultItem[]>(
    () => records.map((record) => ({ record, secret: decryptedMap[record.id] || {} })),
    [records, decryptedMap]
  );

  const healthReport = useMemo(() => computePasswordHealthAudit(decryptedList), [decryptedList]);

  const filteredItems = useMemo(() => {
    if (tab === 'audit' || tab === 'bridge') return [];
    const q = search.trim().toLowerCase();
    const base = tab === 'authenticator' ? otpRecords : records.filter((r) => r.kind === tab);
    return base
      .filter((r) => {
        if (!q) return true;
        const sec = decryptedMap[r.id];
        return `${r.title} ${r.subtitle || ''} ${sec?.otpIssuer || ''} ${sec?.otpAccount || ''} ${(r.origins || []).join(' ')}`
          .toLowerCase()
          .includes(q);
      })
      .sort((a, b) => Number(Boolean(b.favorite)) - Number(Boolean(a.favorite)) || b.updatedAt - a.updatedAt);
  }, [records, otpRecords, decryptedMap, tab, search]);

  const applyScannedOtpValue = useCallback(
    (rawValue: string) => {
      const parsed = parseOtpAuthUri(rawValue);
      if (!isValidBase32Secret(parsed.secret)) {
        onNotify('Scanned payload is not a valid Base32 secret or otpauth:// URI.', 'warn');
        return false;
      }
      setOtpInputRaw(rawValue.trim());
      setFormTitle((prev) => prev.trim() || parsed.issuer || parsed.account || 'Authenticator');
      setFormSecret((prev) => ({
        ...prev,
        totpSecret: parsed.secret,
        otpType: parsed.type,
        otpIssuer: parsed.issuer || prev.otpIssuer || '',
        otpAccount: parsed.account || prev.otpAccount || '',
        otpAlgorithm: parsed.algorithm,
        otpDigits: parsed.digits,
        otpPeriod: parsed.period,
        otpCounter: parsed.counter,
      }));
      onNotify(
        `Parsed ${parsed.type.toUpperCase()} token (${parsed.algorithm} · ${parsed.digits} digits).`,
        'ok'
      );
      return true;
    },
    [onNotify]
  );

  const handleOtpInputChange = (raw: string) => {
    setOtpInputRaw(raw);
    const parsed = parseOtpAuthUri(raw);
    if (parsed.isUri) {
      setFormTitle((prev) => prev.trim() || parsed.issuer || parsed.account || '');
      setFormSecret((prev) => ({
        ...prev,
        totpSecret: parsed.secret,
        otpType: parsed.type,
        otpIssuer: parsed.issuer || prev.otpIssuer,
        otpAccount: parsed.account || prev.otpAccount,
        otpAlgorithm: parsed.algorithm,
        otpDigits: parsed.digits,
        otpPeriod: parsed.period,
        otpCounter: parsed.counter,
      }));
    } else {
      setFormSecret((prev) => ({
        ...prev,
        totpSecret: cleanBase32Secret(raw),
      }));
    }
  };

  const startCameraScanner = async () => {
    setScannerError(null);
    if (!navigator.mediaDevices?.getUserMedia) {
      setScannerError('Camera access is unavailable in this browser context. Upload a QR screenshot or paste the otpauth:// URI instead.');
      setScannerOpen(true);
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' } },
        audio: false,
      });
      streamRef.current = stream;
      setScannerOpen(true);

      // Attach stream once modal video mounts
      window.setTimeout(() => {
        const video = videoRef.current;
        if (!video) return;
        video.srcObject = stream;
        void video.play().catch(() => {});

        const canvas = document.createElement('canvas');
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        const detector = window.BarcodeDetector
          ? new window.BarcodeDetector({ formats: ['qr_code'] })
          : null;

        const scanLoop = async () => {
          if (!streamRef.current || !videoRef.current) return;
          const v = videoRef.current;
          if (v.readyState >= 2 && v.videoWidth > 0 && v.videoHeight > 0) {
            try {
              if (detector) {
                const found = await detector.detect(v);
                const raw = found.find((f) => f.rawValue)?.rawValue;
                if (raw && applyScannedOtpValue(raw)) {
                  stopCameraScanner();
                  return;
                }
              } else if (ctx) {
                canvas.width = v.videoWidth;
                canvas.height = v.videoHeight;
                ctx.drawImage(v, 0, 0, canvas.width, canvas.height);
                const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
                const code = jsQR(imgData.data, canvas.width, canvas.height, {
                  inversionAttempts: 'dontInvert',
                });
                if (code?.data && applyScannedOtpValue(code.data)) {
                  stopCameraScanner();
                  return;
                }
              }
            } catch {
              // Keep scanning frames
            }
          }
          scanRafRef.current = window.requestAnimationFrame(() => {
            void scanLoop();
          });
        };
        scanRafRef.current = window.requestAnimationFrame(() => {
          void scanLoop();
        });
      }, 60);
    } catch {
      setScannerError('Camera permission denied or no camera available. Upload a QR image or paste an otpauth:// URI.');
      setScannerOpen(true);
    }
  };

  const handleQrImageUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      const url = URL.createObjectURL(file);
      const img = new Image();
      await new Promise<void>((resolve, reject) => {
        img.onload = () => resolve();
        img.onerror = () => reject(new Error('Image load failed'));
        img.src = url;
      });
      const canvas = document.createElement('canvas');
      canvas.width = img.width;
      canvas.height = img.height;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      URL.revokeObjectURL(url);
      if (!ctx) throw new Error('Canvas unavailable');
      ctx.drawImage(img, 0, 0);
      const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
      const decoded = jsQR(imgData.data, canvas.width, canvas.height, {
        inversionAttempts: 'attemptBoth',
      });
      if (!decoded?.data) {
        onNotify('No QR code detected in the selected image.', 'warn');
        return;
      }
      if (applyScannedOtpValue(decoded.data)) {
        stopCameraScanner();
      }
    } catch {
      onNotify('Could not read QR code from that image.', 'err');
    }
  };

  const openNew = (kind: VaultItemKind = 'login') => {
    stopCameraScanner();
    setEditing(null);
    setFormKind(kind);
    setFormTitle('');
    setFormOrigins('');
    setFormFavorite(false);
    setOtpInputRaw('');
    setFormSecret(
      kind === 'totp'
        ? {
            otpType: 'totp',
            otpAlgorithm: 'SHA-1',
            otpDigits: 6,
            otpPeriod: 30,
            otpCounter: 0,
          }
        : {}
    );
    setShowGen(false);
    setEditorOpen(true);
  };

  const openEdit = (rec: VaultItemRecord) => {
    stopCameraScanner();
    const existing = { ...(decryptedMap[rec.id] || {}) };
    setEditing(rec);
    setFormKind(rec.kind);
    setFormTitle(rec.title);
    setFormOrigins((rec.origins || []).join(', '));
    setFormFavorite(Boolean(rec.favorite));
    setFormSecret({
      otpType: 'totp',
      otpAlgorithm: 'SHA-1',
      otpDigits: 6,
      otpPeriod: 30,
      otpCounter: 0,
      ...existing,
    });
    setOtpInputRaw(existing.totpSecret || '');
    setShowGen(false);
    setEditorOpen(true);
  };

  const closeEditor = () => {
    stopCameraScanner();
    setEditorOpen(false);
  };

  const handleSaveItem = async (e: React.FormEvent) => {
    e.preventDefault();
    const title = formTitle.trim();
    if (!title) {
      onNotify('Enter a title for this vault item.', 'warn');
      return;
    }

    let normalizedSecret = { ...formSecret };
    if (formKind === 'totp') {
      const parsed = parseOtpAuthUri(otpInputRaw || formSecret.totpSecret || '');
      if (!isValidBase32Secret(parsed.secret)) {
        onNotify('Enter a valid Base32 2FA secret (at least 8 Base32 chars) or scan a QR code.', 'warn');
        return;
      }
      normalizedSecret = {
        ...normalizedSecret,
        totpSecret: parsed.secret,
        otpType: normalizedSecret.otpType || parsed.type || 'totp',
        otpIssuer: (normalizedSecret.otpIssuer || parsed.issuer || title).trim(),
        otpAccount: (normalizedSecret.otpAccount || parsed.account || '').trim(),
        otpAlgorithm: normalizedSecret.otpAlgorithm || parsed.algorithm || 'SHA-1',
        otpDigits: normalizedSecret.otpDigits || parsed.digits || 6,
        otpPeriod: Math.min(120, Math.max(15, Number(normalizedSecret.otpPeriod) || parsed.period || 30)),
        otpCounter: Math.max(0, Math.floor(Number(normalizedSecret.otpCounter) || 0)),
      };
    } else if (formKind === 'login' && formSecret.totpSecret?.trim()) {
      const parsed = parseOtpAuthUri(formSecret.totpSecret);
      if (!isValidBase32Secret(parsed.secret)) {
        onNotify('TOTP 2FA secret must be valid Base32 or an otpauth:// URI.', 'warn');
        return;
      }
      normalizedSecret = {
        ...normalizedSecret,
        totpSecret: parsed.secret,
        otpType: parsed.type,
        otpIssuer: parsed.issuer || title,
        otpAccount: parsed.account || normalizedSecret.username || '',
        otpAlgorithm: parsed.algorithm,
        otpDigits: parsed.digits,
        otpPeriod: parsed.period,
        otpCounter: parsed.counter,
      };
    }

    const origins = formOrigins
      .split(',')
      .map(normalizeOriginHost)
      .filter(Boolean);
    const subtitle =
      formKind === 'totp'
        ? normalizedSecret.otpAccount || normalizedSecret.otpIssuer || `${(normalizedSecret.otpType || 'totp').toUpperCase()} · ${normalizedSecret.otpDigits || 6}d`
        : formKind === 'login'
          ? normalizedSecret.username || origins[0] || undefined
          : formKind === 'card'
            ? maskCardNumber(normalizedSecret.cardNumber)
            : formKind === 'identity'
              ? normalizedSecret.email || normalizedSecret.fullName || undefined
              : undefined;

    const { encryptedPayloadB64, ivB64 } = await encryptVaultSecret(normalizedSecret);
    const now = Date.now();
    const prevPw = editing ? decryptedMap[editing.id]?.password : undefined;
    const passwordChangedAt =
      formKind === 'login' && normalizedSecret.password !== prevPw
        ? now
        : editing?.passwordChangedAt ?? now;

    const record: VaultItemRecord = {
      id: editing?.id ?? createVaultItemId(),
      kind: formKind,
      title,
      subtitle,
      origins,
      hasTotp: Boolean(normalizedSecret.totpSecret?.trim()),
      favorite: formFavorite,
      encryptedPayloadB64,
      ivB64,
      passwordChangedAt,
      lastUsedAt: editing?.lastUsedAt,
      createdAt: editing?.createdAt ?? now,
      updatedAt: now,
      vaultId: editing?.vaultId ?? getActiveVaultId(),
    };
    await db.vaultItems.put(record);
    closeEditor();
    await loadItems();
    onNotify(editing ? 'Vault item updated (encrypted).' : 'Saved encrypted item to Vault.', 'ok');
  };

  const handleDelete = async (id: string) => {
    await db.vaultItems.delete(id);
    await loadItems();
    onNotify('Removed item from Vault.', 'neutral');
  };

  const handleToggleFavorite = async (rec: VaultItemRecord) => {
    await db.vaultItems.update(rec.id, { favorite: !rec.favorite, updatedAt: Date.now() });
    await loadItems();
  };

  const handleIncrementHotp = async (rec: VaultItemRecord) => {
    const sec = decryptedMap[rec.id];
    if (!sec?.totpSecret) return;
    const nextCounter = Math.max(0, Math.floor(sec.otpCounter ?? 0)) + 1;
    const updatedSecret: VaultSecretPayload = { ...sec, otpCounter: nextCounter };
    const { encryptedPayloadB64, ivB64 } = await encryptVaultSecret(updatedSecret);
    await db.vaultItems.update(rec.id, {
      encryptedPayloadB64,
      ivB64,
      updatedAt: Date.now(),
    });
    setDecryptedMap((prev) => ({ ...prev, [rec.id]: updatedSecret }));
    onNotify(`Advanced HOTP counter to #${nextCounter}.`, 'ok');
  };

  const handleCopy = async (label: string, value: string, sensitive = true, itemId?: string) => {
    if (!value) return;
    if (sensitive) {
      await copySensitiveText(value, clearSeconds);
      onNotify(`Copied ${label} (auto-clears in ${clearSeconds}s).`, 'ok');
    } else {
      await navigator.clipboard.writeText(value);
      onNotify(`Copied ${label}.`, 'ok');
    }
    if (itemId) {
      setCopiedId(itemId);
      window.setTimeout(() => {
        if (mountedRef.current) setCopiedId((cur) => (cur === itemId ? null : cur));
      }, 1500);
      await db.vaultItems.update(itemId, { lastUsedAt: Date.now() });
    }
  };

  const openQrExport = (rec: VaultItemRecord) => {
    const sec = decryptedMap[rec.id];
    if (!sec?.totpSecret) return;
    setQrExportTarget({ rec, sec });
    setQrExportConfirmed(false);
    setQrExportDataUrl('');
    setQrExportUri('');
  };

  const revealQrExport = async () => {
    if (!qrExportTarget) return;
    const { rec, sec } = qrExportTarget;
    if (!sec.totpSecret) return;
    const uri = buildOtpAuthUri({
      type: sec.otpType || 'totp',
      issuer: sec.otpIssuer || rec.title,
      account: sec.otpAccount || sec.username || '',
      secret: sec.totpSecret,
      algorithm: sec.otpAlgorithm || 'SHA-1',
      digits: sec.otpDigits || 6,
      period: sec.otpPeriod || 30,
      counter: sec.otpCounter || 0,
    });
    const url = await QRCode.toDataURL(uri, {
      margin: 2,
      width: 240,
      color: { dark: '#111318', light: '#FFFFFF' },
    });
    setQrExportUri(uri);
    setQrExportDataUrl(url);
    setQrExportConfirmed(true);
  };

  const handleExportMigrationBundle = async (e: React.FormEvent) => {
    e.preventDefault();
    if (migratePassphrase.length < 8) {
      onNotify('Use at least 8 characters for the migration passphrase.', 'warn');
      return;
    }
    if (migratePassphrase !== migrateConfirmPass) {
      onNotify('Migration passphrases do not match.', 'warn');
      return;
    }
    const entries: AuthenticatorExportEntry[] = otpRecords
      .map((rec): AuthenticatorExportEntry | null => {
        const sec = decryptedMap[rec.id];
        if (!sec?.totpSecret || !isValidBase32Secret(sec.totpSecret)) return null;
        return {
          title: rec.title,
          issuer: sec.otpIssuer || rec.title,
          account: sec.otpAccount || sec.username || '',
          type: sec.otpType || 'totp',
          secret: cleanBase32Secret(sec.totpSecret),
          algorithm: sec.otpAlgorithm || 'SHA-1',
          digits: sec.otpDigits || 6,
          period: sec.otpPeriod || 30,
          counter: sec.otpCounter || 0,
          favorite: rec.favorite,
        };
      })
      .filter((x): x is AuthenticatorExportEntry => x !== null);

    if (entries.length === 0) {
      onNotify('No authenticator tokens in this mode to export.', 'warn');
      return;
    }
    setMigrateWorking(true);
    try {
      const bundle = await exportEncryptedAuthenticatorBundle(entries, migratePassphrase);
      downloadTextFile(
        `afno-authenticator-migration-${new Date().toISOString().slice(0, 10)}.afnoauth.json`,
        JSON.stringify(bundle, null, 2),
        'application/json'
      );
      setMigratePassphrase('');
      setMigrateConfirmPass('');
      setMigrateOpen(false);
      onNotify(`Exported ${entries.length} AES-256-GCM encrypted 2FA tokens.`, 'ok');
    } catch (err) {
      onNotify(toSafeErrorMessage(err, 'Migration export failed.', 'vaultAutofill.export'), 'err');
    } finally {
      setMigrateWorking(false);
    }
  };

  const handleSelectMigrationFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setMigrateFileName(file.name);
    setMigrateFileJson(await file.text());
    setMigratePreview(null);
  };

  const handleDecryptMigrationFile = async () => {
    if (!migrateFileJson) {
      onNotify('Select an .afnoauth.json migration bundle first.', 'warn');
      return;
    }
    if (!migratePassphrase) {
      onNotify('Enter the migration passphrase.', 'warn');
      return;
    }
    setMigrateWorking(true);
    try {
      const entries = await importEncryptedAuthenticatorBundle(migrateFileJson, migratePassphrase);
      setMigratePreview(entries);
    } catch (err) {
      onNotify(toSafeErrorMessage(err, 'Wrong passphrase or corrupted bundle.', 'vaultAutofill.import'), 'err');
    } finally {
      setMigrateWorking(false);
    }
  };

  const handleConfirmMigrationImport = async () => {
    if (!migratePreview || migratePreview.length === 0) return;
    setMigrateWorking(true);
    try {
      const scope = getActiveVaultId();
      const now = Date.now();
      for (const entry of migratePreview) {
        const secret: VaultSecretPayload = {
          totpSecret: entry.secret,
          otpType: entry.type,
          otpIssuer: entry.issuer,
          otpAccount: entry.account,
          otpAlgorithm: entry.algorithm,
          otpDigits: entry.digits,
          otpPeriod: entry.period,
          otpCounter: entry.counter,
        };
        const { encryptedPayloadB64, ivB64 } = await encryptVaultSecret(secret);
        await db.vaultItems.put({
          id: createVaultItemId(),
          kind: 'totp',
          title: entry.title,
          subtitle: entry.account || entry.issuer || undefined,
          origins: [],
          hasTotp: true,
          favorite: Boolean(entry.favorite),
          encryptedPayloadB64,
          ivB64,
          createdAt: now,
          updatedAt: now,
          vaultId: scope,
        });
      }
      const count = migratePreview.length;
      setMigrateOpen(false);
      setMigratePassphrase('');
      setMigrateFileJson('');
      setMigrateFileName('');
      setMigratePreview(null);
      await loadItems();
      onNotify(`Imported ${count} 2FA token${count === 1 ? '' : 's'} into ${activeMode === 'work' ? 'Work' : 'Self'} Vault.`, 'ok');
    } finally {
      setMigrateWorking(false);
    }
  };

  const handleImportFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    const text = await file.text();
    const parsed = parseAutofillImport(text);
    if (parsed.error || parsed.items.length === 0) {
      onNotify(parsed.error || 'No valid items found in file.', 'warn');
      return;
    }
    setImportPreview({ format: parsed.format, items: parsed.items });
    setImportOpen(true);
  };

  const handleConfirmImport = async () => {
    if (!importPreview) return;
    const now = Date.now();
    const scope = getActiveVaultId();
    for (const item of importPreview.items) {
      const { encryptedPayloadB64, ivB64 } = await encryptVaultSecret(item.secret);
      await db.vaultItems.put({
        id: createVaultItemId(),
        kind: item.kind,
        title: item.title,
        subtitle: item.subtitle,
        origins: item.origins,
        hasTotp: Boolean(item.secret.totpSecret?.trim()),
        favorite: false,
        encryptedPayloadB64,
        ivB64,
        passwordChangedAt: now,
        createdAt: now,
        updatedAt: now,
        vaultId: scope,
      });
    }
    const count = importPreview.items.length;
    setImportPreview(null);
    setImportOpen(false);
    await loadItems();
    onNotify(`Imported & encrypted ${count} item${count === 1 ? '' : 's'} into ${activeMode === 'work' ? 'Work' : 'Self'} Vault.`, 'ok');
  };

  const handleApplyGenerator = () => {
    const res = generateStrongPassword({
      mode: genMode,
      length: genMode === 'passphrase' ? Math.min(8, Math.max(3, Math.round(genLen / 3))) : genLen,
      upper: true,
      lower: true,
      digits: true,
      symbols: genSymbols,
    });
    setFormSecret((s) => ({ ...s, password: res.value }));
  };

  const pwStrength = estimatePasswordStrength(formSecret.password || '');

  if (vaultSealed) {
    return (
      <EmptyState
        icon={<Lock className="h-5 w-5" strokeWidth={1.5} />}
        title="Vault is locked"
        description="Unlock your Vault with your PIN or passkey to decrypt Autofill credentials and live Authenticator codes."
      />
    );
  }

  return (
    <div className="space-y-5">
      {/* Header Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h3 className="text-[15px] font-semibold tracking-[-0.015em]">
            Autofill &amp; Authenticator
          </h3>
          <p className="mt-0.5 text-xs" style={{ color: 'var(--text-muted)' }}>
            Encrypted client-side · Isolated to {activeMode === 'work' ? 'Work' : 'Self'} mode
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <input
            ref={fileRef}
            type="file"
            accept=".json,.csv,application/json,text/csv"
            className="hidden"
            onChange={(e) => void handleImportFile(e)}
          />
          {tab === 'authenticator' ? (
            <>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => {
                  setMigrateMode('export');
                  setMigratePassphrase('');
                  setMigrateConfirmPass('');
                  setMigratePreview(null);
                  setMigrateOpen(true);
                }}
              >
                <Download className="h-3.5 w-3.5" strokeWidth={1.5} />
                Migrate
              </Button>
              <Button variant="primary" size="sm" onClick={() => openNew('totp')}>
                <QrCode className="h-3.5 w-3.5" strokeWidth={1.5} />
                Add 2FA Code
              </Button>
            </>
          ) : (
            <>
              <Button variant="secondary" size="sm" onClick={() => fileRef.current?.click()}>
                <Upload className="h-3.5 w-3.5" strokeWidth={1.5} />
                Import
              </Button>
              <Button
                variant="primary"
                size="sm"
                onClick={() =>
                  openNew(
                    tab === 'card' || tab === 'identity' || tab === 'secure_note' ? tab : 'login'
                  )
                }
              >
                <Plus className="h-3.5 w-3.5" strokeWidth={1.5} />
                Add Item
              </Button>
            </>
          )}
        </div>
      </div>

      {/* Adaptive Horizontal-Scroll Tab Bar */}
      <div className="nw-scroll-x overflow-x-auto pb-0.5">
        <SegmentedControl<AutofillTab>
          ariaLabel="Autofill categories"
          value={tab}
          onChange={setTab}
          options={[
            { value: 'login', label: 'Logins' },
            { value: 'authenticator', label: `Authenticator (${otpRecords.length})` },
            { value: 'card', label: 'Cards' },
            { value: 'identity', label: 'Identities' },
            { value: 'secure_note', label: 'Notes' },
            {
              value: 'audit',
              label: `Health (${healthReport.weakCount + healthReport.reusedCount})`,
            },
            { value: 'bridge', label: 'Extension' },
          ]}
        />
      </div>

      {tab === 'audit' ? (
        <div className="space-y-4">
          <div
            className="grid grid-cols-2 divide-y rounded-[8px] border sm:grid-cols-4 sm:divide-x sm:divide-y-0"
            style={{ borderColor: 'var(--border-hairline)', backgroundColor: 'var(--bg-rail)' }}
          >
            {[
              { label: 'Total logins', value: healthReport.totalLogins, warn: false },
              { label: 'Weak passwords', value: healthReport.weakCount, warn: healthReport.weakCount > 0 },
              { label: 'Reused', value: healthReport.reusedCount, warn: healthReport.reusedCount > 0 },
              { label: 'With 2FA TOTP', value: healthReport.withTotp, warn: false },
            ].map((m) => (
              <div key={m.label} className="px-4 py-3.5" style={{ borderColor: 'var(--border-hairline)' }}>
                <p className="text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                  {m.label}
                </p>
                <p
                  className="font-mono-tabular mt-1 text-[20px] font-semibold"
                  style={{ color: m.warn ? 'var(--semantic-warn)' : 'var(--text-primary)' }}
                >
                  {m.value}
                </p>
              </div>
            ))}
          </div>

          {healthReport.issues.length === 0 ? (
            <EmptyState
              icon={<ShieldCheck className="h-5 w-5" strokeWidth={1.5} />}
              title="All credentials look strong"
              description="Offline audit checks weak entropy, reused passwords, missing TOTP 2FA, and credentials older than 180 days with zero outbound traffic."
            />
          ) : (
            <SectionCard
              title="Findings (Offline Audit)"
              description="Computed strictly in local memory. No passwords or hashes leave this device."
            >
              {healthReport.issues.map((issue, idx) => (
                <div
                  key={`${issue.itemId}-${issue.kind}-${idx}`}
                  className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-xs sm:px-5"
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    <AlertTriangle
                      className="h-3.5 w-3.5 shrink-0"
                      strokeWidth={1.5}
                      style={{
                        color: issue.kind === 'weak' || issue.kind === 'reused' ? 'var(--semantic-err)' : 'var(--semantic-warn)',
                      }}
                    />
                    <div className="min-w-0">
                      <p className="truncate font-medium" style={{ color: 'var(--text-primary)' }}>
                        {issue.title}
                      </p>
                      <p className="text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                        {issue.detail}
                      </p>
                    </div>
                  </div>
                  <Button
                    variant="secondary"
                    size="xs"
                    onClick={() => {
                      const rec = records.find((r) => r.id === issue.itemId);
                      if (rec) openEdit(rec);
                    }}
                  >
                    Fix
                  </Button>
                </div>
              ))}
            </SectionCard>
          )}
        </div>
      ) : tab === 'bridge' ? (
        <SectionCard
          title="Browser Extension Autofill Bridge"
          description="Web apps cannot directly inject passwords into arbitrary cross-origin websites. Afno defines a strict, zero-knowledge companion extension protocol for Chrome, Firefox, and Safari."
          headerRight={
            <Button
              variant="secondary"
              size="xs"
              onClick={() => {
                downloadTextFile(
                  'afno-autofill-bridge-spec.json',
                  JSON.stringify(BROWSER_EXTENSION_BRIDGE_SPEC, null, 2),
                  'application/json'
                );
                onNotify('Downloaded autofill bridge protocol spec.', 'ok');
              }}
            >
              <Download className="h-3.5 w-3.5" strokeWidth={1.5} />
              Export Spec
            </Button>
          }
        >
          <div className="space-y-3 px-4 py-4 text-xs sm:px-5" style={{ color: 'var(--text-secondary)' }}>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <p className="text-[11px]" style={{ color: 'var(--text-faint)' }}>Protocol</p>
                <p className="font-mono-tabular mt-0.5">{BROWSER_EXTENSION_BRIDGE_SPEC.protocol}</p>
              </div>
              <div>
                <p className="text-[11px]" style={{ color: 'var(--text-faint)' }}>Channel Encryption</p>
                <p className="font-mono-tabular mt-0.5">{BROWSER_EXTENSION_BRIDGE_SPEC.encryption}</p>
              </div>
              <div>
                <p className="text-[11px]" style={{ color: 'var(--text-faint)' }}>Origin Verification</p>
                <p className="mt-0.5">{BROWSER_EXTENSION_BRIDGE_SPEC.originMatching}</p>
              </div>
              <div>
                <p className="text-[11px]" style={{ color: 'var(--text-faint)' }}>Memory Hygiene</p>
                <p className="mt-0.5">{BROWSER_EXTENSION_BRIDGE_SPEC.memoryPolicy}</p>
              </div>
            </div>
          </div>
        </SectionCard>
      ) : (
        <div className="space-y-3">
          <div className="relative w-full sm:max-w-xs">
            <Search
              className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2"
              strokeWidth={1.5}
              style={{ color: 'var(--text-faint)' }}
            />
            <Input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={
                tab === 'authenticator'
                  ? 'Search 2FA issuers or accounts…'
                  : `Search ${tab.replace('_', ' ')}s…`
              }
              className="pl-8"
            />
          </div>

          {loading ? (
            <div className="space-y-2">
              {[0, 1, 2].map((i) => (
                <div
                  key={i}
                  className="h-[56px] rounded-[6px] border"
                  style={{ borderColor: 'var(--border-hairline)', backgroundColor: 'var(--bg-rail)' }}
                />
              ))}
            </div>
          ) : filteredItems.length === 0 ? (
            <EmptyState
              icon={
                tab === 'authenticator' ? (
                  <QrCode className="h-5 w-5" strokeWidth={1.5} />
                ) : tab === 'card' ? (
                  <CreditCard className="h-5 w-5" strokeWidth={1.5} />
                ) : tab === 'identity' ? (
                  <UserCheck className="h-5 w-5" strokeWidth={1.5} />
                ) : tab === 'secure_note' ? (
                  <FileText className="h-5 w-5" strokeWidth={1.5} />
                ) : (
                  <KeyRound className="h-5 w-5" strokeWidth={1.5} />
                )
              }
              title={
                tab === 'authenticator'
                  ? `No 2FA Authenticator codes in ${activeMode === 'work' ? 'Work' : 'Self'} mode`
                  : `No ${tab.replace('_', ' ')}s in ${activeMode === 'work' ? 'Work' : 'Self'} mode`
              }
              description={
                tab === 'authenticator'
                  ? 'Scan an otpauth:// QR code with your camera, upload a QR image, paste a Base32 key, or restore an encrypted migration bundle.'
                  : 'Add items manually or import from Bitwarden JSON or Chrome/1Password CSV.'
              }
              action={
                <Button
                  variant="primary"
                  size="sm"
                  onClick={() => openNew(tab === 'authenticator' ? 'totp' : tab)}
                >
                  <Plus className="h-3.5 w-3.5" strokeWidth={1.5} />
                  {tab === 'authenticator' ? 'Add 2FA Code' : 'Add First Item'}
                </Button>
              }
            />
          ) : (
            <div
              className="divide-y rounded-[8px] border"
              style={{ borderColor: 'var(--border-hairline)', backgroundColor: 'var(--bg-canvas)' }}
            >
              {filteredItems.map((rec) => {
                const sec = decryptedMap[rec.id] || {};
                const revealed = Boolean(revealedIds[rec.id]);
                const totp = totpCodes[rec.id];
                const hotp = hotpCodes[rec.id];
                const isAuthenticatorRow = tab === 'authenticator' || rec.kind === 'totp';
                const otpProgress = totp ? Math.max(0, Math.min(1, totp.remainingSec / totp.period)) : 0;
                const otpWarn = Boolean(totp && totp.remainingSec <= 6);

                return (
                  <div
                    key={rec.id}
                    className="flex flex-col gap-3 px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between"
                    style={{ borderColor: 'var(--border-hairline)' }}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => void handleToggleFavorite(rec)}
                          aria-label={rec.favorite ? 'Unpin item' : 'Pin item'}
                          className="shrink-0"
                        >
                          <Star
                            className={`h-3.5 w-3.5 ${rec.favorite ? 'fill-current' : ''}`}
                            strokeWidth={1.5}
                            style={{ color: rec.favorite ? 'var(--accent)' : 'var(--text-faint)' }}
                          />
                        </button>
                        <button
                          type="button"
                          onClick={() => openEdit(rec)}
                          className="truncate text-left text-[13.5px] font-semibold hover:underline"
                          style={{ color: 'var(--text-primary)' }}
                        >
                          {rec.title}
                        </button>
                      </div>
                      <MetaLine
                        className="mt-0.5"
                        items={
                          isAuthenticatorRow
                            ? [
                                sec.otpAccount || sec.username || rec.subtitle,
                                sec.otpType === 'hotp'
                                  ? `HOTP #${hotp?.counter ?? sec.otpCounter ?? 0}`
                                  : `TOTP · ${sec.otpPeriod || 30}s`,
                                sec.otpAlgorithm && sec.otpAlgorithm !== 'SHA-1' ? sec.otpAlgorithm : '',
                                sec.otpDigits && sec.otpDigits !== 6 ? `${sec.otpDigits} digits` : '',
                                rec.kind === 'login' ? 'Linked login' : '',
                              ]
                            : [
                                rec.subtitle,
                                rec.origins?.[0],
                                rec.hasTotp ? 'TOTP 2FA' : '',
                                `Updated ${formatRelativeTime(rec.updatedAt)}`,
                              ]
                        }
                      />

                      {isAuthenticatorRow && (totp || hotp) && (
                        <div className="mt-2.5 flex flex-wrap items-center gap-3">
                          <button
                            type="button"
                            onClick={() =>
                              void handleCopy(
                                `${rec.title} 2FA code`,
                                (totp?.code || hotp?.code) ?? '',
                                true,
                                rec.id
                              )
                            }
                            className="flex items-center gap-2.5 rounded-[8px] border px-3 py-1.5 text-left transition-colors hover:bg-[var(--bg-hover)]"
                            style={{
                              borderColor: otpWarn ? 'var(--semantic-warn)' : 'var(--border-hairline)',
                              backgroundColor: 'var(--bg-rail)',
                            }}
                            aria-label={`Copy 2FA code for ${rec.title}`}
                          >
                            {totp && (
                              <svg width="20" height="20" viewBox="0 0 24 24" className="shrink-0 -rotate-90">
                                <circle
                                  cx="12"
                                  cy="12"
                                  r="9"
                                  fill="none"
                                  stroke="var(--border-hairline)"
                                  strokeWidth="2.5"
                                />
                                <circle
                                  cx="12"
                                  cy="12"
                                  r="9"
                                  fill="none"
                                  stroke={otpWarn ? 'var(--semantic-warn)' : 'var(--accent)'}
                                  strokeWidth="2.5"
                                  strokeDasharray={56.55}
                                  strokeDashoffset={56.55 * (1 - otpProgress)}
                                  strokeLinecap="round"
                                />
                              </svg>
                            )}
                            <span
                              className="font-mono-tabular text-[19px] font-semibold tracking-[0.06em]"
                              style={{ color: otpWarn ? 'var(--semantic-warn)' : 'var(--text-primary)' }}
                            >
                              {formatOtpCode((totp?.code || hotp?.code) ?? '')}
                            </span>
                            <span
                              className="font-mono-tabular text-[11px]"
                              style={{ color: otpWarn ? 'var(--semantic-warn)' : 'var(--text-faint)' }}
                            >
                              {totp ? `${totp.remainingSec}s` : `#${hotp?.counter}`}
                            </span>
                            {copiedId === rec.id ? (
                              <Check className="h-3.5 w-3.5" strokeWidth={1.75} style={{ color: 'var(--semantic-ok)' }} />
                            ) : (
                              <Copy className="h-3.5 w-3.5" strokeWidth={1.5} style={{ color: 'var(--text-faint)' }} />
                            )}
                          </button>

                          {sec.otpType === 'hotp' && (
                            <Button
                              variant="secondary"
                              size="xs"
                              onClick={() => void handleIncrementHotp(rec)}
                            >
                              <RefreshCw className="h-3 w-3" strokeWidth={1.5} />
                              Next (+1)
                            </Button>
                          )}
                        </div>
                      )}

                      {revealed && (
                        <div
                          className="font-mono-tabular mt-2 space-y-1 rounded-[6px] border p-2.5 text-[11.5px]"
                          style={{ borderColor: 'var(--border-hairline)', backgroundColor: 'var(--bg-rail)' }}
                        >
                          {rec.kind === 'login' && sec.password && (
                            <p className="break-all">Password: {sec.password}</p>
                          )}
                          {sec.totpSecret && (
                            <p className="break-all">Secret: {sec.totpSecret}</p>
                          )}
                          {rec.kind === 'card' && (
                            <p className="break-all">
                              {sec.cardNumber || '—'} · Exp {sec.expMonth || '--'}/{sec.expYear || '--'} · CVV {sec.cvv || '---'}
                            </p>
                          )}
                          {rec.kind === 'identity' && (
                            <p>{[sec.fullName, sec.email, sec.phone, sec.address].filter(Boolean).join(' · ') || '—'}</p>
                          )}
                          {sec.notes && <p className="whitespace-pre-wrap">{sec.notes}</p>}
                        </div>
                      )}
                    </div>

                    <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                      {!isAuthenticatorRow && totp && (
                        <button
                          type="button"
                          onClick={() => void handleCopy('TOTP code', totp.code, true, rec.id)}
                          className="nw-btn nw-btn-secondary font-mono-tabular h-[30px] gap-1.5 px-2.5 text-[11.5px]"
                          title={`Copy 2FA code (${totp.remainingSec}s remaining)`}
                        >
                          <span>{formatOtpCode(totp.code)}</span>
                          <span style={{ color: otpWarn ? 'var(--semantic-warn)' : 'var(--text-faint)' }}>
                            {totp.remainingSec}s
                          </span>
                        </button>
                      )}
                      {rec.kind === 'login' && sec.username && (
                        <Button
                          variant="ghost"
                          size="xs"
                          onClick={() => void handleCopy('username', sec.username!, false, rec.id)}
                        >
                          User
                        </Button>
                      )}
                      {rec.kind === 'login' && sec.password && (
                        <Button
                          variant="secondary"
                          size="xs"
                          onClick={() => void handleCopy('password', sec.password!, true, rec.id)}
                        >
                          <Copy className="h-3 w-3" strokeWidth={1.5} />
                          Copy
                        </Button>
                      )}
                      {rec.kind === 'card' && sec.cardNumber && (
                        <Button
                          variant="secondary"
                          size="xs"
                          onClick={() => void handleCopy('card number', sec.cardNumber!, true, rec.id)}
                        >
                          <Copy className="h-3 w-3" strokeWidth={1.5} />
                          Card
                        </Button>
                      )}
                      {sec.totpSecret && (
                        <IconButton
                          size="xs"
                          aria-label={`Show QR export for ${rec.title}`}
                          onClick={() => openQrExport(rec)}
                        >
                          <QrCode className="h-3.5 w-3.5" strokeWidth={1.5} />
                        </IconButton>
                      )}
                      <IconButton
                        size="xs"
                        aria-label={revealed ? 'Hide secret' : 'Reveal secret'}
                        onClick={() =>
                          setRevealedIds((p) => ({ ...p, [rec.id]: !p[rec.id] }))
                        }
                      >
                        {revealed ? <EyeOff className="h-3.5 w-3.5" strokeWidth={1.5} /> : <Eye className="h-3.5 w-3.5" strokeWidth={1.5} />}
                      </IconButton>
                      <IconButton
                        size="xs"
                        aria-label={`Delete ${rec.title}`}
                        onClick={() => void handleDelete(rec.id)}
                      >
                        <Trash2 className="h-3.5 w-3.5" strokeWidth={1.5} />
                      </IconButton>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Create / Edit Vault Item Modal */}
      <ModalFrame
        open={editorOpen}
        onClose={closeEditor}
        ariaLabel={editing ? 'Edit vault item' : 'Add vault item'}
        maxWidthClass="max-w-lg"
      >
        <form onSubmit={(e) => void handleSaveItem(e)} className="max-h-[88dvh] space-y-4 overflow-y-auto p-5">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-[14px] font-semibold">
              {editing
                ? `Edit ${formKind === 'totp' ? '2FA Authenticator' : formKind.replace('_', ' ')}`
                : `New ${formKind === 'totp' ? '2FA Authenticator' : formKind.replace('_', ' ')}`}
            </h3>
            <IconButton size="xs" onClick={closeEditor} aria-label="Close">
              <X className="h-4 w-4" strokeWidth={1.5} />
            </IconButton>
          </div>

          {!editing && (
            <div className="nw-scroll-x overflow-x-auto pb-0.5">
              <SegmentedControl<VaultItemKind>
                fullWidth
                ariaLabel="Item type"
                value={formKind}
                onChange={(k) => {
                  setFormKind(k);
                  if (k === 'totp') {
                    setFormSecret((prev) => ({
                      otpType: 'totp',
                      otpAlgorithm: 'SHA-1',
                      otpDigits: 6,
                      otpPeriod: 30,
                      otpCounter: 0,
                      ...prev,
                    }));
                  }
                }}
                options={[
                  { value: 'login', label: 'Login' },
                  { value: 'totp', label: '2FA Code' },
                  { value: 'card', label: 'Card' },
                  { value: 'identity', label: 'Identity' },
                  { value: 'secure_note', label: 'Note' },
                ]}
              />
            </div>
          )}

          <FieldLabel label={formKind === 'totp' ? 'Service / Issuer Title' : 'Title'}>
            <Input
              value={formTitle}
              onChange={(e) => setFormTitle(e.target.value)}
              placeholder={
                formKind === 'totp'
                  ? 'e.g. GitHub, Cloudflare, AWS'
                  : formKind === 'card'
                    ? 'e.g. Personal Visa'
                    : 'e.g. GitHub'
              }
              autoFocus
            />
          </FieldLabel>

          {formKind === 'totp' && (
            <div className="space-y-3">
              {/* Camera QR Scan + Image Upload */}
              <div className="flex flex-wrap items-center gap-2">
                <input
                  ref={qrImageRef}
                  type="file"
                  accept="image/*"
                  className="hidden"
                  onChange={(e) => void handleQrImageUpload(e)}
                />
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={() => (scannerOpen ? stopCameraScanner() : void startCameraScanner())}
                >
                  <Camera className="h-3.5 w-3.5" strokeWidth={1.5} />
                  {scannerOpen ? 'Stop Camera' : 'Scan QR Camera'}
                </Button>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={() => qrImageRef.current?.click()}
                >
                  <ImagePlus className="h-3.5 w-3.5" strokeWidth={1.5} />
                  Upload QR Image
                </Button>
              </div>

              {scannerOpen && (
                <div
                  className="space-y-2 rounded-[8px] border p-3"
                  style={{ borderColor: 'var(--border-hairline)', backgroundColor: 'var(--bg-rail)' }}
                >
                  {scannerError ? (
                    <p className="text-xs" style={{ color: 'var(--semantic-warn)' }}>
                      {scannerError}
                    </p>
                  ) : (
                    <>
                      <video
                        ref={videoRef}
                        muted
                        playsInline
                        className="aspect-video w-full rounded-[6px] bg-black object-cover"
                      />
                      <p className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                        Point your camera at an <code className="font-mono-tabular">otpauth://</code> QR code. Captures locally without leaving your device.
                      </p>
                    </>
                  )}
                </div>
              )}

              <FieldLabel label="otpauth:// URI or Base32 Secret Key">
                <Input
                  mono
                  value={otpInputRaw}
                  onChange={(e) => handleOtpInputChange(e.target.value)}
                  placeholder="otpauth://totp/... or JBSWY3DPEHPK3PXP"
                />
              </FieldLabel>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <FieldLabel label="Issuer">
                  <Input
                    value={formSecret.otpIssuer || ''}
                    onChange={(e) => setFormSecret((s) => ({ ...s, otpIssuer: e.target.value }))}
                    placeholder="GitHub"
                  />
                </FieldLabel>
                <FieldLabel label="Account / Username">
                  <Input
                    value={formSecret.otpAccount || ''}
                    onChange={(e) => setFormSecret((s) => ({ ...s, otpAccount: e.target.value }))}
                    placeholder="you@domain.com"
                  />
                </FieldLabel>
              </div>

              <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                <FieldLabel label="Mode">
                  <select
                    value={formSecret.otpType || 'totp'}
                    onChange={(e) =>
                      setFormSecret((s) => ({ ...s, otpType: e.target.value === 'hotp' ? 'hotp' : 'totp' }))
                    }
                    className="h-[34px] w-full rounded-[6px] border px-2 text-xs"
                    style={{
                      borderColor: 'var(--border-hairline)',
                      backgroundColor: 'var(--bg-canvas)',
                      color: 'var(--text-primary)',
                    }}
                  >
                    <option value="totp">TOTP (Time)</option>
                    <option value="hotp">HOTP (Counter)</option>
                  </select>
                </FieldLabel>
                <FieldLabel label="Algorithm">
                  <select
                    value={formSecret.otpAlgorithm || 'SHA-1'}
                    onChange={(e) =>
                      setFormSecret((s) => ({ ...s, otpAlgorithm: e.target.value as OtpAlgorithm }))
                    }
                    className="h-[34px] w-full rounded-[6px] border px-2 text-xs"
                    style={{
                      borderColor: 'var(--border-hairline)',
                      backgroundColor: 'var(--bg-canvas)',
                      color: 'var(--text-primary)',
                    }}
                  >
                    <option value="SHA-1">SHA-1</option>
                    <option value="SHA-256">SHA-256</option>
                    <option value="SHA-512">SHA-512</option>
                  </select>
                </FieldLabel>
                <FieldLabel label="Digits">
                  <select
                    value={formSecret.otpDigits || 6}
                    onChange={(e) =>
                      setFormSecret((s) => ({ ...s, otpDigits: Number(e.target.value) as 6 | 7 | 8 }))
                    }
                    className="h-[34px] w-full rounded-[6px] border px-2 text-xs"
                    style={{
                      borderColor: 'var(--border-hairline)',
                      backgroundColor: 'var(--bg-canvas)',
                      color: 'var(--text-primary)',
                    }}
                  >
                    <option value={6}>6 digits</option>
                    <option value={7}>7 digits</option>
                    <option value={8}>8 digits</option>
                  </select>
                </FieldLabel>
                {formSecret.otpType === 'hotp' ? (
                  <FieldLabel label="Counter">
                    <Input
                      mono
                      type="number"
                      min={0}
                      value={formSecret.otpCounter ?? 0}
                      onChange={(e) =>
                        setFormSecret((s) => ({ ...s, otpCounter: Math.max(0, Number(e.target.value) || 0) }))
                      }
                    />
                  </FieldLabel>
                ) : (
                  <FieldLabel label="Period (sec)">
                    <Input
                      mono
                      type="number"
                      min={15}
                      max={120}
                      value={formSecret.otpPeriod ?? 30}
                      onChange={(e) =>
                        setFormSecret((s) => ({ ...s, otpPeriod: Math.min(120, Math.max(15, Number(e.target.value) || 30)) }))
                      }
                    />
                  </FieldLabel>
                )}
              </div>
            </div>
          )}

          {formKind === 'login' && (
            <>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <FieldLabel label="Username / Email">
                  <Input
                    value={formSecret.username || ''}
                    onChange={(e) => setFormSecret((s) => ({ ...s, username: e.target.value }))}
                    placeholder="you@domain.com"
                  />
                </FieldLabel>
                <FieldLabel label="Website origins (comma separated)">
                  <Input
                    value={formOrigins}
                    onChange={(e) => setFormOrigins(e.target.value)}
                    placeholder="github.com"
                  />
                </FieldLabel>
              </div>
              <FieldLabel
                label="Password"
                hint={formSecret.password ? `${pwStrength.label} · ${pwStrength.entropyBits} bits` : undefined}
              >
                <div className="flex gap-2">
                  <Input
                    mono
                    value={formSecret.password || ''}
                    onChange={(e) => setFormSecret((s) => ({ ...s, password: e.target.value }))}
                    placeholder="Enter or generate password"
                  />
                  <Button variant="secondary" size="sm" onClick={() => setShowGen((v) => !v)}>
                    <RefreshCw className="h-3.5 w-3.5" strokeWidth={1.5} />
                    Gen
                  </Button>
                </div>
              </FieldLabel>

              {showGen && (
                <div
                  className="space-y-2.5 rounded-[6px] border p-3 text-xs"
                  style={{ borderColor: 'var(--border-hairline)', backgroundColor: 'var(--bg-rail)' }}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <SegmentedControl<'random' | 'passphrase'>
                      value={genMode}
                      onChange={setGenMode}
                      options={[
                        { value: 'random', label: 'Random' },
                        { value: 'passphrase', label: 'Passphrase' },
                      ]}
                    />
                    <Button variant="primary" size="xs" onClick={handleApplyGenerator}>
                      Generate
                    </Button>
                  </div>
                  <div className="flex flex-wrap items-center gap-3">
                    <label className="flex flex-1 items-center gap-2">
                      <span className="shrink-0" style={{ color: 'var(--text-muted)' }}>
                        Length {genLen}
                      </span>
                      <input
                        type="range"
                        min={10}
                        max={40}
                        value={genLen}
                        onChange={(e) => setGenLen(Number(e.target.value))}
                        className="w-full"
                      />
                    </label>
                    {genMode === 'random' && (
                      <label className="flex items-center gap-1.5">
                        <input
                          type="checkbox"
                          checked={genSymbols}
                          onChange={(e) => setGenSymbols(e.target.checked)}
                        />
                        Symbols
                      </label>
                    )}
                  </div>
                </div>
              )}

              <FieldLabel label="TOTP 2FA Secret (Base32 or otpauth:// URI, optional)">
                <Input
                  mono
                  value={formSecret.totpSecret || ''}
                  onChange={(e) => setFormSecret((s) => ({ ...s, totpSecret: e.target.value }))}
                  placeholder="JBSWY3DPEHPK3PXP"
                />
              </FieldLabel>
            </>
          )}

          {formKind === 'card' && (
            <>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <FieldLabel label="Cardholder name">
                  <Input
                    value={formSecret.cardholderName || ''}
                    onChange={(e) => setFormSecret((s) => ({ ...s, cardholderName: e.target.value }))}
                  />
                </FieldLabel>
                <FieldLabel label="Issuer / Brand">
                  <Input
                    value={formSecret.brand || ''}
                    onChange={(e) => setFormSecret((s) => ({ ...s, brand: e.target.value }))}
                    placeholder="Visa / Mastercard"
                  />
                </FieldLabel>
              </div>
              <FieldLabel label="Card number">
                <Input
                  mono
                  value={formSecret.cardNumber || ''}
                  onChange={(e) => setFormSecret((s) => ({ ...s, cardNumber: e.target.value }))}
                  placeholder="4532 •••• •••• ••••"
                />
              </FieldLabel>
              <div className="grid grid-cols-3 gap-3">
                <FieldLabel label="Exp MM">
                  <Input
                    mono
                    value={formSecret.expMonth || ''}
                    onChange={(e) => setFormSecret((s) => ({ ...s, expMonth: e.target.value }))}
                    placeholder="08"
                  />
                </FieldLabel>
                <FieldLabel label="Exp YY">
                  <Input
                    mono
                    value={formSecret.expYear || ''}
                    onChange={(e) => setFormSecret((s) => ({ ...s, expYear: e.target.value }))}
                    placeholder="29"
                  />
                </FieldLabel>
                <FieldLabel label="CVV">
                  <Input
                    mono
                    value={formSecret.cvv || ''}
                    onChange={(e) => setFormSecret((s) => ({ ...s, cvv: e.target.value }))}
                    placeholder="123"
                  />
                </FieldLabel>
              </div>
            </>
          )}

          {formKind === 'identity' && (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <FieldLabel label="Full name">
                <Input
                  value={formSecret.fullName || ''}
                  onChange={(e) => setFormSecret((s) => ({ ...s, fullName: e.target.value }))}
                />
              </FieldLabel>
              <FieldLabel label="Email">
                <Input
                  value={formSecret.email || ''}
                  onChange={(e) => setFormSecret((s) => ({ ...s, email: e.target.value }))}
                />
              </FieldLabel>
              <FieldLabel label="Phone">
                <Input
                  mono
                  value={formSecret.phone || ''}
                  onChange={(e) => setFormSecret((s) => ({ ...s, phone: e.target.value }))}
                />
              </FieldLabel>
              <FieldLabel label="Company">
                <Input
                  value={formSecret.company || ''}
                  onChange={(e) => setFormSecret((s) => ({ ...s, company: e.target.value }))}
                />
              </FieldLabel>
              <div className="sm:col-span-2">
                <FieldLabel label="Address">
                  <Input
                    value={formSecret.address || ''}
                    onChange={(e) => setFormSecret((s) => ({ ...s, address: e.target.value }))}
                  />
                </FieldLabel>
              </div>
            </div>
          )}

          <FieldLabel label="Notes (encrypted)">
            <Textarea
              rows={2}
              value={formSecret.notes || ''}
              onChange={(e) => setFormSecret((s) => ({ ...s, notes: e.target.value }))}
              placeholder="Recovery hints, backup codes, or private notes…"
            />
          </FieldLabel>

          <label className="flex items-center gap-2 text-xs" style={{ color: 'var(--text-muted)' }}>
            <input
              type="checkbox"
              checked={formFavorite}
              onChange={(e) => setFormFavorite(e.target.checked)}
            />
            Pin to top &amp; prioritize in Home / Wallet Quick Copy
          </label>

          <div className="flex justify-end gap-2 pt-1">
            <Button variant="ghost" size="sm" onClick={closeEditor}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" size="sm">
              <Check className="h-3.5 w-3.5" strokeWidth={1.5} />
              Save Encrypted
            </Button>
          </div>
        </form>
      </ModalFrame>

      {/* Per-Token QR Export Modal (Requires explicit confirmation before displaying secret QR) */}
      <ModalFrame
        open={Boolean(qrExportTarget)}
        onClose={() => {
          setQrExportTarget(null);
          setQrExportConfirmed(false);
          setQrExportDataUrl('');
          setQrExportUri('');
        }}
        ariaLabel="Export 2FA QR code"
        maxWidthClass="max-w-sm"
      >
        {qrExportTarget && (
          <div className="space-y-4 p-5">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-[14px] font-semibold">Transfer 2FA via QR</h3>
              <IconButton
                size="xs"
                aria-label="Close QR export"
                onClick={() => {
                  setQrExportTarget(null);
                  setQrExportConfirmed(false);
                  setQrExportDataUrl('');
                  setQrExportUri('');
                }}
              >
                <X className="h-4 w-4" strokeWidth={1.5} />
              </IconButton>
            </div>
            {!qrExportConfirmed ? (
              <div className="space-y-3">
                <p className="text-xs leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                  Displaying this QR code reveals the raw secret key for{' '}
                  <strong>{qrExportTarget.rec.title}</strong>. Make sure nobody else can view your screen.
                </p>
                <div className="flex justify-end gap-2">
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => setQrExportTarget(null)}
                  >
                    Cancel
                  </Button>
                  <Button variant="primary" size="sm" onClick={() => void revealQrExport()}>
                    Reveal QR Code
                  </Button>
                </div>
              </div>
            ) : (
              <div className="space-y-3 text-center">
                {qrExportDataUrl && (
                  <div className="inline-flex rounded-[8px] border bg-white p-2.5" style={{ borderColor: 'var(--border-hairline)' }}>
                    <img src={qrExportDataUrl} alt={`2FA QR for ${qrExportTarget.rec.title}`} className="h-48 w-48" />
                  </div>
                )}
                <p className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                  Scan with any Authenticator app on your second device.
                </p>
                <div className="flex justify-center gap-2">
                  <Button
                    variant="secondary"
                    size="xs"
                    onClick={() => void handleCopy('otpauth URI', qrExportUri, true)}
                  >
                    <Copy className="h-3 w-3" strokeWidth={1.5} />
                    Copy URI
                  </Button>
                </div>
              </div>
            )}
          </div>
        )}
      </ModalFrame>

      {/* Encrypted Authenticator Migration Modal */}
      <ModalFrame
        open={migrateOpen}
        onClose={() => {
          setMigrateOpen(false);
          setMigratePassphrase('');
          setMigrateConfirmPass('');
          setMigratePreview(null);
        }}
        ariaLabel="Authenticator encrypted migration"
        maxWidthClass="max-w-md"
      >
        <div className="space-y-4 p-5">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-[14px] font-semibold">Encrypted 2FA Migration</h3>
            <IconButton size="xs" aria-label="Close migration" onClick={() => setMigrateOpen(false)}>
              <X className="h-4 w-4" strokeWidth={1.5} />
            </IconButton>
          </div>

          <SegmentedControl<'export' | 'import'>
            fullWidth
            value={migrateMode}
            onChange={(m) => {
              setMigrateMode(m);
              setMigratePassphrase('');
              setMigrateConfirmPass('');
              setMigratePreview(null);
            }}
            options={[
              { value: 'export', label: 'Export Encrypted' },
              { value: 'import', label: 'Import Bundle' },
            ]}
          />

          {migrateMode === 'export' ? (
            <form onSubmit={(e) => void handleExportMigrationBundle(e)} className="space-y-3">
              <p className="text-xs leading-relaxed" style={{ color: 'var(--text-muted)' }}>
                Encrypts {otpRecords.length} token{otpRecords.length === 1 ? '' : 's'} with PBKDF2-SHA256 (600k iterations) + AES-256-GCM before downloading.
              </p>
              <FieldLabel label="Migration passphrase (min 8 chars)">
                <Input
                  type="password"
                  value={migratePassphrase}
                  onChange={(e) => setMigratePassphrase(e.target.value)}
                  placeholder="Strong migration passphrase"
                />
              </FieldLabel>
              <FieldLabel label="Confirm passphrase">
                <Input
                  type="password"
                  value={migrateConfirmPass}
                  onChange={(e) => setMigrateConfirmPass(e.target.value)}
                  placeholder="Repeat passphrase"
                />
              </FieldLabel>
              <div className="flex justify-end gap-2 pt-1">
                <Button variant="ghost" size="sm" onClick={() => setMigrateOpen(false)}>
                  Cancel
                </Button>
                <Button type="submit" variant="primary" size="sm" disabled={migrateWorking}>
                  <Download className="h-3.5 w-3.5" strokeWidth={1.5} />
                  {migrateWorking ? 'Encrypting…' : 'Export .afnoauth.json'}
                </Button>
              </div>
            </form>
          ) : (
            <div className="space-y-3">
              <input
                ref={migrateFileRef}
                type="file"
                accept=".json,.afnoauth.json,application/json"
                className="hidden"
                onChange={(e) => void handleSelectMigrationFile(e)}
              />
              <Button variant="secondary" size="sm" fullWidth onClick={() => migrateFileRef.current?.click()}>
                <Upload className="h-3.5 w-3.5" strokeWidth={1.5} />
                {migrateFileName ? migrateFileName : 'Choose .afnoauth.json Bundle'}
              </Button>
              <FieldLabel label="Decryption passphrase">
                <Input
                  type="password"
                  value={migratePassphrase}
                  onChange={(e) => setMigratePassphrase(e.target.value)}
                  placeholder="Enter migration passphrase"
                />
              </FieldLabel>
              {migratePreview && (
                <div
                  className="max-h-40 divide-y overflow-y-auto rounded-[6px] border"
                  style={{ borderColor: 'var(--border-hairline)', backgroundColor: 'var(--bg-rail)' }}
                >
                  {migratePreview.map((entry, idx) => (
                    <div key={idx} className="flex items-center justify-between px-3 py-2 text-xs">
                      <span className="truncate font-medium">{entry.title}</span>
                      <span className="font-mono-tabular shrink-0 text-[11px]" style={{ color: 'var(--text-faint)' }}>
                        {entry.type.toUpperCase()} · {entry.digits}d
                      </span>
                    </div>
                  ))}
                </div>
              )}
              <div className="flex justify-end gap-2 pt-1">
                <Button variant="ghost" size="sm" onClick={() => setMigrateOpen(false)}>
                  Cancel
                </Button>
                {migratePreview ? (
                  <Button
                    variant="primary"
                    size="sm"
                    disabled={migrateWorking}
                    onClick={() => void handleConfirmMigrationImport()}
                  >
                    Save {migratePreview.length} Tokens
                  </Button>
                ) : (
                  <Button
                    variant="primary"
                    size="sm"
                    disabled={migrateWorking || !migrateFileJson}
                    onClick={() => void handleDecryptMigrationFile()}
                  >
                    {migrateWorking ? 'Decrypting…' : 'Decrypt & Preview'}
                  </Button>
                )}
              </div>
            </div>
          )}
        </div>
      </ModalFrame>

      {/* Bitwarden / CSV Import Preview Modal */}
      <ModalFrame
        open={importOpen}
        onClose={() => setImportOpen(false)}
        ariaLabel="Preview autofill import"
        maxWidthClass="max-w-md"
      >
        <div className="space-y-4 p-5">
          <h3 className="text-[14px] font-semibold">Confirm Encrypted Import</h3>
          {importPreview && (
            <div className="space-y-2 text-xs" style={{ color: 'var(--text-secondary)' }}>
              <p>
                Detected <strong className="font-mono-tabular">{importPreview.items.length}</strong> entries
                ({importPreview.format}). All secrets will be encrypted locally before saving to{' '}
                <strong>{activeMode === 'work' ? 'Work' : 'Self'}</strong> mode.
              </p>
              <div
                className="max-h-48 divide-y overflow-y-auto rounded-[6px] border"
                style={{ borderColor: 'var(--border-hairline)', backgroundColor: 'var(--bg-rail)' }}
              >
                {importPreview.items.slice(0, 20).map((it, i) => (
                  <div key={i} className="flex items-center justify-between gap-2 px-3 py-2 text-[11.5px]">
                    <span className="truncate font-medium">{it.title}</span>
                    <span className="shrink-0" style={{ color: 'var(--text-faint)' }}>
                      {it.kind}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}
          <div className="flex justify-end gap-2">
            <Button variant="ghost" size="sm" onClick={() => setImportOpen(false)}>
              Cancel
            </Button>
            <Button variant="primary" size="sm" onClick={() => void handleConfirmImport()}>
              Encrypt &amp; Import
            </Button>
          </div>
        </div>
      </ModalFrame>
    </div>
  );
};
