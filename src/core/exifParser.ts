/**
 * @file exifParser.ts
 * @description Pure client-side binary EXIF/TIFF/PNG metadata parser.
 * Extracts dateTaken, dimensions, camera make/model, and optional GPS coordinates
 * strictly in browser memory before encryption — zero external calls or server leaks.
 */

export interface ParsedExifMetadata {
  dateTaken?: number;
  width?: number;
  height?: number;
  cameraMake?: string;
  cameraModel?: string;
  gpsLat?: number;
  gpsLon?: number;
}

function readAscii(view: DataView, offset: number, length: number): string {
  let out = '';
  const max = Math.min(view.byteLength, offset + length);
  for (let i = offset; i < max; i++) {
    const ch = view.getUint8(i);
    if (ch === 0) break;
    if (ch >= 32 && ch <= 126) out += String.fromCharCode(ch);
  }
  return out.trim();
}

function parseExifDate(raw: string): number | undefined {
  // Format: "YYYY:MM:DD HH:MM:SS"
  const m = raw.match(/^(\d{4}):(\d{2}):(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/);
  if (!m) return undefined;
  const [, y, mo, d, h, mi, s] = m;
  const dt = new Date(
    Number(y),
    Number(mo) - 1,
    Number(d),
    Number(h),
    Number(mi),
    Number(s)
  );
  const ts = dt.getTime();
  return Number.isFinite(ts) && ts > 0 ? ts : undefined;
}

function readRational(view: DataView, offset: number, littleEndian: boolean): number {
  if (offset + 8 > view.byteLength) return NaN;
  const num = view.getUint32(offset, littleEndian);
  const den = view.getUint32(offset + 4, littleEndian);
  if (!den) return NaN;
  return num / den;
}

function parseGpsIfd(
  view: DataView,
  tiffStart: number,
  ifdOffset: number,
  littleEndian: boolean
): { gpsLat?: number; gpsLon?: number } {
  const base = tiffStart + ifdOffset;
  if (base + 2 > view.byteLength) return {};
  const count = view.getUint16(base, littleEndian);
  let latRef = '';
  let lonRef = '';
  let latVals: number[] | null = null;
  let lonVals: number[] | null = null;

  for (let i = 0; i < count; i++) {
    const entry = base + 2 + i * 12;
    if (entry + 12 > view.byteLength) break;
    const tag = view.getUint16(entry, littleEndian);
    const valOffset = view.getUint32(entry + 8, littleEndian);

    if (tag === 0x0001) {
      latRef = readAscii(view, entry + 8, 2).toUpperCase();
    } else if (tag === 0x0003) {
      lonRef = readAscii(view, entry + 8, 2).toUpperCase();
    } else if (tag === 0x0002 || tag === 0x0004) {
      const rBase = tiffStart + valOffset;
      const d = readRational(view, rBase, littleEndian);
      const m = readRational(view, rBase + 8, littleEndian);
      const s = readRational(view, rBase + 16, littleEndian);
      if (Number.isFinite(d) && Number.isFinite(m) && Number.isFinite(s)) {
        if (tag === 0x0002) latVals = [d, m, s];
        else lonVals = [d, m, s];
      }
    }
  }

  let gpsLat: number | undefined;
  let gpsLon: number | undefined;
  if (latVals) {
    const dec = latVals[0] + latVals[1] / 60 + latVals[2] / 3600;
    if (dec >= 0 && dec <= 90) gpsLat = latRef === 'S' ? -dec : dec;
  }
  if (lonVals) {
    const dec = lonVals[0] + lonVals[1] / 60 + lonVals[2] / 3600;
    if (dec >= 0 && dec <= 180) gpsLon = lonRef === 'W' ? -dec : dec;
  }
  return { gpsLat, gpsLon };
}

function parseTiffExif(view: DataView, tiffStart: number): ParsedExifMetadata {
  const out: ParsedExifMetadata = {};
  if (tiffStart + 8 > view.byteLength) return out;
  const endianTag = view.getUint16(tiffStart, false);
  const littleEndian = endianTag === 0x4949;
  if (endianTag !== 0x4949 && endianTag !== 0x4d4d) return out;

  const magic = view.getUint16(tiffStart + 2, littleEndian);
  if (magic !== 0x002a) return out;
  const ifd0Offset = view.getUint32(tiffStart + 4, littleEndian);
  const ifd0 = tiffStart + ifd0Offset;
  if (ifd0 + 2 > view.byteLength) return out;

  const entries = view.getUint16(ifd0, littleEndian);
  let exifSubIfd = 0;
  let gpsIfd = 0;

  for (let i = 0; i < entries; i++) {
    const e = ifd0 + 2 + i * 12;
    if (e + 12 > view.byteLength) break;
    const tag = view.getUint16(e, littleEndian);
    const type = view.getUint16(e + 2, littleEndian);
    const count = view.getUint32(e + 4, littleEndian);
    const valOffset = view.getUint32(e + 8, littleEndian);

    if (tag === 0x010f && type === 2) {
      out.cameraMake = readAscii(view, count <= 4 ? e + 8 : tiffStart + valOffset, Math.min(count, 64));
    } else if (tag === 0x0110 && type === 2) {
      out.cameraModel = readAscii(view, count <= 4 ? e + 8 : tiffStart + valOffset, Math.min(count, 64));
    } else if (tag === 0x0132 && type === 2 && !out.dateTaken) {
      const str = readAscii(view, tiffStart + valOffset, Math.min(count, 32));
      out.dateTaken = parseExifDate(str);
    } else if (tag === 0x8769) {
      exifSubIfd = valOffset;
    } else if (tag === 0x8825) {
      gpsIfd = valOffset;
    }
  }

  if (exifSubIfd) {
    const sub = tiffStart + exifSubIfd;
    if (sub + 2 <= view.byteLength) {
      const subCount = view.getUint16(sub, littleEndian);
      for (let i = 0; i < subCount; i++) {
        const e = sub + 2 + i * 12;
        if (e + 12 > view.byteLength) break;
        const tag = view.getUint16(e, littleEndian);
        const type = view.getUint16(e + 2, littleEndian);
        const count = view.getUint32(e + 4, littleEndian);
        const valOffset = view.getUint32(e + 8, littleEndian);
        if ((tag === 0x9003 || tag === 0x9004) && type === 2) {
          const str = readAscii(view, tiffStart + valOffset, Math.min(count, 32));
          const parsed = parseExifDate(str);
          if (parsed) {
            out.dateTaken = parsed;
            if (tag === 0x9003) break;
          }
        } else if (tag === 0xa002) {
          out.width = type === 3 ? view.getUint16(e + 8, littleEndian) : view.getUint32(e + 8, littleEndian);
        } else if (tag === 0xa003) {
          out.height = type === 3 ? view.getUint16(e + 8, littleEndian) : view.getUint32(e + 8, littleEndian);
        }
      }
    }
  }

  if (gpsIfd) {
    const gps = parseGpsIfd(view, tiffStart, gpsIfd, littleEndian);
    if (gps.gpsLat !== undefined) out.gpsLat = gps.gpsLat;
    if (gps.gpsLon !== undefined) out.gpsLon = gps.gpsLon;
  }

  return out;
}

/** Parses JPEG EXIF/SOF0 or PNG IHDR dimensions and metadata purely on-device. */
export function parseImageExifBuffer(buffer: ArrayBuffer): ParsedExifMetadata {
  const view = new DataView(buffer);
  if (view.byteLength < 12) return {};

  // PNG signature: 89 50 4E 47 0D 0A 1A 0A
  if (
    view.getUint32(0, false) === 0x89504e47 &&
    view.getUint32(4, false) === 0x0d0a1a0a &&
    view.byteLength >= 24
  ) {
    return {
      width: view.getUint32(16, false),
      height: view.getUint32(20, false),
    };
  }

  // JPEG signature: FF D8
  if (view.getUint16(0, false) !== 0xffd8) {
    return {};
  }

  let offset = 2;
  let result: ParsedExifMetadata = {};
  while (offset + 4 <= view.byteLength) {
    const marker = view.getUint16(offset, false);
    if (marker === 0xffda || marker === 0xffd9) break;
    if ((marker & 0xff00) !== 0xff00) break;
    const length = view.getUint16(offset + 2, false);
    if (length < 2 || offset + 2 + length > view.byteLength) break;

    // APP1 EXIF marker
    if (marker === 0xffe1 && length >= 8) {
      const header = readAscii(view, offset + 4, 6);
      if (header === 'Exif') {
        result = { ...result, ...parseTiffExif(view, offset + 10) };
      }
    }

    // SOF0 / SOF2 frame size fallback
    if ((marker === 0xffc0 || marker === 0xffc2) && length >= 7) {
      if (!result.height) result.height = view.getUint16(offset + 5, false);
      if (!result.width) result.width = view.getUint16(offset + 7, false);
    }

    offset += 2 + length;
  }

  return result;
}

/**
 * Re-encodes an image blob through Canvas to strip all EXIF, camera, and GPS tags
 * before sharing or downloading externally.
 */
export async function stripImageExifToBlob(
  blob: Blob,
  mimeType: 'image/jpeg' | 'image/png' | 'image/webp' = 'image/jpeg',
  quality = 0.92
): Promise<Blob> {
  const bitmap = await createImageBitmap(blob);
  try {
    const canvas = document.createElement('canvas');
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas 2D context unavailable.');
    ctx.drawImage(bitmap, 0, 0);
    return await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(
        (out) => (out ? resolve(out) : reject(new Error('Failed to encode image.'))),
        mimeType,
        quality
      );
    });
  } finally {
    bitmap.close();
  }
}
