import React, { useState } from 'react';
import {
  Briefcase,
  Check,
  KeyRound,
  Pencil,
  Plus,
  Trash2,
  User,
} from 'lucide-react';
import { db, deleteVaultAndData, formatRelativeTime } from '../../core/db';
import { formatCleanHandle } from '../../core/hybridIdentity';
import type { VaultProfileType, VaultRecord } from '../../core/types';
import {
  Button,
  FieldLabel,
  Input,
  MetaLine,
  ModalFrame,
  SectionCard,
  SegmentedControl,
} from '../../components/ui/primitives';

interface VaultProfilesPanelProps {
  activeVault: VaultRecord;
  vaults: VaultRecord[];
  onSwitchVault?: (vaultId: string) => void;
  onAddVault: () => void;
  onVaultUpdated: (vault: VaultRecord) => void;
  onVaultDeleted?: (deletedId: string) => Promise<void> | void;
  onExportBackup: () => void;
  onNotify: (msg: string, tone?: 'neutral' | 'ok' | 'warn' | 'err') => void;
}

function ProfileIcon({ type }: { type?: VaultProfileType }) {
  if (type === 'work') return <Briefcase className="h-3.5 w-3.5 shrink-0" strokeWidth={1.5} />;
  if (type === 'custom') return <KeyRound className="h-3.5 w-3.5 shrink-0" strokeWidth={1.5} />;
  return <User className="h-3.5 w-3.5 shrink-0" strokeWidth={1.5} />;
}

export const VaultProfilesPanel: React.FC<VaultProfilesPanelProps> = ({
  activeVault,
  vaults,
  onSwitchVault,
  onAddVault,
  onVaultUpdated,
  onVaultDeleted,
  onExportBackup,
  onNotify,
}) => {
  const [editing, setEditing] = useState<VaultRecord | null>(null);
  const [editLabel, setEditLabel] = useState('');
  const [editType, setEditType] = useState<VaultProfileType>('personal');
  const [saving, setSaving] = useState(false);

  const [deleteTarget, setDeleteTarget] = useState<VaultRecord | null>(null);
  const [confirmText, setConfirmText] = useState('');
  const [deleting, setDeleting] = useState(false);

  const list = vaults.length > 0 ? vaults : [activeVault];

  const openEdit = (v: VaultRecord) => {
    setEditing(v);
    setEditLabel(v.label || 'Personal');
    setEditType(v.profileType || 'personal');
  };

  const handleSaveProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editing) return;
    const label = editLabel.trim() || 'Personal';
    setSaving(true);
    try {
      const updated: VaultRecord = {
        ...editing,
        label,
        profileType: editType,
      };
      await db.vault.put(updated);
      onVaultUpdated(updated);
      setEditing(null);
      onNotify(`Updated vault profile "${label}".`, 'ok');
    } catch {
      onNotify('Failed to update vault profile.', 'err');
    } finally {
      setSaving(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget) return;
    const requiredWord = (deleteTarget.label || 'DELETE').trim().toUpperCase();
    if (confirmText.trim().toUpperCase() !== requiredWord && confirmText.trim().toUpperCase() !== 'DELETE') {
      return;
    }
    setDeleting(true);
    try {
      await deleteVaultAndData(deleteTarget.id);
      const id = deleteTarget.id;
      setDeleteTarget(null);
      setConfirmText('');
      await onVaultDeleted?.(id);
    } catch {
      onNotify('Failed to delete vault profile.', 'err');
    } finally {
      setDeleting(false);
    }
  };

  return (
    <div className="space-y-6">
      <SectionCard
        title="Vault Profiles"
        description="Each profile isolates its own Mail, Docs, Drive, Calendar, Contacts, Trash, aliases, and custom domains."
        headerRight={
          <Button variant="primary" size="sm" onClick={onAddVault}>
            <Plus className="h-3.5 w-3.5" strokeWidth={1.5} />
            Add Vault
          </Button>
        }
      >
        <div className="divide-y" style={{ borderColor: 'var(--border-hairline)' }}>
          {list.map((v) => {
            const isActive = v.id === activeVault.id;
            const label = v.label || 'Personal';
            return (
              <div
                key={v.id}
                className="flex flex-wrap items-center justify-between gap-3 py-3.5 first:pt-1 last:pb-1"
                style={{ borderColor: 'var(--border-hairline)' }}
              >
                <div className="flex min-w-0 items-center gap-3">
                  <span
                    className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[6px] border"
                    style={{
                      borderColor: isActive ? 'var(--accent)' : 'var(--border-hairline)',
                      color: isActive ? 'var(--accent)' : 'var(--text-muted)',
                      backgroundColor: isActive ? 'var(--accent-subtle)' : 'var(--bg-surface)',
                    }}
                  >
                    <ProfileIcon type={v.profileType} />
                  </span>
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span
                        className="truncate text-[13px] font-semibold"
                        style={{ color: 'var(--text-primary)' }}
                      >
                        {label}
                      </span>
                      <span
                        className="text-[11px] capitalize"
                        style={{ color: isActive ? 'var(--accent)' : 'var(--text-faint)' }}
                      >
                        {isActive ? 'Active' : v.profileType || 'personal'}
                      </span>
                    </div>
                    <MetaLine
                      mono
                      className="mt-0.5"
                      items={[
                        formatCleanHandle(v.handle),
                        v.lastUsedAt ? formatRelativeTime(v.lastUsedAt) : 'Local',
                      ]}
                    />
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  {!isActive && onSwitchVault && (
                    <Button variant="secondary" size="xs" onClick={() => onSwitchVault(v.id)}>
                      Switch
                    </Button>
                  )}
                  {isActive && (
                    <Button variant="secondary" size="xs" onClick={onExportBackup}>
                      Export Backup
                    </Button>
                  )}
                  <Button variant="ghost" size="xs" onClick={() => openEdit(v)}>
                    <Pencil className="h-3.5 w-3.5" strokeWidth={1.5} />
                    Rename
                  </Button>
                  <Button
                    variant="danger"
                    size="xs"
                    onClick={() => {
                      setConfirmText('');
                      setDeleteTarget(v);
                    }}
                  >
                    <Trash2 className="h-3.5 w-3.5" strokeWidth={1.5} />
                    Delete
                  </Button>
                </div>
              </div>
            );
          })}
        </div>
      </SectionCard>

      <ModalFrame
        open={Boolean(editing)}
        onClose={() => setEditing(null)}
        ariaLabel="Rename vault profile"
        maxWidthClass="max-w-sm"
      >
        {editing && (
          <form onSubmit={(e) => void handleSaveProfile(e)} className="space-y-4 p-5">
            <div>
              <h3 className="text-[14px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                Edit Vault Profile
              </h3>
              <p className="mt-1 text-xs" style={{ color: 'var(--text-muted)' }}>
                {formatCleanHandle(editing.handle)}
              </p>
            </div>
            <FieldLabel label="Profile name">
              <Input
                value={editLabel}
                onChange={(e) => setEditLabel(e.target.value)}
                placeholder="e.g. Personal, Work, Consulting"
                autoFocus
              />
            </FieldLabel>
            <FieldLabel label="Profile type">
              <SegmentedControl<VaultProfileType>
                value={editType}
                onChange={setEditType}
                options={[
                  { value: 'personal', label: 'Personal' },
                  { value: 'work', label: 'Work' },
                  { value: 'custom', label: 'Custom' },
                ]}
              />
            </FieldLabel>
            <div className="flex justify-end gap-2 pt-1">
              <Button variant="ghost" size="sm" onClick={() => setEditing(null)}>
                Cancel
              </Button>
              <Button type="submit" variant="primary" size="sm" disabled={saving}>
                <Check className="h-3.5 w-3.5" strokeWidth={1.5} />
                {saving ? 'Saving…' : 'Save'}
              </Button>
            </div>
          </form>
        )}
      </ModalFrame>

      <ModalFrame
        open={Boolean(deleteTarget)}
        onClose={() => setDeleteTarget(null)}
        ariaLabel="Delete vault profile"
        maxWidthClass="max-w-md"
      >
        {deleteTarget && (
          <div className="space-y-4 p-5">
            <div>
              <h3 className="text-[14px] font-semibold" style={{ color: 'var(--semantic-err)' }}>
                Delete "{deleteTarget.label || 'Personal'}" vault?
              </h3>
              <p className="mt-1.5 text-xs leading-relaxed" style={{ color: 'var(--text-muted)' }}>
                This permanently removes the identity keys for{' '}
                <span className="font-mono-tabular" style={{ color: 'var(--text-primary)' }}>
                  {formatCleanHandle(deleteTarget.handle)}
                </span>{' '}
                and all Mail, Docs, Drive files, Calendar events, Contacts, aliases, and Trash items scoped to this vault. Export an encrypted backup first if you may need it again.
              </p>
            </div>
            <FieldLabel label={`Type DELETE or "${deleteTarget.label || 'Personal'}" to confirm`}>
              <Input
                value={confirmText}
                onChange={(e) => setConfirmText(e.target.value)}
                placeholder="DELETE"
                mono
              />
            </FieldLabel>
            <div className="flex justify-end gap-2">
              <Button variant="ghost" size="sm" onClick={() => setDeleteTarget(null)}>
                Cancel
              </Button>
              <Button
                variant="danger"
                size="sm"
                disabled={
                  deleting ||
                  (confirmText.trim().toUpperCase() !== 'DELETE' &&
                    confirmText.trim().toUpperCase() !==
                      (deleteTarget.label || 'Personal').trim().toUpperCase())
                }
                onClick={() => void handleConfirmDelete()}
              >
                <Trash2 className="h-3.5 w-3.5" strokeWidth={1.5} />
                {deleting ? 'Deleting…' : 'Delete Permanently'}
              </Button>
            </div>
          </div>
        )}
      </ModalFrame>
    </div>
  );
};
