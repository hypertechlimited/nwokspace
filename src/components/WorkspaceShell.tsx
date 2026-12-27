import React, { useEffect, useState } from 'react';
import {
  Camera,
  FileText,
  HardDrive,
  HelpCircle,
  Home,
  Inbox,
  KeyRound,
  Lock,
  Maximize2,
  Menu,
  Minimize2,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRight,
  Search,
  Settings,
  Trash2,
  Users,
  X,
} from 'lucide-react';
import { formatBytes, getStorageStatus } from '../core/db';
import type { HarnessPrefs, VaultRecord, WorkspaceModule } from '../core/types';
import { subscribeTelemetry, type RoomTelemetry } from '../transport/trysteroService';
import { PWAInstallButton } from './PWAInstallButton';
import { BrandMark, StatusMark } from './ui/marks';
import { Button, IconButton, Shortcut } from './ui/primitives';

interface WorkspaceShellProps {
  activeModule: WorkspaceModule;
  onSelectModule: (mod: WorkspaceModule) => void;
  prefs: HarnessPrefs;
  onUpdatePrefs: (patch: Partial<HarnessPrefs>) => void;
  focusMode: boolean;
  onToggleFocus: () => void;
  onOpenPalette: () => void;
  onOpenHelp: () => void;
  vault: VaultRecord | null;
  onLockVault: () => void;
  onStartClaimVault: () => void;
  unreadCount: number;
  trashCount: number;
  breadcrumbSub?: string;
  children: React.ReactNode;
}

interface NavItem {
  id: WorkspaceModule;
  label: string;
  icon: React.ComponentType<{
    className?: string;
    strokeWidth?: number;
    style?: React.CSSProperties;
  }>;
}

const NAV_GROUPS: { label: string; items: NavItem[] }[] = [
  {
    label: 'Workspace',
    items: [
      { id: 'home', label: 'Home', icon: Home },
      { id: 'inbox', label: 'Inbox', icon: Inbox },
      { id: 'docs', label: 'Docs', icon: FileText },
      { id: 'drive', label: 'Drive', icon: HardDrive },
      { id: 'capture', label: 'Capture', icon: Camera },
    ],
  },
  {
    label: 'People',
    items: [
      { id: 'contacts', label: 'Contacts', icon: Users },
      { id: 'trash', label: 'Trash', icon: Trash2 },
    ],
  },
  {
    label: 'System',
    items: [
      { id: 'vault', label: 'Identity Vault', icon: KeyRound },
      { id: 'settings', label: 'Settings', icon: Settings },
    ],
  },
];

const NAV_ITEMS: NavItem[] = NAV_GROUPS.flatMap((g) => g.items);

export const WorkspaceShell: React.FC<WorkspaceShellProps> = ({
  activeModule,
  onSelectModule,
  prefs,
  onUpdatePrefs,
  focusMode,
  onToggleFocus,
  onOpenPalette,
  onOpenHelp,
  vault,
  onLockVault,
  onStartClaimVault,
  unreadCount,
  trashCount,
  breadcrumbSub,
  children,
}) => {
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [dismissedPrompt, setDismissedPrompt] = useState(false);
  const [telemetry, setTelemetry] = useState<RoomTelemetry>({
    strategy: prefs.relayStrategy,
    activeRooms: 0,
    connectedPeers: 0,
    openRelays: 0,
  });
  const [storageInfo, setStorageInfo] = useState<{ usageBytes: number; persisted: boolean }>({
    usageBytes: 0,
    persisted: false,
  });

  useEffect(() => {
    const unsub = subscribeTelemetry(setTelemetry);
    const loadStorage = async () => {
      const info = await getStorageStatus();
      setStorageInfo({ usageBytes: info.usageBytes, persisted: info.persisted });
    };
    void loadStorage();
    const timer = window.setInterval(() => void loadStorage(), 15_000);
    return () => {
      unsub();
      window.clearInterval(timer);
    };
  }, []);

  const currentNav = NAV_ITEMS.find((n) => n.id === activeModule);
  const collapsed = prefs.railCollapsed;

  const renderRailContent = (isCollapsed: boolean, onAfterNav?: () => void) => (
    <div className="flex h-full flex-col justify-between select-none">
      <div>
        {/* 44px Flush Rail Brand Row */}
        <div
          className={`flex h-[44px] items-center border-b ${
            isCollapsed ? 'justify-center px-2' : 'justify-between px-3.5'
          }`}
          style={{ borderColor: 'var(--border-hairline)' }}
        >
          {!isCollapsed && (
            <button
              type="button"
              onClick={() => onSelectModule('home')}
              className="flex items-center gap-2 text-[13px] font-semibold tracking-[-0.02em] whitespace-nowrap shrink-0"
              style={{ color: 'var(--text-primary)' }}
            >
              <BrandMark size={16} />
              <span>nWokspace</span>
            </button>
          )}
          <IconButton
            size="xs"
            onClick={() => onUpdatePrefs({ railCollapsed: !collapsed })}
            title={isCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            aria-label={isCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            className="hidden md:inline-flex"
          >
            {isCollapsed ? (
              <PanelLeftOpen className="h-3.5 w-3.5" strokeWidth={1.5} />
            ) : (
              <PanelLeftClose className="h-3.5 w-3.5" strokeWidth={1.5} />
            )}
          </IconButton>
          {onAfterNav && (
            <IconButton
              size="xs"
              onClick={onAfterNav}
              aria-label="Close navigation menu"
              className="md:hidden"
            >
              <X className="h-4 w-4" strokeWidth={1.5} />
            </IconButton>
          )}
        </div>

        {/* Grouped Monoline Navigation */}
        <nav className="mt-3 space-y-4 px-2" aria-label="Workspace modules">
          {NAV_GROUPS.map((group) => (
            <div key={group.label} className="space-y-0.5">
              {!isCollapsed && (
                <p
                  className="px-2.5 pb-1 text-[11px] font-medium"
                  style={{ color: 'var(--text-faint)' }}
                >
                  {group.label}
                </p>
              )}
              {group.items.map(({ id, label, icon: Icon }) => {
                const active = activeModule === id;
                const count = id === 'inbox' ? unreadCount : id === 'trash' ? trashCount : 0;
                return (
                  <button
                    key={id}
                    type="button"
                    onClick={() => {
                      onSelectModule(id);
                      onAfterNav?.();
                    }}
                    title={isCollapsed ? label : undefined}
                    className={`flex w-full items-center rounded-[6px] text-[12.5px] font-medium transition-colors whitespace-nowrap ${
                      isCollapsed ? 'h-[32px] justify-center' : 'h-[30px] justify-between px-2.5'
                    }`}
                    style={{
                      backgroundColor: active ? 'var(--bg-active)' : 'transparent',
                      color: active ? 'var(--text-primary)' : 'var(--text-muted)',
                      boxShadow: active ? 'inset 0 1px 0 var(--sheen-top)' : 'none',
                    }}
                  >
                    <span className="flex items-center gap-2.5 truncate">
                      <Icon
                        className="h-[15px] w-[15px] shrink-0"
                        strokeWidth={1.5}
                        style={active ? { color: 'var(--accent)' } : undefined}
                      />
                      {!isCollapsed && <span className="truncate">{label}</span>}
                    </span>
                    {!isCollapsed && count > 0 && (
                      <span
                        className="font-mono-tabular text-[11px] font-medium"
                        style={{ color: id === 'inbox' ? 'var(--accent)' : 'var(--text-faint)' }}
                      >
                        {count}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          ))}
        </nav>
      </div>

      {/* Rail Footer */}
      <div className="space-y-2 border-t p-2.5" style={{ borderColor: 'var(--border-hairline)' }}>
        <PWAInstallButton compact={isCollapsed} />

        {vault && (
          <Button
            variant="secondary"
            size="sm"
            fullWidth
            onClick={onLockVault}
            title="Lock vault across all tabs"
            className={isCollapsed ? 'px-0' : 'justify-start px-2.5'}
          >
            <Lock className="h-3.5 w-3.5 shrink-0" strokeWidth={1.5} />
            {!isCollapsed && <span>Lock Vault</span>}
          </Button>
        )}

        {!isCollapsed && (
          <div className="px-1.5 pt-1">
            {vault ? (
              <div className="flex items-center gap-2">
                <StatusMark
                  variant={telemetry.connectedPeers > 0 ? 'connected' : 'verified'}
                  size={13}
                  title={telemetry.connectedPeers > 0 ? 'Peer channel connected' : 'Local vault unlocked'}
                />
                <p
                  className="font-mono-tabular truncate text-[11.5px] font-medium"
                  style={{ color: 'var(--text-primary)' }}
                  title={vault.handle}
                >
                  {vault.handle}
                </p>
              </div>
            ) : (
              <button
                type="button"
                onClick={onStartClaimVault}
                className="text-left text-[11.5px] font-medium underline-offset-2 hover:underline"
                style={{ color: 'var(--accent)' }}
              >
                Claim @handle vault
              </button>
            )}
            <p
              className="font-mono-tabular mt-1.5 truncate text-[10.5px]"
              style={{ color: 'var(--text-faint)' }}
              title="Relay transport, connected peers, and local storage usage"
            >
              {telemetry.strategy} · {telemetry.connectedPeers} peers ·{' '}
              {formatBytes(storageInfo.usageBytes)}
            </p>
          </div>
        )}
      </div>
    </div>
  );

  return (
    <div
      className="flex h-screen w-screen overflow-hidden"
      style={{ backgroundColor: 'var(--bg-canvas)', color: 'var(--text-primary)' }}
    >
      {/* Desktop Left Rail (224px expanded / 52px collapsed) */}
      {!focusMode && (
        <aside
          className="hidden h-full shrink-0 border-r md:block"
          style={{
            width: collapsed ? 52 : 224,
            backgroundColor: 'var(--bg-rail)',
            borderColor: 'var(--border-hairline)',
          }}
        >
          {renderRailContent(collapsed)}
        </aside>
      )}

      {/* Mobile Drawer */}
      {mobileNavOpen && (
        <div className="fixed inset-0 z-40 flex md:hidden">
          <div
            className="nw-backdrop fixed inset-0"
            onClick={() => setMobileNavOpen(false)}
          />
          <aside
            className="relative z-50 h-full w-[248px] border-r"
            style={{
              backgroundColor: 'var(--bg-rail)',
              borderColor: 'var(--border-strong)',
            }}
          >
            {renderRailContent(false, () => setMobileNavOpen(false))}
          </aside>
        </div>
      )}

      {/* Main Viewport Container */}
      <div className="flex min-w-0 flex-1 flex-col">
        {/* 44px Flush Top Header Bar */}
        <header
          className="flex h-[44px] shrink-0 items-center justify-between gap-4 border-b px-4"
          style={{
            backgroundColor: 'var(--bg-canvas)',
            borderColor: 'var(--border-hairline)',
          }}
        >
          <div className="flex min-w-0 items-center gap-2">
            <IconButton
              size="xs"
              onClick={() => setMobileNavOpen(true)}
              aria-label="Open navigation menu"
              className="md:hidden"
            >
              <Menu className="h-4 w-4" strokeWidth={1.5} />
            </IconButton>

            <span
              className="text-[12.5px] font-medium whitespace-nowrap shrink-0"
              style={{ color: breadcrumbSub ? 'var(--text-muted)' : 'var(--text-primary)' }}
            >
              {currentNav?.label}
            </span>
            {breadcrumbSub && (
              <>
                <span className="text-xs select-none" style={{ color: 'var(--text-faint)' }}>/</span>
                <span
                  className="truncate text-[12.5px] font-medium"
                  style={{ color: 'var(--text-primary)' }}
                >
                  {breadcrumbSub}
                </span>
              </>
            )}
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            <Button
              variant="secondary"
              size="xs"
              onClick={onOpenPalette}
              className="h-[28px] gap-2.5 px-2.5"
              style={{ color: 'var(--text-muted)' }}
            >
              <Search className="h-3 w-3 shrink-0" strokeWidth={1.5} />
              <span className="hidden text-[11.5px] sm:inline">Commands</span>
              <Shortcut keys={['⌘', 'K']} className="hidden sm:inline-flex" />
            </Button>

            <IconButton
              size="xs"
              className="h-[28px] w-[28px]"
              onClick={onOpenHelp}
              title="Help & Quick Start"
              aria-label="Open help drawer"
            >
              <HelpCircle className="h-3.5 w-3.5" strokeWidth={1.5} />
            </IconButton>

            <IconButton
              size="xs"
              className="h-[28px] w-[28px]"
              active={focusMode}
              onClick={onToggleFocus}
              title={focusMode ? 'Exit Focus Mode (Ctrl+\\)' : 'Focus Mode (Ctrl+\\)'}
              aria-label="Toggle focus mode"
              style={focusMode ? { color: 'var(--accent)' } : undefined}
            >
              {focusMode ? (
                <Minimize2 className="h-3.5 w-3.5" strokeWidth={1.5} />
              ) : (
                <Maximize2 className="h-3.5 w-3.5" strokeWidth={1.5} />
              )}
            </IconButton>

            <IconButton
              size="xs"
              active={prefs.inspectorOpen}
              onClick={() => onUpdatePrefs({ inspectorOpen: !prefs.inspectorOpen })}
              title={prefs.inspectorOpen ? 'Hide inspector' : 'Show inspector'}
              aria-label="Toggle inspector pane"
              className="hidden h-[28px] w-[28px] lg:inline-flex"
            >
              <PanelRight className="h-3.5 w-3.5" strokeWidth={1.5} />
            </IconButton>
          </div>
        </header>

        {/* Quiet Persistent Setup Bar for Guest Mode */}
        {!vault && !dismissedPrompt && !focusMode && (
          <div
            className="flex items-center justify-between gap-3 border-b px-4 py-2 text-xs"
            style={{
              backgroundColor: 'var(--bg-rail)',
              borderColor: 'var(--border-hairline)',
            }}
          >
            <p className="truncate" style={{ color: 'var(--text-muted)' }}>
              Local workspace mode — claim a cryptographic{' '}
              <span className="font-mono-tabular" style={{ color: 'var(--text-secondary)' }}>
                @username@domain
              </span>{' '}
              vault to enable sealed-sender messaging and PIN lock.
            </p>
            <div className="flex items-center gap-1.5 shrink-0">
              <Button variant="primary" size="xs" onClick={onStartClaimVault}>
                Create Vault
              </Button>
              <IconButton
                size="xs"
                onClick={() => setDismissedPrompt(true)}
                aria-label="Dismiss vault prompt"
              >
                <X className="h-3.5 w-3.5" strokeWidth={1.5} />
              </IconButton>
            </div>
          </div>
        )}

        {/* Active Module Content Viewport */}
        <main className="min-h-0 flex-1 overflow-hidden">{children}</main>
      </div>
    </div>
  );
};
