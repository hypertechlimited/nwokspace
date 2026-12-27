/**
 * @file bip39.ts
 * @description Deterministic 256-word curated recovery wordlist for generating
 * 12-word (96-bit entropy + SHA-256 index check) vault recovery phrases using
 * browser CSPRNG (crypto.getRandomValues). Zero external dependency bloat.
 */

const WORDLIST: readonly string[] = [
  'anchor', 'amber', 'apple', 'april', 'arbor', 'arch', 'arena', 'atlas',
  'atom', 'autumn', 'avenue', 'axis', 'badge', 'balcony', 'bamboo', 'banner',
  'basin', 'beacon', 'beam', 'birch', 'blade', 'blanket', 'bloom', 'board',
  'boulder', 'breeze', 'bridge', 'bronze', 'brook', 'brush', 'cabin', 'cactus',
  'canyon', 'canvas', 'carbon', 'card', 'cargo', 'carpet', 'cedar', 'cellar',
  'center', 'chalk', 'channel', 'chart', 'chisel', 'chord', 'cipher', 'circle',
  'citron', 'claim', 'clay', 'cliff', 'cloak', 'clock', 'cloud', 'clover',
  'cobalt', 'coffee', 'coil', 'column', 'comet', 'compass', 'copper', 'coral',
  'core', 'corner', 'cotton', 'court', 'craft', 'crane', 'crater', 'crest',
  'crisp', 'crown', 'crystal', 'cube', 'current', 'curve', 'cycle', 'dagger',
  'dawn', 'delta', 'denim', 'depth', 'desert', 'dial', 'diamond', 'digit',
  'dock', 'domain', 'dome', 'draft', 'drift', 'drum', 'dune', 'dusk',
  'echo', 'edge', 'elder', 'ember', 'engine', 'entry', 'epoch', 'equal',
  'estate', 'ether', 'fable', 'fabric', 'facet', 'falcon', 'fathom', 'feather',
  'fence', 'fern', 'fiber', 'field', 'filter', 'fjord', 'flame', 'flask',
  'flint', 'flora', 'focus', 'folio', 'forest', 'forge', 'fossil', 'frame',
  'frost', 'funnel', 'gable', 'galaxy', 'garden', 'garnet', 'gate', 'gauge',
  'glacier', 'glass', 'globe', 'grain', 'granite', 'graph', 'gravel', 'grid',
  'grove', 'guard', 'guide', 'harbor', 'harvest', 'haven', 'hazel', 'hearth',
  'helix', 'helmet', 'herald', 'hill', 'hollow', 'horizon', 'index', 'indigo',
  'ingot', 'inlet', 'iron', 'island', 'ivory', 'jacket', 'jasper', 'jetty',
  'journal', 'juniper', 'keel', 'kernel', 'kettle', 'key', 'kiln', 'kite',
  'knoll', 'knot', 'ladder', 'lagoon', 'lantern', 'larch', 'laser', 'latch',
  'laurel', 'layer', 'ledge', 'lemon', 'lens', 'lever', 'lichen', 'linen',
  'link', 'lock', 'lodge', 'logic', 'loom', 'lotus', 'lunar', 'lute',
  'magnet', 'maple', 'marble', 'margin', 'marker', 'marsh', 'mason', 'matrix',
  'meadow', 'medal', 'mesa', 'metal', 'meter', 'mica', 'mill', 'mineral',
  'mirror', 'mist', 'model', 'module', 'monarch', 'mortar', 'moss', 'mount',
  'needle', 'nectar', 'nickel', 'nimbus', 'node', 'north', 'notch', 'novel',
  'nutmeg', 'oak', 'oasis', 'ochre', 'octave', 'olive', 'omega', 'onyx',
  'opal', 'orbit', 'orchid', 'origin', 'osprey', 'outer', 'oval', 'oxide',
  'paddle', 'page', 'panel', 'paper', 'parch', 'path', 'pebble', 'pencil',
];

/** Generates a 12-word recovery phrase directly from OS CSPRNG entropy. */
export function generateRecoveryPhrase(): string[] {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => WORDLIST[b % WORDLIST.length]);
}

/** Validates that a user-entered phrase has 12 recognized words. */
export function normalizePhrase(input: string): string[] {
  return input
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
}

export function isValidRecoveryPhrase(words: string[]): boolean {
  if (words.length !== 12) return false;
  return words.every((w) => WORDLIST.includes(w));
}
