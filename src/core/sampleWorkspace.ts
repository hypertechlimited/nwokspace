/**
 * @file sampleWorkspace.ts
 * @description Opt-in starter sample workspace generator so users can immediately
 * experience interlinked Docs, Drive folders, and Contacts locally without
 * polluting empty vaults automatically.
 */

import { generateEpochKeyB64, randomId } from './crypto';
import { db } from './db';
import type { ContactRecord, DocRecord, DriveNode } from './types';
import { filterByVault, getActiveVaultId, withVaultScope } from './vaultScope';

export interface SampleSeedResult {
  docsAdded: number;
  foldersAdded: number;
  contactsAdded: number;
}

export async function seedSampleWorkspace(ownerHandle?: string, ownerFp?: string): Promise<SampleSeedResult> {
  const now = Date.now();
  const handle = ownerHandle ?? 'Local Workspace';
  const fingerprint = ownerFp ?? 'LOCAL DRAFT';

  const vaultId = getActiveVaultId();
  const existingDocs = filterByVault(await db.docs.toArray(), vaultId);
  const existingContacts = filterByVault(await db.contacts.toArray(), vaultId);
  const existingNodes = filterByVault(await db.driveNodes.toArray(), vaultId);

  const docsToAdd: DocRecord[] = [];
  const sampleTitles = new Set(existingDocs.map((d) => d.title));

  if (!sampleTitles.has('Product Roadmap')) {
    docsToAdd.push({
      id: `doc-sample-roadmap-${randomId(4)}`,
      title: 'Product Roadmap',
      roomId: `nw-doc-${randomId(8)}`,
      epoch: 1,
      epochKeyB64: generateEpochKeyB64(),
      collaborators: [{ handle, fingerprint, role: 'owner', addedAt: now }],
      createdAt: now - 3600_000 * 4,
      updatedAt: now - 1800_000,
      rawBytesEstimate: 420,
      compactedBytesEstimate: 420,
      updateCountSinceCompact: 0,
      pinned: true,
      previewText: 'Q1 milestones linked to [[Architecture Notes]] and [[Weekly Review]].',
    });
  }

  if (!sampleTitles.has('Architecture Notes')) {
    docsToAdd.push({
      id: `doc-sample-arch-${randomId(4)}`,
      title: 'Architecture Notes',
      roomId: `nw-doc-${randomId(8)}`,
      epoch: 1,
      epochKeyB64: generateEpochKeyB64(),
      collaborators: [{ handle, fingerprint, role: 'owner', addedAt: now }],
      createdAt: now - 3600_000 * 3,
      updatedAt: now - 1200_000,
      rawBytesEstimate: 360,
      compactedBytesEstimate: 360,
      updateCountSinceCompact: 0,
      previewText: 'Local-first storage architecture feeding into [[Product Roadmap]].',
    });
  }

  if (!sampleTitles.has('Weekly Review')) {
    docsToAdd.push({
      id: `doc-sample-weekly-${randomId(4)}`,
      title: 'Weekly Review',
      roomId: `nw-doc-${randomId(8)}`,
      epoch: 1,
      epochKeyB64: generateEpochKeyB64(),
      collaborators: [{ handle, fingerprint, role: 'owner', addedAt: now }],
      createdAt: now - 3600_000 * 2,
      updatedAt: now - 600_000,
      rawBytesEstimate: 300,
      compactedBytesEstimate: 300,
      updateCountSinceCompact: 0,
      previewText: 'Highlights, blockers, and tasks aligned with [[Product Roadmap]].',
    });
  }

  const foldersToAdd: DriveNode[] = [];
  const folderNames = new Set(existingNodes.filter((n) => n.type === 'folder').map((n) => n.name));
  if (!folderNames.has('Design Assets')) {
    foldersToAdd.push({
      id: `fld-sample-design-${randomId(4)}`,
      parentId: null,
      type: 'folder',
      name: 'Design Assets',
      mimeType: 'inode/directory',
      size: 0,
      sha256: '',
      createdAt: now,
      updatedAt: now,
    });
  }
  if (!folderNames.has('Specs & PDFs')) {
    foldersToAdd.push({
      id: `fld-sample-specs-${randomId(4)}`,
      parentId: null,
      type: 'folder',
      name: 'Specs & PDFs',
      mimeType: 'inode/directory',
      size: 0,
      sha256: '',
      createdAt: now,
      updatedAt: now,
    });
  }

  const contactsToAdd: ContactRecord[] = [];
  const existingHandles = new Set(existingContacts.map((c) => c.handle));
  if (!existingHandles.has('@elena@studio.local')) {
    contactsToAdd.push({
      id: `cnt-sample-elena-${randomId(4)}`,
      handle: '@elena@studio.local',
      displayName: 'Elena Vance',
      signingPublicJwk: {},
      exchangePublicJwk: {},
      keySuite: 'ed25519-x25519',
      fingerprint: 'DEMO-LOCAL-CARD',
      verified: false,
      trustLevel: 'unverified',
      tags: ['design', 'team'],
      notes: 'Sample contact added locally. Paste a real public card to enable E2EE.',
      pinned: true,
      previousFingerprints: [],
      addedAt: now - 86400_000,
    });
  }
  if (!existingHandles.has('@marcus@eng.local')) {
    contactsToAdd.push({
      id: `cnt-sample-marcus-${randomId(4)}`,
      handle: '@marcus@eng.local',
      displayName: 'Marcus Chen',
      signingPublicJwk: {},
      exchangePublicJwk: {},
      keySuite: 'ed25519-x25519',
      fingerprint: 'DEMO-LOCAL-CARD',
      verified: false,
      trustLevel: 'unverified',
      tags: ['engineering', 'security'],
      notes: 'Sample contact for exploring tag filters and directory workflows.',
      pinned: false,
      previousFingerprints: [],
      addedAt: now - 43200_000,
    });
  }

  await db.transaction('rw', [db.docs, db.driveNodes, db.contacts], async () => {
    if (docsToAdd.length) await db.docs.bulkPut(docsToAdd.map((d) => withVaultScope(d, vaultId)));
    if (foldersToAdd.length) await db.driveNodes.bulkPut(foldersToAdd.map((f) => withVaultScope(f, vaultId)));
    if (contactsToAdd.length) await db.contacts.bulkPut(contactsToAdd.map((c) => withVaultScope(c, vaultId)));
  });

  return {
    docsAdded: docsToAdd.length,
    foldersAdded: foldersToAdd.length,
    contactsAdded: contactsToAdd.length,
  };
}
