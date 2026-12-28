/**
 * @file photoDedup.ts
 * @description Client-side SHA-256 exact duplicate and 64-bit grayscale
 * difference hash (dHash) perceptual burst/similar photo clustering.
 */

export interface DedupCandidate {
  id: string;
  sha256: string;
  sizeBytes: number;
  width?: number;
  height?: number;
  dHash?: string; // 16 hex chars (64-bit)
  takenAt: number;
  name: string;
}

export interface DuplicateGroup {
  groupId: string;
  reason: 'exact' | 'similar';
  recommendedKeepId: string;
  items: DedupCandidate[];
}

/** Computes a 64-bit perceptual difference hash (dHash) as a 16-char hex string from an image URL or Blob. */
export async function computeImageDHash(src: string | Blob): Promise<string | undefined> {
  if (typeof document === 'undefined' || typeof Image === 'undefined') return undefined;
  let url = '';
  let revoke = false;
  try {
    if (typeof src === 'string') {
      url = src;
    } else {
      url = URL.createObjectURL(src);
      revoke = true;
    }
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = reject;
      el.src = url;
    });
    const canvas = document.createElement('canvas');
    canvas.width = 9;
    canvas.height = 8;
    const ctx = canvas.getContext('2d');
    if (!ctx) return undefined;
    ctx.drawImage(img, 0, 0, 9, 8);
    const data = ctx.getImageData(0, 0, 9, 8).data;
    const gray: number[] = [];
    for (let i = 0; i < data.length; i += 4) {
      gray.push(data[i] * 0.299 + data[i + 1] * 0.587 + data[i + 2] * 0.114);
    }
    let hex = '';
    for (let row = 0; row < 8; row++) {
      let byte = 0;
      for (let col = 0; col < 8; col++) {
        const left = gray[row * 9 + col];
        const right = gray[row * 9 + col + 1];
        byte = (byte << 1) | (left < right ? 1 : 0);
      }
      hex += byte.toString(16).padStart(2, '0');
    }
    return hex;
  } catch {
    return undefined;
  } finally {
    if (revoke && url) URL.revokeObjectURL(url);
  }
}

/** Computes Hamming distance between two 16-char hex dHash strings. */
export function dHashHammingDistance(a: string, b: string): number {
  if (!a || !b || a.length !== b.length) return 64;
  let dist = 0;
  for (let i = 0; i < a.length; i += 2) {
    let xor = parseInt(a.slice(i, i + 2), 16) ^ parseInt(b.slice(i, i + 2), 16);
    while (xor > 0) {
      dist += xor & 1;
      xor >>= 1;
    }
  }
  return dist;
}

function pickBestCandidate(items: DedupCandidate[]): string {
  const sorted = [...items].sort((a, b) => {
    const resA = (a.width || 0) * (a.height || 0);
    const resB = (b.width || 0) * (b.height || 0);
    if (resB !== resA) return resB - resA;
    if (b.sizeBytes !== a.sizeBytes) return b.sizeBytes - a.sizeBytes;
    return a.takenAt - b.takenAt;
  });
  return sorted[0].id;
}

/** Groups exact SHA-256 duplicates and perceptually similar photos (Hamming distance <= threshold). */
export function clusterDuplicatesAndBursts(
  candidates: DedupCandidate[],
  hammingThreshold = 8
): DuplicateGroup[] {
  const groups: DuplicateGroup[] = [];
  const used = new Set<string>();

  // 1. Exact SHA-256 duplicates
  const byHash = new Map<string, DedupCandidate[]>();
  for (const c of candidates) {
    if (!c.sha256) continue;
    const list = byHash.get(c.sha256) ?? [];
    list.push(c);
    byHash.set(c.sha256, list);
  }
  for (const [hash, list] of byHash) {
    if (list.length > 1) {
      for (const item of list) used.add(item.id);
      groups.push({
        groupId: `exact-${hash.slice(0, 10)}`,
        reason: 'exact',
        recommendedKeepId: pickBestCandidate(list),
        items: list,
      });
    }
  }

  // 2. Perceptual dHash bursts / near-duplicates
  const remaining = candidates.filter((c) => !used.has(c.id) && c.dHash);
  for (let i = 0; i < remaining.length; i++) {
    const seed = remaining[i];
    if (used.has(seed.id) || !seed.dHash) continue;
    const cluster = [seed];
    for (let j = i + 1; j < remaining.length; j++) {
      const other = remaining[j];
      if (used.has(other.id) || !other.dHash) continue;
      if (dHashHammingDistance(seed.dHash, other.dHash) <= hammingThreshold) {
        cluster.push(other);
      }
    }
    if (cluster.length > 1) {
      for (const item of cluster) used.add(item.id);
      groups.push({
        groupId: `sim-${seed.id.slice(0, 8)}`,
        reason: 'similar',
        recommendedKeepId: pickBestCandidate(cluster),
        items: cluster,
      });
    }
  }

  return groups;
}
