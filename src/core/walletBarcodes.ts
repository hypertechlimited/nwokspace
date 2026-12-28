/**
 * @file walletBarcodes.ts
 * @description Pure zero-dependency ISO/IEC 15417 Code 128B barcode encoder (SVG rects),
 * payment URI formatter (UPI, eSewa/Khalti, PayPal, generic URL), and Apple .pkpass /
 * Google Wallet pass export JSON builders.
 */

import type { WalletPassRecord } from './types';

/**
 * ISO/IEC 15417 Code 128 bar/space module widths (indices 0..106).
 * Each string lists alternating bar, space, bar, space... widths summing to 11
 * (except stop symbol 106, which sums to 13).
 */
const CODE128_PATTERNS: readonly string[] = [
  '212222', '222122', '222221', '121223', '121322', '131222', '122213', '122312', '132212', '221213',
  '221312', '231212', '112232', '122132', '122231', '113222', '123122', '123221', '223211', '221132',
  '221231', '213212', '223112', '312131', '311222', '321122', '321221', '312212', '322112', '322211',
  '212123', '212321', '232121', '111323', '131123', '131321', '112313', '132113', '132311', '211313',
  '231113', '231311', '112133', '112331', '132131', '113123', '113321', '133121', '313121', '211331',
  '231131', '213113', '213311', '213131', '311123', '311321', '331121', '312113', '312311', '332111',
  '314111', '221411', '431111', '111224', '111422', '121124', '121421', '141122', '141221', '112214',
  '112412', '122114', '122411', '142112', '142211', '241211', '221114', '413111', '241112', '134111',
  '111242', '121142', '121241', '114212', '124112', '124211', '411212', '421112', '421211', '212141',
  '214121', '412121', '111143', '111341', '131141', '114113', '114311', '411113', '411311', '113141',
  '114131', '311141', '411131', '211412', '211214', '211232', '2331112',
];

const START_B = 104;
const STOP = 106;

export interface Code128Encoded {
  bars: Array<{ x: number; width: number }>;
  totalModules: number;
  checksum: number;
  value: string;
}

/**
 * Encodes printable ASCII (32..126) into ISO/IEC 15417 Code 128B bars.
 * Includes a 10-module quiet zone on left and right for reliable scanning.
 */
export function encodeCode128B(rawValue: string): Code128Encoded {
  const sanitized = rawValue.replace(/[^\x20-\x7e]/g, '').trim();
  const value = sanitized || 'AFNO';
  const codes: number[] = [START_B];
  let sum = START_B;

  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i) - 32;
    codes.push(code);
    sum += code * (i + 1);
  }
  const checksum = sum % 103;
  codes.push(checksum, STOP);

  const quiet = 10;
  let cursor = quiet;
  const bars: Array<{ x: number; width: number }> = [];

  for (const sym of codes) {
    const pattern = CODE128_PATTERNS[sym];
    if (!pattern) continue;
    for (let i = 0; i < pattern.length; i += 1) {
      const w = Number(pattern[i]);
      if (i % 2 === 0) {
        bars.push({ x: cursor, width: w });
      }
      cursor += w;
    }
  }

  return {
    bars,
    totalModules: cursor + quiet,
    checksum,
    value,
  };
}

export type PaymentLinkKind = 'upi' | 'paypal' | 'nepal_qr' | 'url';

export function buildPaymentUri(params: {
  kind: PaymentLinkKind;
  target: string;
  label?: string;
  amount?: string;
  currency?: string;
}): string {
  const cleanTarget = params.target.trim();
  if (!cleanTarget) return '';
  if (params.kind === 'upi') {
    const qs = new URLSearchParams({ pa: cleanTarget });
    if (params.label?.trim()) qs.set('pn', params.label.trim());
    if (params.amount?.trim() && Number(params.amount) > 0) qs.set('am', params.amount.trim());
    qs.set('cu', (params.currency || 'INR').toUpperCase());
    return `upi://pay?${qs.toString()}`;
  }
  if (params.kind === 'paypal') {
    const handle = cleanTarget.replace(/^@/, '').replace(/^https?:\/\/paypal\.me\//i, '');
    const amt = params.amount?.trim() && Number(params.amount) > 0 ? `/${params.amount.trim()}` : '';
    return `https://paypal.me/${encodeURIComponent(handle)}${amt}`;
  }
  if (params.kind === 'nepal_qr') {
    // Store raw Fonepay / eSewa / Khalti merchant QR payload or ID safely
    return cleanTarget;
  }
  // Generic URL — enforce safe schemes
  if (/^(https:\/\/|http:\/\/|upi:\/\/|bitcoin:|lightning:)/i.test(cleanTarget)) {
    return cleanTarget;
  }
  return `https://${cleanTarget}`;
}

export function buildPkpassExportJson(pass: WalletPassRecord): string {
  const formatMap: Record<string, string> = {
    qr: 'PKBarcodeFormatQR',
    code128: 'PKBarcodeFormatCode128',
    pdf417: 'PKBarcodeFormatPDF417',
    aztec: 'PKBarcodeFormatAztec',
  };
  const passTypeKey =
    pass.category === 'boarding_pass'
      ? 'boardingPass'
      : pass.category === 'event_ticket'
        ? 'eventTicket'
        : pass.category === 'loyalty' || pass.category === 'membership'
          ? 'storeCard'
          : 'generic';

  const manifest = {
    formatVersion: 1,
    passTypeIdentifier: 'pass.me.afno.wallet.bridge',
    serialNumber: pass.id,
    teamIdentifier: 'REPLACE_WITH_APPLE_TEAM_ID',
    organizationName: pass.issuer || 'Afno Wallet',
    description: pass.title,
    logoText: pass.issuer || pass.title,
    ...(pass.barcodeFormat !== 'none' && pass.barcodeValue
      ? {
          barcodes: [
            {
              message: pass.barcodeValue,
              format: formatMap[pass.barcodeFormat] || 'PKBarcodeFormatQR',
              messageEncoding: 'iso-8859-1',
            },
          ],
        }
      : {}),
    [passTypeKey]: {
      primaryFields: [{ key: 'title', label: pass.category.replace('_', ' ').toUpperCase(), value: pass.title }],
      secondaryFields: Object.entries(pass.metadata || {})
        .slice(0, 4)
        .map(([k, v]) => ({ key: k, label: k.toUpperCase(), value: v })),
      ...(pass.expiryLabel
        ? { auxiliaryFields: [{ key: 'expiry', label: 'EXPIRES', value: pass.expiryLabel }] }
        : {}),
    },
    _afnoBridgeNote:
      'Unsigned Apple Wallet pass.json draft. Sign with your Apple Pass Type ID certificate and zip into .pkpass for native iOS Wallet import.',
  };
  return JSON.stringify(manifest, null, 2);
}

export function buildGoogleWalletExportJson(pass: WalletPassRecord): string {
  const payload = {
    id: `ISSUER_ID.${pass.id}`,
    classId: `ISSUER_ID.afno_${pass.category}`,
    state: 'ACTIVE',
    header: { defaultValue: { language: 'en-US', value: pass.title } },
    cardTitle: { defaultValue: { language: 'en-US', value: pass.issuer || 'Afno Wallet' } },
    ...(pass.holderName
      ? { subheader: { defaultValue: { language: 'en-US', value: pass.holderName } } }
      : {}),
    ...(pass.barcodeFormat !== 'none' && pass.barcodeValue
      ? {
          barcode: {
            type:
              pass.barcodeFormat === 'code128'
                ? 'CODE_128'
                : pass.barcodeFormat === 'pdf417'
                  ? 'PDF_417'
                  : pass.barcodeFormat === 'aztec'
                    ? 'AZTEC'
                    : 'QR_CODE',
            value: pass.barcodeValue,
          },
        }
      : {}),
    textModulesData: Object.entries(pass.metadata || {}).map(([k, v]) => ({
      id: k,
      header: k,
      body: v,
    })),
    _afnoBridgeNote:
      'Google Wallet GenericObject draft. Sign via your Google Pay & Wallet API service account to generate a Save-to-Google-Wallet JWT link.',
  };
  return JSON.stringify(payload, null, 2);
}

export const WALLET_THEME_STYLES: Record<
  WalletPassRecord['visualTheme'],
  { background: string; border: string; text: string; muted: string; accent: string }
> = {
  obsidian: {
    background: 'linear-gradient(145deg, #1b1e26 0%, #0d0f14 100%)',
    border: 'rgba(255,255,255,0.12)',
    text: '#f5f7fa',
    muted: 'rgba(245,247,250,0.68)',
    accent: '#8da2ff',
  },
  indigo: {
    background: 'linear-gradient(145deg, #312e81 0%, #1e1b4b 100%)',
    border: 'rgba(165,180,252,0.28)',
    text: '#f8fafc',
    muted: 'rgba(224,231,255,0.75)',
    accent: '#a5b4fc',
  },
  emerald: {
    background: 'linear-gradient(145deg, #065f46 0%, #022c22 100%)',
    border: 'rgba(110,231,183,0.28)',
    text: '#ecfdf5',
    muted: 'rgba(209,250,229,0.72)',
    accent: '#6ee7b7',
  },
  slate: {
    background: 'linear-gradient(145deg, #334155 0%, #0f172a 100%)',
    border: 'rgba(148,163,184,0.26)',
    text: '#f8fafc',
    muted: 'rgba(226,232,240,0.72)',
    accent: '#94a3b8',
  },
  copper: {
    background: 'linear-gradient(145deg, #78350f 0%, #451a03 100%)',
    border: 'rgba(252,211,77,0.24)',
    text: '#fffbeb',
    muted: 'rgba(254,243,199,0.74)',
    accent: '#fcd34d',
  },
  cobalt: {
    background: 'linear-gradient(145deg, #1e40af 0%, #172554 100%)',
    border: 'rgba(147,197,253,0.26)',
    text: '#eff6ff',
    muted: 'rgba(219,234,254,0.74)',
    accent: '#93c5fd',
  },
};
