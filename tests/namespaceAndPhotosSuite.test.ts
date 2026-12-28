import test from 'node:test';
import assert from 'node:assert/strict';
import {
  GUEST_DEMO_HANDLE,
  LOCAL_DOMAIN,
  PLATFORM_DOMAIN,
  buildHandleClaimMessage,
  inferIdentityTier,
  parseAndValidateHandle,
} from '../src/core/hybridIdentity.ts';
import {
  composeScopeId,
  filterByVault,
  getActiveVaultId,
  isScopeOfBaseVault,
  setActiveBaseVaultId,
  setActiveMode,
} from '../src/core/vaultScope.ts';
import { parseImageExifBuffer } from '../src/core/exifParser.ts';
import {
  clusterPhotoPlaces,
  computeMemories,
  isMediaMime,
} from '../src/core/photosEngine.ts';
import type { PhotoMetaRecord } from '../src/core/types.ts';

test('hybridIdentity: enforces tiered namespace rules for local.afno.me, afno.me, and custom domains', () => {
  assert.equal(GUEST_DEMO_HANDLE, `demo@${LOCAL_DOMAIN}`);
  assert.equal(inferIdentityTier(LOCAL_DOMAIN), 'local');
  assert.equal(inferIdentityTier('nwokspace.local'), 'local');
  assert.equal(inferIdentityTier(PLATFORM_DOMAIN), 'platform');
  assert.equal(inferIdentityTier('naumakirana.com'), 'custom');

  // Offline local domain permits demo & short handles
  const localDemo = parseAndValidateHandle('demo', LOCAL_DOMAIN, { allowDemo: true });
  assert.equal(localDemo.ok, true);
  assert.equal(localDemo.tier, 'local');

  // Platform afno.me enforces dot-collision, reserved words, and short VIP rules
  const dotAdmin = parseAndValidateHandle('a.d.m.i.n', PLATFORM_DOMAIN);
  assert.equal(dotAdmin.ok, false);
  assert.equal(dotAdmin.canonical, 'admin');

  const shortHandle = parseAndValidateHandle('nkp', PLATFORM_DOMAIN);
  assert.equal(shortHandle.ok, false);
  assert.equal(shortHandle.isShortVip, true);

  const validPlatform = parseAndValidateHandle('kiran.thapa+bills', PLATFORM_DOMAIN);
  assert.equal(validPlatform.ok, true);
  assert.equal(validPlatform.canonical, 'kiranthapa');
  assert.equal(validPlatform.tag, 'bills');

  // Custom domains allow business addresses like hello@ and admin@
  const customHello = parseAndValidateHandle('hello', 'naumakirana.com');
  assert.equal(customHello.ok, true);
  assert.equal(customHello.tier, 'custom');
  assert.equal(customHello.domain, 'naumakirana.com');

  // Canonical signed claim message format
  const msg = buildHandleClaimMessage({
    handle: 'Kiran@AFNO.ME',
    domain: 'AFNO.ME',
    fingerprint: 'abcd-1234',
    powNonce: 42,
    powHash: '0000ABCD',
    timestamp: 1700000000000,
  });
  assert.equal(
    msg,
    'afno-handle-claim-v1|kiran@afno.me|afno.me|ABCD-1234|42|0000abcd|1700000000000'
  );
});

test('vaultScope: isolates Self and Work modes under one identity with legacy backward compatibility', () => {
  assert.equal(composeScopeId('primary', 'self'), 'primary');
  assert.equal(composeScopeId('primary', 'work'), 'primary:work');
  assert.equal(composeScopeId('primary:work', 'self'), 'primary');

  setActiveBaseVaultId('primary');
  setActiveMode('self');
  assert.equal(getActiveVaultId(), 'primary');

  setActiveMode('work');
  assert.equal(getActiveVaultId(), 'primary:work');

  assert.equal(isScopeOfBaseVault(undefined, 'primary'), true);
  assert.equal(isScopeOfBaseVault('primary', 'primary'), true);
  assert.equal(isScopeOfBaseVault('primary:work', 'primary'), true);
  assert.equal(isScopeOfBaseVault('vault-other', 'primary'), false);

  const records = [
    { id: 'legacy-self' }, // no vaultId -> belongs to primary (Self)
    { id: 'self-explicit', vaultId: 'primary' },
    { id: 'work-explicit', vaultId: 'primary:work' },
    { id: 'other-vault', vaultId: 'vault-2' },
  ];

  assert.deepEqual(
    filterByVault(records, 'primary').map((r) => r.id),
    ['legacy-self', 'self-explicit']
  );
  assert.deepEqual(
    filterByVault(records, 'primary:work').map((r) => r.id),
    ['work-explicit']
  );

  // Restore clean default state
  setActiveBaseVaultId('primary');
  setActiveMode('self');
});

test('exifParser: extracts PNG IHDR dimensions and JPEG APP1 EXIF date, camera, and signed GPS', () => {
  // 1. Minimal synthetic PNG with IHDR (1920x1080)
  const png = new Uint8Array(24);
  png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const pngView = new DataView(png.buffer);
  pngView.setUint32(8, 13, false); // chunk length
  png.set([0x49, 0x48, 0x44, 0x52], 12); // "IHDR"
  pngView.setUint32(16, 1920, false);
  pngView.setUint32(20, 1080, false);
  const pngMeta = parseImageExifBuffer(png.buffer);
  assert.equal(pngMeta.width, 1920);
  assert.equal(pngMeta.height, 1080);

  // 2. Minimal synthetic JPEG with APP1 Exif (little-endian TIFF): Make, Model, DateTimeOriginal, GPS (S/W)
  const buf = new ArrayBuffer(300);
  const bytes = new Uint8Array(buf);
  const dv = new DataView(buf);
  // SOI
  bytes[0] = 0xff;
  bytes[1] = 0xd8;
  // APP1 marker
  bytes[2] = 0xff;
  bytes[3] = 0xe1;
  dv.setUint16(4, 280, false); // segment length
  // "Exif\0\0" at offset 6
  bytes.set([0x45, 0x78, 0x69, 0x66, 0x00, 0x00], 6);

  const tiff = 12;
  // Little-endian "II", magic 42, IFD0 at 8
  bytes[tiff] = 0x49;
  bytes[tiff + 1] = 0x49;
  dv.setUint16(tiff + 2, 42, true);
  dv.setUint32(tiff + 4, 8, true);

  // IFD0 at tiff+8: 4 entries (Make, Model, ExifIFDPtr, GPSIFDPtr)
  const ifd0 = tiff + 8;
  dv.setUint16(ifd0, 4, true);

  const putAscii = (off: number, s: string) => {
    for (let i = 0; i < s.length; i++) bytes[off + i] = s.charCodeAt(i);
    bytes[off + s.length] = 0;
  };
  const makeOff = 80;
  const modelOff = 96;
  const dateOff = 120;
  const exifIfdOff = 148;
  const gpsIfdOff = 172;
  const latRatOff = 224;

  putAscii(tiff + makeOff, 'AfnoCam');
  putAscii(tiff + modelOff, 'X1 Pro');
  putAscii(tiff + dateOff, '2024:07:15 14:30:00');

  // Entry 0: Make (0x010F)
  dv.setUint16(ifd0 + 2, 0x010f, true);
  dv.setUint16(ifd0 + 4, 2, true);
  dv.setUint32(ifd0 + 6, 8, true);
  dv.setUint32(ifd0 + 10, makeOff, true);

  // Entry 1: Model (0x0110)
  dv.setUint16(ifd0 + 14, 0x0110, true);
  dv.setUint16(ifd0 + 16, 2, true);
  dv.setUint32(ifd0 + 18, 7, true);
  dv.setUint32(ifd0 + 22, modelOff, true);

  // Entry 2: ExifIFDPointer (0x8769)
  dv.setUint16(ifd0 + 26, 0x8769, true);
  dv.setUint16(ifd0 + 28, 4, true);
  dv.setUint32(ifd0 + 30, 1, true);
  dv.setUint32(ifd0 + 34, exifIfdOff, true);

  // Entry 3: GPSInfoIFDPointer (0x8825)
  dv.setUint16(ifd0 + 38, 0x8825, true);
  dv.setUint16(ifd0 + 40, 4, true);
  dv.setUint32(ifd0 + 42, 1, true);
  dv.setUint32(ifd0 + 46, gpsIfdOff, true);

  // ExifIFD: 1 entry DateTimeOriginal (0x9003)
  dv.setUint16(tiff + exifIfdOff, 1, true);
  dv.setUint16(tiff + exifIfdOff + 2, 0x9003, true);
  dv.setUint16(tiff + exifIfdOff + 4, 2, true);
  dv.setUint32(tiff + exifIfdOff + 6, 20, true);
  dv.setUint32(tiff + exifIfdOff + 10, dateOff, true);

  // GPS IFD: LatRef='S', Lat=27°42'0"
  dv.setUint16(tiff + gpsIfdOff, 2, true);
  dv.setUint16(tiff + gpsIfdOff + 2, 0x0001, true);
  dv.setUint16(tiff + gpsIfdOff + 4, 2, true);
  dv.setUint32(tiff + gpsIfdOff + 6, 2, true);
  bytes[tiff + gpsIfdOff + 10] = 'S'.charCodeAt(0);
  bytes[tiff + gpsIfdOff + 11] = 0;

  dv.setUint16(tiff + gpsIfdOff + 14, 0x0002, true);
  dv.setUint16(tiff + gpsIfdOff + 16, 5, true);
  dv.setUint32(tiff + gpsIfdOff + 18, 3, true);
  dv.setUint32(tiff + gpsIfdOff + 22, latRatOff, true);

  dv.setUint32(tiff + latRatOff, 27, true);
  dv.setUint32(tiff + latRatOff + 4, 1, true);
  dv.setUint32(tiff + latRatOff + 8, 42, true);
  dv.setUint32(tiff + latRatOff + 12, 1, true);
  dv.setUint32(tiff + latRatOff + 16, 0, true);
  dv.setUint32(tiff + latRatOff + 20, 1, true);

  const jpegMeta = parseImageExifBuffer(buf);
  assert.equal(jpegMeta.cameraMake, 'AfnoCam');
  assert.equal(jpegMeta.cameraModel, 'X1 Pro');
  assert.ok(jpegMeta.dateTaken);
  const dt = new Date(jpegMeta.dateTaken!);
  assert.equal(dt.getFullYear(), 2024);
  assert.equal(dt.getMonth(), 6);
  assert.equal(dt.getDate(), 15);
  assert.ok(jpegMeta.gpsLat !== undefined);
  assert.ok(Math.abs(jpegMeta.gpsLat! - -27.7) < 0.001);
});

test('photosEngine: classifies media MIME types, computes On This Day memories, and clusters GPS places', () => {
  assert.equal(isMediaMime('image/jpeg', 'pic.jpg'), 'image');
  assert.equal(isMediaMime('video/webm', 'clip.webm'), 'video');
  assert.equal(isMediaMime('application/octet-stream', 'photo.heic'), 'image');
  assert.equal(isMediaMime('application/pdf', 'doc.pdf'), null);

  const baseMeta = (overrides: Partial<PhotoMetaRecord>): PhotoMetaRecord => ({
    driveNodeId: 'n1',
    name: 'p.jpg',
    mimeType: 'image/jpeg',
    mediaKind: 'image',
    size: 1000,
    dateTaken: Date.now(),
    favorite: false,
    albumIds: [],
    captureSource: 'upload',
    thumbReady: false,
    updatedAt: Date.now(),
    ...overrides,
  });

  const ref = new Date(2026, 11, 28, 12, 0, 0);
  const photos: PhotoMetaRecord[] = [
    baseMeta({
      driveNodeId: 'p1',
      dateTaken: new Date(2025, 11, 28, 9, 0, 0).getTime(),
      favorite: true,
      gpsLat: 27.7172,
      gpsLon: 85.324,
    }),
    baseMeta({
      driveNodeId: 'p2',
      dateTaken: new Date(2024, 11, 28, 10, 0, 0).getTime(),
      captureSource: 'capture',
      gpsLat: 27.7181,
      gpsLon: 85.3239,
    }),
    baseMeta({
      driveNodeId: 'p3',
      dateTaken: new Date(2026, 5, 1, 10, 0, 0).getTime(),
      gpsLat: 28.2096,
      gpsLon: 83.9856,
    }),
  ];

  const memories = computeMemories(photos, ref);
  assert.ok(memories.some((m) => m.title === '1 Year Ago Today' && m.items.length === 1));
  assert.ok(memories.some((m) => m.title === '2 Years Ago Today' && m.items.length === 1));
  assert.ok(memories.some((m) => m.id === 'mem-favorites' && m.items.length === 1));
  assert.ok(memories.some((m) => m.id === 'mem-captures' && m.items.length === 1));

  const places = clusterPhotoPlaces(photos);
  assert.equal(places.length, 2);
  assert.equal(places[0].items.length, 2);
  assert.equal(places[1].items.length, 1);
});
