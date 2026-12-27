/**
 * @file recentItems.ts
 * @description Tracks recently visited workspace items in localStorage for
 * the universal Command Palette (Cmd/Ctrl+K).
 */

import type { WorkspaceModule } from './types';

export interface RecentItemEntry {
  id: string;
  kind: 'doc' | 'drive' | 'contact' | 'thread';
  module: WorkspaceModule;
  label: string;
  subtitle?: string;
  visitedAt: number;
}

const STORAGE_KEY = 'nw-recent-items-v1';
const MAX_ITEMS = 8;

export function getRecentItems(): RecentItemEntry[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.slice(0, MAX_ITEMS) : [];
  } catch {
    return [];
  }
}

export function recordRecentItem(entry: Omit<RecentItemEntry, 'visitedAt'>): void {
  try {
    const existing = getRecentItems().filter(
      (item) => !(item.kind === entry.kind && item.id === entry.id)
    );
    const next: RecentItemEntry[] = [
      { ...entry, visitedAt: Date.now() },
      ...existing,
    ].slice(0, MAX_ITEMS);
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Ignore storage quota errors in private windows
  }
}
