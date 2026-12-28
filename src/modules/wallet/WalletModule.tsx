/**
 * @file WalletModule.tsx
 * @description Afno Wallet — tactile stacked cards, loyalty/boarding/event passes with
 * scannable QR and Code 128B barcodes, payment QR links, encrypted receipts & recurring
 * bills, Vault card reference linking, and Apple .pkpass / Google Wallet JSON export.
 *
 * Truthful web-wallet posture: browsers cannot expose native Apple Pay / Google Pay
 * Secure Element NFC tap-to-pay directly, so payment cards stay strictly as Vault-linked
 * references while barcodes, QR payment links, passes, and receipts work 100% locally.
 */

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import QRCode from 'qrcode';
import {
  CreditCard,
  Download,
  Eye,
  EyeOff,
  Lock,
  Maximize2,
  Pin,
  Plus,
  QrCode,
  Receipt,
  ShieldCheck,
  Ticket,
  Trash2,
  Wallet,
  X,
} from 'lucide-react';
import {
  Button,
  EmptyState,
  FieldLabel,
  IconButton,
  Input,
  MetaLine,
  ModalFrame,
  SegmentedControl,
  SurfaceCard,
  Textarea,
} from '../../components/ui/primitives';
import { copySensitiveText } from '../../core/clipboard';
import { randomId } from '../../core/crypto';
import { db } from '../../core/db';
import { safeDbQuery, useMountedRef } from '../../core/safeAsync';
import { downloadTextFile } from '../../core/selfHost';
import { decryptVaultSecret, type VaultSecretPayload } from '../../core/vaultAutofill';
import { filterByVault, getActiveMode, getActiveVaultId } from '../../core/vaultScope';
import {
  WALLET_THEME_STYLES,
  buildGoogleWalletExportJson,
  buildPaymentUri,
  buildPkpassExportJson,
  encodeCode128B,
  type PaymentLinkKind,
} from '../../core/walletBarcodes';
import { AuthenticatorQuickCopyStrip } from '../../components/AuthenticatorQuickCopyStrip';
import type {
  HarnessPrefs,
  VaultItemRecord,
  VaultRecord,
  WalletBarcodeFormat,
  WalletCardTheme,
  WalletPassCategory,
  WalletPassRecord,
  WalletReceiptRecord,
} from '../../core/types';

interface WalletModuleProps {
  vault?: VaultRecord | null;
  prefs: HarnessPrefs;
  onOpenVaultAutofill?: () => void;
  onBreadcrumbChange: (label: string) => void;
  onNotify: (msg: string, tone?: 'neutral' | 'ok' | 'warn' | 'err') => void;
}

type WalletTab = 'deck' | 'passes' | 'links' | 'receipts';

const CATEGORY_LABELS: Record<WalletPassCategory, string> = {
  payment_card: 'Card Reference',
  boarding_pass: 'Boarding Pass',
  event_ticket: 'Event Ticket',
  loyalty: 'Loyalty Card',
  transit: 'Transit Pass',
  membership: 'Membership',
  payment_link: 'Payment Link',
};

const CURRENCIES = ['USD', 'NPR', 'INR', 'EUR', 'GBP', 'AUD', 'JPY'];

const Code128Svg: React.FC<{ value: string; height?: number }> = ({ value, height = 84 }) => {
  const encoded = useMemo(() => encodeCode128B(value), [value]);
  return (
    <div className="flex flex-col items-center rounded-[8px] bg-white px-3 py-3 text-neutral-900">
      <svg
        viewBox={`0 0 ${encoded.totalModules} ${height}`}
        className="w-full max-w-[300px]"
        style={{ height }}
        role="img"
        aria-label={`Code 128 barcode for ${encoded.value}`}
        preserveAspectRatio="none"
      >
        <rect x="0" y="0" width={encoded.totalModules} height={height} fill="#ffffff" />
        {encoded.bars.map((bar, idx) => (
          <rect key={idx} x={bar.x} y={6} width={bar.width} height={height - 12} fill="#111318" />
        ))}
      </svg>
      <span className="font-mono-tabular mt-1.5 text-[11px] tracking-[0.12em] text-neutral-700">
        {encoded.value}
      </span>
    </div>
  );
};

export const WalletModule: React.FC<WalletModuleProps> = ({
  vault,
  prefs,
  onOpenVaultAutofill,
  onBreadcrumbChange,
  onNotify,
}) => {
  const [tab, setTab] = useState<WalletTab>('deck');
  const [passes, setPasses] = useState<WalletPassRecord[]>([]);
  const [receipts, setReceipts] = useState<WalletReceiptRecord[]>([]);
  const [vaultCards, setVaultCards] = useState<VaultItemRecord[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [activeQrUrl, setActiveQrUrl] = useState('');
  const [presentModalPass, setPresentModalPass] = useState<WalletPassRecord | null>(null);
  const [presentQrUrl, setPresentQrUrl] = useState('');

  // Vault card gated reveal
  const [revealedCard, setRevealedCard] = useState<VaultSecretPayload | null>(null);
  const [revealingCard, setRevealingCard] = useState(false);

  // Add pass modal
  const [showAddPass, setShowAddPass] = useState(false);
  const [passCategory, setPassCategory] = useState<WalletPassCategory>('loyalty');
  const [passTitle, setPassTitle] = useState('');
  const [passIssuer, setPassIssuer] = useState('');
  const [passHolder, setPassHolder] = useState('');
  const [passTheme, setPassTheme] = useState<WalletCardTheme>('indigo');
  const [passLast4, setPassLast4] = useState('');
  const [passExpiry, setPassExpiry] = useState('');
  const [passBarcodeFmt, setPassBarcodeFmt] = useState<WalletBarcodeFormat>('qr');
  const [passBarcodeVal, setPassBarcodeVal] = useState('');
  const [passLinkedCardId, setPassLinkedCardId] = useState('');
  const [passMetaKey, setPassMetaKey] = useState('Seat / ID');
  const [passMetaVal, setPassMetaVal] = useState('');
  // Payment link builder fields
  const [payKind, setPayKind] = useState<PaymentLinkKind>('upi');
  const [payTarget, setPayTarget] = useState('');
  const [payAmount, setPayAmount] = useState('');
  const [payCurrency, setPayCurrency] = useState('USD');

  // Add receipt modal
  const [showAddReceipt, setShowAddReceipt] = useState(false);
  const [rcMerchant, setRcMerchant] = useState('');
  const [rcAmount, setRcAmount] = useState('');
  const [rcCurrency, setRcCurrency] = useState('USD');
  const [rcDate, setRcDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [rcCategory, setRcCategory] = useState('Software');
  const [rcCycle, setRcCycle] = useState<'none' | 'monthly' | 'yearly'>('none');
  const [rcNextDue, setRcNextDue] = useState('');
  const [rcNotes, setRcNotes] = useState('');

  const mountedRef = useMountedRef();
  const mode = getActiveMode();

  const loadWallet = useCallback(async () => {
    const [rawPasses, rawReceipts, rawItems] = await Promise.all([
      safeDbQuery(() => db.walletPasses.orderBy('updatedAt').reverse().toArray(), [], 'wallet.passes'),
      safeDbQuery(() => db.walletReceipts.orderBy('date').reverse().toArray(), [], 'wallet.receipts'),
      safeDbQuery(() => db.vaultItems.orderBy('updatedAt').reverse().toArray(), [], 'wallet.vaultCards'),
    ]);
    if (!mountedRef.current) return;
    const pList = filterByVault(rawPasses).sort((a, b) => {
      if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
      return b.updatedAt - a.updatedAt;
    });
    const rList = filterByVault(rawReceipts);
    const vCards = filterByVault(rawItems).filter((i) => i.kind === 'card');
    setPasses(pList);
    setReceipts(rList);
    setVaultCards(vCards);
    setSelectedId((cur) => (cur && pList.some((p) => p.id === cur) ? cur : pList[0]?.id ?? null));
  }, [mountedRef]);

  useEffect(() => {
    onBreadcrumbChange(mode === 'work' ? 'Work Wallet' : 'Personal Wallet');
    void loadWallet();
  }, [mode, onBreadcrumbChange, loadWallet]);

  const visiblePasses = useMemo(() => {
    if (tab === 'passes') {
      return passes.filter((p) => p.category !== 'payment_card' && p.category !== 'payment_link');
    }
    if (tab === 'links') {
      return passes.filter((p) => p.category === 'payment_link');
    }
    return passes;
  }, [passes, tab]);

  const activePass = useMemo(
    () => visiblePasses.find((p) => p.id === selectedId) ?? visiblePasses[0] ?? null,
    [visiblePasses, selectedId]
  );

  // Reset revealed Vault card when active pass changes
  useEffect(() => {
    setRevealedCard(null);
  }, [activePass?.id]);

  // Render QR preview for active pass
  useEffect(() => {
    if (!activePass?.barcodeValue || activePass.barcodeFormat === 'none' || activePass.barcodeFormat === 'code128') {
      setActiveQrUrl('');
      return;
    }
    let cancelled = false;
    void QRCode.toDataURL(activePass.barcodeValue, {
      margin: 1,
      width: 240,
      color: { dark: '#111318', light: '#FFFFFF' },
    })
      .then((url) => {
        if (!cancelled) setActiveQrUrl(url);
      })
      .catch(() => {
        if (!cancelled) setActiveQrUrl('');
      });
    return () => {
      cancelled = true;
    };
  }, [activePass?.id, activePass?.barcodeValue, activePass?.barcodeFormat]);

  // Render QR for fullscreen presentation modal
  useEffect(() => {
    if (!presentModalPass?.barcodeValue || presentModalPass.barcodeFormat === 'code128' || presentModalPass.barcodeFormat === 'none') {
      setPresentQrUrl('');
      return;
    }
    let cancelled = false;
    void QRCode.toDataURL(presentModalPass.barcodeValue, {
      margin: 2,
      width: 320,
      color: { dark: '#111318', light: '#FFFFFF' },
    })
      .then((url) => {
        if (!cancelled) setPresentQrUrl(url);
      })
      .catch(() => {
        if (!cancelled) setPresentQrUrl('');
      });
    return () => {
      cancelled = true;
    };
  }, [presentModalPass]);

  const handleRevealVaultCard = async (pass: WalletPassRecord) => {
    if (revealedCard) {
      setRevealedCard(null);
      return;
    }
    if (!pass.linkedVaultCardId) return;
    const item = vaultCards.find((c) => c.id === pass.linkedVaultCardId);
    if (!item) {
      onNotify('Linked Vault card was removed or lives in the other workspace mode.', 'warn');
      return;
    }
    setRevealingCard(true);
    try {
      const payload = await decryptVaultSecret(item.encryptedPayloadB64, item.ivB64);
      setRevealedCard(payload);
    } catch {
      onNotify('Could not decrypt linked Vault card. Unlock your vault first.', 'err');
    } finally {
      setRevealingCard(false);
    }
  };

  const resetPassForm = () => {
    setPassTitle('');
    setPassIssuer('');
    setPassHolder('');
    setPassLast4('');
    setPassExpiry('');
    setPassBarcodeVal('');
    setPassLinkedCardId('');
    setPassMetaVal('');
    setPayTarget('');
    setPayAmount('');
  };

  const handleSavePass = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!passTitle.trim()) {
      onNotify('Enter a title for this card or pass.', 'warn');
      return;
    }
    const now = Date.now();
    let finalBarcodeVal = passBarcodeVal.trim();
    let finalBarcodeFmt: WalletBarcodeFormat = passBarcodeFmt;
    const metadata: Record<string, string> = {};

    if (passCategory === 'payment_link') {
      const uri = buildPaymentUri({
        kind: payKind,
        target: payTarget,
        label: passTitle,
        amount: payAmount,
        currency: payCurrency,
      });
      if (!uri) {
        onNotify('Enter a payment ID, UPI address, or link.', 'warn');
        return;
      }
      finalBarcodeVal = uri;
      finalBarcodeFmt = 'qr';
      metadata.Method = payKind.toUpperCase();
      metadata.URI = uri;
    } else if (passMetaKey.trim() && passMetaVal.trim()) {
      metadata[passMetaKey.trim()] = passMetaVal.trim();
    }

    const linkedCard = passLinkedCardId ? vaultCards.find((c) => c.id === passLinkedCardId) : undefined;
    const derivedLast4 =
      passLast4.replace(/\D/g, '').slice(-4) ||
      linkedCard?.subtitle?.match(/(\d{4})/)?.[1] ||
      undefined;

    const record: WalletPassRecord = {
      id: `wp_${randomId(8)}`,
      category: passCategory,
      issuer: passIssuer.trim() || (passCategory === 'payment_link' ? payKind.toUpperCase() : 'Personal'),
      title: passTitle.trim(),
      holderName: passHolder.trim() || undefined,
      visualTheme: passTheme,
      maskedLast4: derivedLast4,
      expiryLabel: passExpiry.trim() || undefined,
      linkedVaultCardId: passLinkedCardId || undefined,
      barcodeFormat: finalBarcodeFmt,
      barcodeValue: finalBarcodeVal || undefined,
      metadata,
      pinned: false,
      createdAt: now,
      updatedAt: now,
      vaultId: getActiveVaultId(),
    };

    await db.walletPasses.put(record);
    resetPassForm();
    setShowAddPass(false);
    setSelectedId(record.id);
    await loadWallet();
    onNotify(`Added "${record.title}" to Afno Wallet.`, 'ok');
  };

  const handleTogglePin = async (pass: WalletPassRecord) => {
    await db.walletPasses.update(pass.id, { pinned: !pass.pinned, updatedAt: Date.now() });
    await loadWallet();
  };

  const handleDeletePass = async (pass: WalletPassRecord) => {
    await db.walletPasses.delete(pass.id);
    setRevealedCard(null);
    await loadWallet();
    onNotify(`Removed "${pass.title}" from Wallet.`, 'neutral');
  };

  const handleExportPkpass = (pass: WalletPassRecord) => {
    downloadTextFile(`${pass.title.toLowerCase().replace(/[^a-z0-9]+/g, '-')}.pass.json`, buildPkpassExportJson(pass), 'application/json');
    onNotify('Downloaded unsigned Apple Wallet pass.json draft.', 'ok');
  };

  const handleExportGoogleWallet = (pass: WalletPassRecord) => {
    downloadTextFile(`${pass.title.toLowerCase().replace(/[^a-z0-9]+/g, '-')}.gwallet.json`, buildGoogleWalletExportJson(pass), 'application/json');
    onNotify('Downloaded Google Wallet GenericObject JSON draft.', 'ok');
  };

  const handleSaveReceipt = async (e: React.FormEvent) => {
    e.preventDefault();
    const amountNum = Number(rcAmount);
    if (!rcMerchant.trim() || !Number.isFinite(amountNum) || amountNum < 0) {
      onNotify('Enter a merchant name and valid amount.', 'warn');
      return;
    }
    const now = Date.now();
    const rec: WalletReceiptRecord = {
      id: `wr_${randomId(8)}`,
      merchant: rcMerchant.trim(),
      amount: amountNum,
      currency: rcCurrency,
      date: rcDate || new Date().toISOString().slice(0, 10),
      category: rcCategory.trim() || 'General',
      notes: rcNotes.trim() || undefined,
      recurringCycle: rcCycle,
      nextDueDate: rcCycle !== 'none' ? rcNextDue || undefined : undefined,
      createdAt: now,
      updatedAt: now,
      vaultId: getActiveVaultId(),
    };
    await db.walletReceipts.put(rec);
    setRcMerchant('');
    setRcAmount('');
    setRcNotes('');
    setRcNextDue('');
    setRcCycle('none');
    setShowAddReceipt(false);
    await loadWallet();
    onNotify(`Logged receipt for ${rec.merchant}.`, 'ok');
  };

  const handleDeleteReceipt = async (id: string) => {
    await db.walletReceipts.delete(id);
    await loadWallet();
    onNotify('Receipt removed.', 'neutral');
  };

  const totalsByCurrency = useMemo(() => {
    const map = new Map<string, number>();
    for (const r of receipts) {
      map.set(r.currency, (map.get(r.currency) ?? 0) + r.amount);
    }
    return Array.from(map.entries());
  }, [receipts]);

  const upcomingBills = useMemo(() => {
    const today = new Date().toISOString().slice(0, 10);
    return receipts
      .filter((r) => r.recurringCycle !== 'none' && r.nextDueDate && r.nextDueDate >= today)
      .sort((a, b) => (a.nextDueDate || '').localeCompare(b.nextDueDate || ''));
  }, [receipts]);

  return (
    <div className="h-full w-full overflow-y-auto px-3.5 py-5 sm:p-6 lg:p-8">
      <div className="mx-auto max-w-6xl space-y-6 nw-animate-in">
        {/* Header */}
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <h2
              className="flex items-center gap-2 text-[19px] font-semibold tracking-[-0.024em]"
              style={{ color: 'var(--text-primary)' }}
            >
              <Wallet className="h-4.5 w-4.5" strokeWidth={1.5} style={{ color: 'var(--accent)' }} />
              Afno Wallet
            </h2>
            <p className="mt-1 text-xs" style={{ color: 'var(--text-muted)' }}>
              {mode === 'work' ? 'Work' : 'Personal'} cards, optical passes, payment QR links, and encrypted receipts.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="secondary"
              size="sm"
              onClick={() => {
                setShowAddReceipt(true);
              }}
            >
              <Receipt className="h-3.5 w-3.5" strokeWidth={1.5} />
              Log Receipt
            </Button>
            <Button
              variant="primary"
              size="sm"
              onClick={() => {
                setPassCategory(tab === 'links' ? 'payment_link' : tab === 'passes' ? 'boarding_pass' : 'loyalty');
                setShowAddPass(true);
              }}
            >
              <Plus className="h-3.5 w-3.5" strokeWidth={1.5} />
              Add Card / Pass
            </Button>
          </div>
        </div>

        {/* Navigation Segmented Bar */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <SegmentedControl<WalletTab>
            ariaLabel="Wallet views"
            value={tab}
            onChange={setTab}
            options={[
              { value: 'deck', label: `All (${passes.length})` },
              { value: 'passes', label: 'Passes & Loyalty' },
              { value: 'links', label: 'Payment QR Links' },
              { value: 'receipts', label: `Receipts (${receipts.length})` },
            ]}
          />
          <p className="flex items-center gap-1.5 text-[11px]" style={{ color: 'var(--text-faint)' }}>
            <ShieldCheck className="h-3.5 w-3.5 shrink-0" strokeWidth={1.5} />
            Browser web wallet · full PAN/CVV stay encrypted in Vault
          </p>
        </div>

        {/* 1-Tap 2FA Authenticator Quick Copy Strip */}
        <AuthenticatorQuickCopyStrip
          vault={vault}
          compact
          clearSeconds={prefs.clipboardClearSeconds ?? 30}
          onOpenAuthenticator={onOpenVaultAutofill}
          onNotify={onNotify}
        />

        {tab === 'receipts' ? (
          <div className="space-y-5">
            {/* Totals Row */}
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <SurfaceCard className="p-4">
                <p className="text-[11px]" style={{ color: 'var(--text-faint)' }}>Logged receipts</p>
                <p className="font-mono-tabular mt-1 text-[22px] font-semibold">{receipts.length}</p>
              </SurfaceCard>
              <SurfaceCard className="p-4">
                <p className="text-[11px]" style={{ color: 'var(--text-faint)' }}>Total tracked</p>
                <p className="font-mono-tabular mt-1 text-[20px] font-semibold">
                  {totalsByCurrency.length === 0
                    ? '0.00'
                    : totalsByCurrency.map(([cur, amt]) => `${cur} ${amt.toFixed(2)}`).join(' · ')}
                </p>
              </SurfaceCard>
              <SurfaceCard className="p-4">
                <p className="text-[11px]" style={{ color: 'var(--text-faint)' }}>Upcoming recurring</p>
                <p className="font-mono-tabular mt-1 text-[22px] font-semibold">
                  {upcomingBills.length}
                </p>
              </SurfaceCard>
            </div>

            {receipts.length === 0 ? (
              <EmptyState
                icon={<Receipt className="h-4 w-4" strokeWidth={1.5} />}
                title="No receipts or bills yet"
                description="Track purchases, software renewals, and utility bills strictly inside this workspace mode."
                action={
                  <Button variant="primary" size="sm" onClick={() => setShowAddReceipt(true)}>
                    <Plus className="h-3.5 w-3.5" strokeWidth={1.5} />
                    Log First Receipt
                  </Button>
                }
              />
            ) : (
              <SurfaceCard className="overflow-hidden p-0">
                <div className="divide-y" style={{ borderColor: 'var(--border-hairline)' }}>
                  {receipts.map((r) => (
                    <div
                      key={r.id}
                      className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-xs"
                      style={{ borderColor: 'var(--border-hairline)' }}
                    >
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-[13px] font-medium" style={{ color: 'var(--text-primary)' }}>
                          {r.merchant}
                        </p>
                        <MetaLine
                          mono
                          className="mt-0.5"
                          items={[
                            r.date,
                            r.category,
                            r.recurringCycle !== 'none'
                              ? `Repeats ${r.recurringCycle}${r.nextDueDate ? ` · next ${r.nextDueDate}` : ''}`
                              : null,
                          ].filter(Boolean) as string[]}
                        />
                        {r.notes && (
                          <p className="mt-1 text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                            {r.notes}
                          </p>
                        )}
                      </div>
                      <div className="flex items-center gap-3">
                        <span className="font-mono-tabular text-[13.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                          {r.currency} {r.amount.toFixed(2)}
                        </span>
                        <IconButton
                          size="xs"
                          aria-label={`Delete receipt ${r.merchant}`}
                          onClick={() => void handleDeleteReceipt(r.id)}
                        >
                          <Trash2 className="h-3.5 w-3.5" strokeWidth={1.5} />
                        </IconButton>
                      </div>
                    </div>
                  ))}
                </div>
              </SurfaceCard>
            )}
          </div>
        ) : visiblePasses.length === 0 ? (
          <EmptyState
            icon={tab === 'links' ? <QrCode className="h-4 w-4" strokeWidth={1.5} /> : <Ticket className="h-4 w-4" strokeWidth={1.5} />}
            title={tab === 'links' ? 'No payment QR links yet' : 'Your wallet stack is empty'}
            description="Add loyalty cards, boarding passes, event tickets, UPI/PayPal QR links, or reference cards linked to Afno Vault."
            action={
              <Button variant="primary" size="sm" onClick={() => setShowAddPass(true)}>
                <Plus className="h-3.5 w-3.5" strokeWidth={1.5} />
                Add Card or Pass
              </Button>
            }
          />
        ) : (
          <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_360px] xl:grid-cols-[minmax(0,1fr)_400px]">
            {/* Apple / Google Wallet Tactile Overlapping Card Deck */}
            <div className="space-y-4">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                {visiblePasses.map((pass) => {
                  const theme = WALLET_THEME_STYLES[pass.visualTheme] ?? WALLET_THEME_STYLES.obsidian;
                  const isSelected = activePass?.id === pass.id;
                  return (
                    <button
                      key={pass.id}
                      type="button"
                      onClick={() => setSelectedId(pass.id)}
                      className="group relative flex min-h-[168px] w-full flex-col justify-between overflow-hidden rounded-[14px] border p-5 text-left transition-transform duration-150 hover:-translate-y-0.5 active:scale-[0.99]"
                      style={{
                        background: theme.background,
                        borderColor: isSelected ? theme.accent : theme.border,
                        color: theme.text,
                        boxShadow: isSelected
                          ? '0 14px 32px rgba(0,0,0,0.34)'
                          : '0 6px 18px rgba(0,0,0,0.18)',
                      }}
                    >
                      <div className="flex w-full items-start justify-between gap-2">
                        <div className="min-w-0">
                          <p className="truncate text-[11px] font-medium uppercase tracking-[0.06em]" style={{ color: theme.muted }}>
                            {pass.issuer}
                          </p>
                          <h3 className="mt-1 truncate text-[16px] font-semibold tracking-[-0.02em]">
                            {pass.title}
                          </h3>
                        </div>
                        <span className="shrink-0 opacity-85">
                          {pass.category === 'payment_card' ? (
                            <CreditCard className="h-4.5 w-4.5" strokeWidth={1.5} />
                          ) : pass.category === 'payment_link' ? (
                            <QrCode className="h-4.5 w-4.5" strokeWidth={1.5} />
                          ) : (
                            <Ticket className="h-4.5 w-4.5" strokeWidth={1.5} />
                          )}
                        </span>
                      </div>

                      <div className="mt-5 flex items-end justify-between gap-3">
                        <div className="min-w-0">
                          <p className="text-[10.5px] uppercase tracking-[0.05em]" style={{ color: theme.muted }}>
                            {CATEGORY_LABELS[pass.category]}
                          </p>
                          <p className="font-mono-tabular mt-0.5 truncate text-[13px] font-medium">
                            {pass.maskedLast4 ? `•••• ${pass.maskedLast4}` : pass.holderName || 'Tap to inspect'}
                          </p>
                        </div>
                        <div className="flex items-center gap-2">
                          {pass.expiryLabel && (
                            <span className="font-mono-tabular text-[11.5px]" style={{ color: theme.muted }}>
                              {pass.expiryLabel}
                            </span>
                          )}
                          {pass.pinned && <Pin className="h-3.5 w-3.5" strokeWidth={1.75} style={{ color: theme.accent }} />}
                        </div>
                      </div>
                    </button>
                  );
                })}
              </div>

              <div
                className="rounded-[8px] border px-4 py-3 text-[11.5px] leading-relaxed"
                style={{ borderColor: 'var(--border-hairline)', backgroundColor: 'var(--bg-rail)', color: 'var(--text-muted)' }}
              >
                Web browsers do not expose Secure Element NFC tap-to-pay. Keep card numbers encrypted in{' '}
                {onOpenVaultAutofill ? (
                  <button
                    type="button"
                    onClick={onOpenVaultAutofill}
                    className="font-medium underline underline-offset-2"
                    style={{ color: 'var(--accent)' }}
                  >
                    Vault Autofill
                  </button>
                ) : (
                  'Vault Autofill'
                )}
                , and use Wallet for scannable barcodes, payment QR links, receipts, and Apple/Google Wallet pass drafts.
              </div>
            </div>

            {/* Active Pass Inspector & Barcode Presentation */}
            {activePass && (
              <SurfaceCard className="h-fit space-y-4 p-5">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <p className="text-[11px] font-medium uppercase tracking-[0.05em]" style={{ color: 'var(--text-faint)' }}>
                      {CATEGORY_LABELS[activePass.category]}
                    </p>
                    <h3 className="mt-0.5 truncate text-[16px] font-semibold">{activePass.title}</h3>
                    <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
                      {activePass.issuer}
                    </p>
                  </div>
                  <div className="flex items-center gap-1">
                    <IconButton
                      size="sm"
                      aria-label={activePass.pinned ? 'Unpin pass' : 'Pin pass'}
                      onClick={() => void handleTogglePin(activePass)}
                    >
                      <Pin
                        className="h-3.5 w-3.5"
                        strokeWidth={1.5}
                        style={{ color: activePass.pinned ? 'var(--accent)' : undefined }}
                      />
                    </IconButton>
                    <IconButton
                      size="sm"
                      aria-label={`Remove ${activePass.title}`}
                      onClick={() => void handleDeletePass(activePass)}
                    >
                      <Trash2 className="h-3.5 w-3.5" strokeWidth={1.5} />
                    </IconButton>
                  </div>
                </div>

                {/* Barcode / QR Display */}
                {activePass.barcodeFormat !== 'none' && activePass.barcodeValue && (
                  <div className="space-y-2 border-t pt-4" style={{ borderColor: 'var(--border-hairline)' }}>
                    {activePass.barcodeFormat === 'code128' ? (
                      <Code128Svg value={activePass.barcodeValue} height={74} />
                    ) : activeQrUrl ? (
                      <div className="flex flex-col items-center rounded-[8px] bg-white p-3">
                        <img
                          src={activeQrUrl}
                          alt={`QR code for ${activePass.title}`}
                          className="h-44 w-44 rounded-[4px]"
                        />
                        {activePass.barcodeFormat !== 'qr' && (
                          <span className="mt-1.5 text-[10.5px] text-neutral-600">
                            Displayed as QR fallback ({activePass.barcodeFormat.toUpperCase()} payload preserved on export)
                          </span>
                        )}
                      </div>
                    ) : null}
                    <Button
                      variant="primary"
                      size="sm"
                      fullWidth
                      onClick={() => setPresentModalPass(activePass)}
                    >
                      <Maximize2 className="h-3.5 w-3.5" strokeWidth={1.5} />
                      Present Full-Screen Barcode
                    </Button>
                  </div>
                )}

                {/* Linked Vault Card Gated Reveal */}
                {activePass.linkedVaultCardId && (
                  <div className="border-t pt-4 space-y-2.5" style={{ borderColor: 'var(--border-hairline)' }}>
                    <div className="flex items-center justify-between gap-2">
                      <span className="flex items-center gap-1.5 text-xs font-medium">
                        <Lock className="h-3.5 w-3.5" strokeWidth={1.5} style={{ color: 'var(--accent)' }} />
                        Linked Vault Card
                      </span>
                      <Button
                        size="xs"
                        variant="secondary"
                        disabled={revealingCard}
                        onClick={() => void handleRevealVaultCard(activePass)}
                      >
                        {revealedCard ? (
                          <EyeOff className="h-3 w-3" strokeWidth={1.5} />
                        ) : (
                          <Eye className="h-3 w-3" strokeWidth={1.5} />
                        )}
                        {revealingCard ? 'Decrypting…' : revealedCard ? 'Hide' : 'Reveal'}
                      </Button>
                    </div>
                    {revealedCard ? (
                      <div
                        className="rounded-[6px] border p-3 text-xs space-y-1.5 font-mono-tabular"
                        style={{ borderColor: 'var(--border-strong)', backgroundColor: 'var(--bg-rail)' }}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span>{revealedCard.cardNumber || '—'}</span>
                          {revealedCard.cardNumber && (
                            <Button
                              size="xs"
                              variant="ghost"
                              onClick={() => {
                                void copySensitiveText(
                                  revealedCard.cardNumber || '',
                                  prefs.clipboardClearSeconds ?? 30,
                                  () => onNotify('Clipboard cleared.', 'neutral')
                                );
                                onNotify('Card number copied (auto-clears).', 'ok');
                              }}
                            >
                              Copy
                            </Button>
                          )}
                        </div>
                        <div className="flex items-center gap-4 text-[11px]" style={{ color: 'var(--text-muted)' }}>
                          <span>
                            Exp: {revealedCard.expMonth || revealedCard.expYear
                              ? `${revealedCard.expMonth || '••'}/${revealedCard.expYear || '••'}`
                              : '—'}
                          </span>
                          <span>CVV: {revealedCard.cvv || '—'}</span>
                        </div>
                      </div>
                    ) : (
                      <p className="font-mono-tabular text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                        •••• •••• •••• {activePass.maskedLast4 || '••••'} (encrypted at rest)
                      </p>
                    )}
                  </div>
                )}

                {/* Metadata */}
                {Object.keys(activePass.metadata || {}).length > 0 && (
                  <dl className="space-y-2 border-t pt-4 text-xs" style={{ borderColor: 'var(--border-hairline)' }}>
                    {Object.entries(activePass.metadata).map(([k, v]) => (
                      <div key={k} className="flex items-start justify-between gap-3">
                        <dt style={{ color: 'var(--text-faint)' }}>{k}</dt>
                        <dd className="font-mono-tabular min-w-0 max-w-[65%] break-all text-right sm:max-w-[220px]" style={{ color: 'var(--text-primary)' }}>
                          {v}
                        </dd>
                      </div>
                    ))}
                  </dl>
                )}

                {/* Apple / Google Wallet Export Bridge */}
                <div className="grid grid-cols-2 gap-2 border-t pt-4" style={{ borderColor: 'var(--border-hairline)' }}>
                  <Button variant="secondary" size="xs" onClick={() => handleExportPkpass(activePass)}>
                    <Download className="h-3 w-3" strokeWidth={1.5} />
                    .pkpass JSON
                  </Button>
                  <Button variant="secondary" size="xs" onClick={() => handleExportGoogleWallet(activePass)}>
                    <Download className="h-3 w-3" strokeWidth={1.5} />
                    Google Wallet
                  </Button>
                </div>
              </SurfaceCard>
            )}
          </div>
        )}
      </div>

      {/* High-Contrast Fullscreen Barcode Presentation Modal */}
      <ModalFrame
        open={Boolean(presentModalPass)}
        onClose={() => setPresentModalPass(null)}
        ariaLabel="Full-screen pass barcode"
        maxWidthClass="max-w-sm"
      >
        {presentModalPass && (
          <div className="bg-white p-6 text-center text-neutral-900 space-y-4">
            <div className="flex items-start justify-between gap-2 text-left">
              <div>
                <p className="text-[11px] font-medium uppercase tracking-[0.06em] text-neutral-500">
                  {presentModalPass.issuer}
                </p>
                <h3 className="text-[17px] font-semibold text-neutral-900">{presentModalPass.title}</h3>
              </div>
              <button
                type="button"
                onClick={() => setPresentModalPass(null)}
                aria-label="Close barcode view"
                className="rounded-md p-1.5 text-neutral-500 hover:bg-neutral-100"
              >
                <X className="h-4 w-4" strokeWidth={1.75} />
              </button>
            </div>
            {presentModalPass.barcodeFormat === 'code128' && presentModalPass.barcodeValue ? (
              <Code128Svg value={presentModalPass.barcodeValue} height={116} />
            ) : presentQrUrl ? (
              <img
                src={presentQrUrl}
                alt={`Scannable QR code for ${presentModalPass.title}`}
                className="mx-auto h-64 w-64"
              />
            ) : null}
            <p className="font-mono-tabular break-all text-[11px] text-neutral-600">
              {presentModalPass.barcodeValue}
            </p>
          </div>
        )}
      </ModalFrame>

      {/* Add Card / Pass Modal */}
      <ModalFrame
        open={showAddPass}
        onClose={() => setShowAddPass(false)}
        ariaLabel="Add card or pass"
        maxWidthClass="max-w-md"
      >
        <form onSubmit={(e) => void handleSavePass(e)} className="p-5 space-y-3.5">
          <div className="flex items-center justify-between">
            <h3 className="text-[14px] font-semibold">Add Card or Pass</h3>
            <IconButton size="xs" onClick={() => setShowAddPass(false)} aria-label="Close">
              <X className="h-3.5 w-3.5" strokeWidth={1.5} />
            </IconButton>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <FieldLabel label="Category">
              <select
                value={passCategory}
                onChange={(e) => setPassCategory(e.target.value as WalletPassCategory)}
                className="h-[34px] w-full rounded-[6px] border px-2.5 text-xs"
                style={{
                  backgroundColor: 'var(--bg-canvas)',
                  borderColor: 'var(--border-hairline)',
                  color: 'var(--text-primary)',
                }}
              >
                {Object.entries(CATEGORY_LABELS).map(([k, label]) => (
                  <option key={k} value={k}>{label}</option>
                ))}
              </select>
            </FieldLabel>
            <FieldLabel label="Card theme">
              <select
                value={passTheme}
                onChange={(e) => setPassTheme(e.target.value as WalletCardTheme)}
                className="h-[34px] w-full rounded-[6px] border px-2.5 text-xs"
                style={{
                  backgroundColor: 'var(--bg-canvas)',
                  borderColor: 'var(--border-hairline)',
                  color: 'var(--text-primary)',
                }}
              >
                <option value="obsidian">Obsidian</option>
                <option value="indigo">Indigo</option>
                <option value="emerald">Emerald</option>
                <option value="cobalt">Cobalt</option>
                <option value="copper">Copper</option>
                <option value="slate">Slate</option>
              </select>
            </FieldLabel>
          </div>

          <FieldLabel label="Title">
            <Input
              value={passTitle}
              onChange={(e) => setPassTitle(e.target.value)}
              placeholder={passCategory === 'payment_link' ? 'Tip Jar / Store Pay' : 'Airline Boarding Pass'}
            />
          </FieldLabel>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <FieldLabel label="Issuer / Brand">
              <Input
                value={passIssuer}
                onChange={(e) => setPassIssuer(e.target.value)}
                placeholder="e.g. Yeti Airlines, Coffee Club"
              />
            </FieldLabel>
            <FieldLabel label="Holder / Member">
              <Input
                value={passHolder}
                onChange={(e) => setPassHolder(e.target.value)}
                placeholder="Optional name"
              />
            </FieldLabel>
          </div>

          {passCategory === 'payment_link' ? (
            <div className="space-y-3 rounded-[8px] border p-3" style={{ borderColor: 'var(--border-hairline)', backgroundColor: 'var(--bg-rail)' }}>
              <div className="grid grid-cols-2 gap-2.5">
                <FieldLabel label="Payment type">
                  <select
                    value={payKind}
                    onChange={(e) => setPayKind(e.target.value as PaymentLinkKind)}
                    className="h-[34px] w-full rounded-[6px] border px-2 text-xs"
                    style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-hairline)', color: 'var(--text-primary)' }}
                  >
                    <option value="upi">UPI ID</option>
                    <option value="paypal">PayPal.me</option>
                    <option value="nepal_qr">eSewa / Khalti / Fonepay</option>
                    <option value="url">Payment URL</option>
                  </select>
                </FieldLabel>
                <FieldLabel label="Currency">
                  <select
                    value={payCurrency}
                    onChange={(e) => setPayCurrency(e.target.value)}
                    className="h-[34px] w-full rounded-[6px] border px-2 text-xs"
                    style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-hairline)', color: 'var(--text-primary)' }}
                  >
                    {CURRENCIES.map((c) => <option key={c} value={c}>{c}</option>)}
                  </select>
                </FieldLabel>
              </div>
              <FieldLabel label="Pay ID / Handle / QR Payload">
                <Input
                  mono
                  value={payTarget}
                  onChange={(e) => setPayTarget(e.target.value)}
                  placeholder={payKind === 'upi' ? 'name@bank' : payKind === 'paypal' ? 'yourhandle' : 'Merchant ID or URI'}
                />
              </FieldLabel>
              <FieldLabel label="Default amount (optional)">
                <Input
                  mono
                  type="number"
                  step="0.01"
                  value={payAmount}
                  onChange={(e) => setPayAmount(e.target.value)}
                  placeholder="0.00"
                />
              </FieldLabel>
            </div>
          ) : (
            <>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <FieldLabel label="Last 4 digits (optional)">
                  <Input
                    mono
                    maxLength={4}
                    value={passLast4}
                    onChange={(e) => setPassLast4(e.target.value.replace(/\D/g, ''))}
                    placeholder="4242"
                  />
                </FieldLabel>
                <FieldLabel label="Expiry label">
                  <Input
                    mono
                    value={passExpiry}
                    onChange={(e) => setPassExpiry(e.target.value)}
                    placeholder="12/28"
                  />
                </FieldLabel>
              </div>

              {vaultCards.length > 0 && (
                <FieldLabel label="Link encrypted Vault card (optional)">
                  <select
                    value={passLinkedCardId}
                    onChange={(e) => setPassLinkedCardId(e.target.value)}
                    className="h-[34px] w-full rounded-[6px] border px-2.5 text-xs"
                    style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-hairline)', color: 'var(--text-primary)' }}
                  >
                    <option value="">None</option>
                    {vaultCards.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.title} {c.subtitle ? `(${c.subtitle})` : ''}
                      </option>
                    ))}
                  </select>
                </FieldLabel>
              )}

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-[130px_1fr]">
                <FieldLabel label="Barcode">
                  <select
                    value={passBarcodeFmt}
                    onChange={(e) => setPassBarcodeFmt(e.target.value as WalletBarcodeFormat)}
                    className="h-[34px] w-full rounded-[6px] border px-2.5 text-xs"
                    style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-hairline)', color: 'var(--text-primary)' }}
                  >
                    <option value="qr">QR Code</option>
                    <option value="code128">Code 128</option>
                    <option value="pdf417">PDF417</option>
                    <option value="aztec">Aztec</option>
                    <option value="none">None</option>
                  </select>
                </FieldLabel>
                <FieldLabel label="Barcode value">
                  <Input
                    mono
                    value={passBarcodeVal}
                    onChange={(e) => setPassBarcodeVal(e.target.value)}
                    placeholder="Ticket or membership code"
                  />
                </FieldLabel>
              </div>

              <div className="grid grid-cols-[110px_1fr] gap-2.5">
                <FieldLabel label="Field label">
                  <Input value={passMetaKey} onChange={(e) => setPassMetaKey(e.target.value)} />
                </FieldLabel>
                <FieldLabel label="Value">
                  <Input
                    mono
                    value={passMetaVal}
                    onChange={(e) => setPassMetaVal(e.target.value)}
                    placeholder="Gate B4 / Gold Tier"
                  />
                </FieldLabel>
              </div>
            </>
          )}

          <div className="flex justify-end gap-2 pt-2">
            <Button variant="ghost" size="sm" onClick={() => setShowAddPass(false)}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" size="sm">
              Save to Wallet
            </Button>
          </div>
        </form>
      </ModalFrame>

      {/* Log Receipt / Recurring Bill Modal */}
      <ModalFrame
        open={showAddReceipt}
        onClose={() => setShowAddReceipt(false)}
        ariaLabel="Log receipt or recurring bill"
        maxWidthClass="max-w-md"
      >
        <form onSubmit={(e) => void handleSaveReceipt(e)} className="p-5 space-y-3.5">
          <div className="flex items-center justify-between">
            <h3 className="text-[14px] font-semibold">Log Receipt or Recurring Bill</h3>
            <IconButton size="xs" onClick={() => setShowAddReceipt(false)} aria-label="Close">
              <X className="h-3.5 w-3.5" strokeWidth={1.5} />
            </IconButton>
          </div>

          <FieldLabel label="Merchant / Biller">
            <Input
              value={rcMerchant}
              onChange={(e) => setRcMerchant(e.target.value)}
              placeholder="Cloud Host, Utility Co., Grocery"
            />
          </FieldLabel>

          <div className="grid grid-cols-[1fr_100px] gap-2.5">
            <FieldLabel label="Amount">
              <Input
                mono
                type="number"
                step="0.01"
                value={rcAmount}
                onChange={(e) => setRcAmount(e.target.value)}
                placeholder="19.99"
              />
            </FieldLabel>
            <FieldLabel label="Currency">
              <select
                value={rcCurrency}
                onChange={(e) => setRcCurrency(e.target.value)}
                className="h-[34px] w-full rounded-[6px] border px-2 text-xs"
                style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-hairline)', color: 'var(--text-primary)' }}
              >
                {CURRENCIES.map((c) => <option key={c} value={c}>{c}</option>)}
              </select>
            </FieldLabel>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <FieldLabel label="Date">
              <Input type="date" value={rcDate} onChange={(e) => setRcDate(e.target.value)} />
            </FieldLabel>
            <FieldLabel label="Category">
              <Input value={rcCategory} onChange={(e) => setRcCategory(e.target.value)} placeholder="Software" />
            </FieldLabel>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <FieldLabel label="Recurring">
              <select
                value={rcCycle}
                onChange={(e) => setRcCycle(e.target.value as 'none' | 'monthly' | 'yearly')}
                className="h-[34px] w-full rounded-[6px] border px-2 text-xs"
                style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-hairline)', color: 'var(--text-primary)' }}
              >
                <option value="none">One-time</option>
                <option value="monthly">Monthly</option>
                <option value="yearly">Yearly</option>
              </select>
            </FieldLabel>
            {rcCycle !== 'none' && (
              <FieldLabel label="Next due date">
                <Input type="date" value={rcNextDue} onChange={(e) => setRcNextDue(e.target.value)} />
              </FieldLabel>
            )}
          </div>

          <FieldLabel label="Notes (optional)">
            <Textarea
              rows={2}
              value={rcNotes}
              onChange={(e) => setRcNotes(e.target.value)}
              className="resize-none"
            />
          </FieldLabel>

          <div className="flex justify-end gap-2 pt-1">
            <Button variant="ghost" size="sm" onClick={() => setShowAddReceipt(false)}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" size="sm">
              Save Receipt
            </Button>
          </div>
        </form>
      </ModalFrame>
    </div>
  );
};
