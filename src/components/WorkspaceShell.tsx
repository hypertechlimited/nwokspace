import React, { useEffect, useState } from 'react';
import {
  Activity,
  Blocks,
  Briefcase,
  Calendar,
  Camera,
  ChevronsUpDown,
  Columns3,
  FileText,
  GitMerge,
  HardDrive,
  HelpCircle,
  Home,
  Image as ImageIcon,
  Inbox,
  KeyRound,
  Lock,
  Maximize2,
  Menu,
  Minimize2,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRight,
  Plus,
  Search,
  Settings,
  Table2,
  Trash2,
  User,
  Users,
  Video,
  Wallet,
  X,
  Zap,
} from 'lucide-react';
import { formatBytes, getStorageStatus } from '../core/db';
import { formatCleanHandle, GUEST_DEMO_HANDLE } from '../core/hybridIdentity';
import { MODULE_MATURITY, TIER_LABELS } from '../core/moduleRegistry';
import { isHarnessEnabled } from '../core/pluginSdk';
import type { HarnessPrefs, VaultRecord, WorkspaceMode, WorkspaceModule } from '../core/types';
import { subscribeTelemetry, type RoomTelemetry } from '../transport/trysteroService';
import { PWAInstallButton } from './PWAInstallButton';
import { BrandMark, StatusMark } from './ui/marks';
import { Button, IconButton, SegmentedControl, Shortcut } from './ui/primitives';

interface WorkspaceShellProps {
  activeModule: WorkspaceModule;
  onSelectModule: (mod: WorkspaceModule) => void;
  prefs: HarnessPrefs;
  onUpdatePrefs: (patch: Partial<HarnessPrefs>) => void;
  focusMode: boolean;
  onToggleFocus: () => void;
  onOpenPalette: () => void;
  onOpenHelp: () => void;
  onOpenPlugins: () => void;
  vault: VaultRecord | null;
  vaults?: VaultRecord[];
  activeMode?: WorkspaceMode;
  onSwitchMode?: (mode: WorkspaceMode) => void;
  onSwitchVault?: (vaultId: string) => void;
  onAddVault?: () => void;
  onLockVault: () => void;
  onStartClaimVault: () => void;
  unreadCount: number;
  trashCount: number;
  conflictCount?: number;
  onOpenConflicts?: () => void;
  breadcrumbSub?: string;
  children: React.ReactNode;
}

interface NavItem {
  id: WorkspaceModule;
  label: string;
  subAppName: string;
  icon: React.ComponentType<{
    className?: string;
    strokeWidth?: number;
    style?: React.CSSProperties;
  }>;
}

const BASE_NAV_GROUPS: { label: string; items: NavItem[] }[] = [
  {
    label: 'Workspace',
    items: [
      { id: 'home', label: 'Home', subAppName: 'Afno Workspace', icon: Home },
      { id: 'inbox', label: 'Mail', subAppName: 'Afno Mail', icon: Inbox },
      { id: 'calendar', label: 'Calendar', subAppName: 'Afno Calendar', icon: Calendar },
      { id: 'docs', label: 'Docs', subAppName: 'Afno Docs', icon: FileText },
      { id: 'sheets', label: 'Sheets', subAppName: 'Afno Sheets', icon: Table2 },
      { id: 'boards', label: 'Boards', subAppName: 'Afno Boards', icon: Columns3 },
      { id: 'talk', label: 'Talk', subAppName: 'Afno Talk', icon: Video },
      { id: 'drive', label: 'Drive', subAppName: 'Afno Drive', icon: HardDrive },
      { id: 'photos', label: 'Photos', subAppName: 'Afno Photos', icon: ImageIcon },
      { id: 'capture', label: 'Capture', subAppName: 'Afno Capture', icon: Camera },
      { id: 'wallet', label: 'Wallet', subAppName: 'Afno Wallet', icon: Wallet },
      { id: 'trash', label: 'Trash', subAppName: 'Afno Trash', icon: Trash2 },
    ],
  },
  {
    label: 'People',
    items: [
      { id: 'contacts', label: 'Contacts', subAppName: 'Afno Contacts', icon: Users },
    ],
  },
  {
    label: 'System',
    items: [
      { id: 'activity', label: 'Activity', subAppName: 'Afno Audit', icon: Activity },
      { id: 'vault', label: 'Vault', subAppName: 'Afno Vault', icon: KeyRound },
      { id: 'settings', label: 'Settings', subAppName: 'Settings', icon: Settings },
    ],
  },
];

const HARNESS_NAV_ITEM: NavItem = { id: 'harness', label: 'Harness', subAppName: 'Afno Harness', icon: Zap };

function buildNavGroups(harnessEnabled: boolean): { label: string; items: NavItem[] }[] {
  return BASE_NAV_GROUPS.map((group) => {
    if (group.label === 'Workspace' && harnessEnabled) {
      return {
        ...group,
        items: [
          ...group.items.slice(0, group.items.length - 1),
          HARNESS_NAV_ITEM,
          group.items[group.items.length - 1],
        ],
      };
    }
    return group;
  });
}

export const WorkspaceShell: React.FC<WorkspaceShellProps> = ({
  activeModule,
  onSelectModule,
  prefs,
  onUpdatePrefs,
  focusMode,
  onToggleFocus,
  onOpenPalette,
  onOpenHelp,
  onOpenPlugins,
  vault,
  vaults = [],
  activeMode = 'self',
  onSwitchMode,
  onSwitchVault,
  onAddVault,
  onLockVault,
  onStartClaimVault,
  unreadCount,
  trashCount,
  conflictCount = 0,
  onOpenConflicts,
  breadcrumbSub,
  children,
}) => {
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [dismissedPrompt, setDismissedPrompt] = useState(false);
  const [vaultMenuOpen, setVaultMenuOpen] = useState(false);
  const vaultMenuRef = React.useRef<HTMLDivElement | null>(null);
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
    if (!vaultMenuOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setVaultMenuOpen(false);
    };
    const onDown = (e: MouseEvent) => {
      if (vaultMenuRef.current && !vaultMenuRef.current.contains(e.target as Node)) {
        setVaultMenuOpen(false);
      }
    };
    window.addEventListener('keydown', onKey);
    document.addEventListener('mousedown', onDown);
    return () => {
      window.removeEventListener('keydown', onKey);
      document.removeEventListener('mousedown', onDown);
    };
  }, [vaultMenuOpen]);

  useEffect(() => {
    if (!mobileNavOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMobileNavOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [mobileNavOpen]);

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

  const harnessEnabled = isHarnessEnabled(prefs.enabledPlugins);
  const navGroups = buildNavGroups(harnessEnabled);
  const navItems = navGroups.flatMap((g) => g.items);
  const currentNav = navItems.find((n) => n.id === activeModule);
  const collapsed = prefs.railCollapsed;

  const selfLabel = prefs.modeLabels?.self || 'Self';
  const workLabel = prefs.modeLabels?.work || 'Work';

  const renderRailContent = (isCollapsed: boolean, onAfterNav?: () => void) => (
    <div className="flex h-full min-h-0 flex-col select-none">
      {/* 44px Flush Rail Brand Row */}
      <div
        className={`flex h-[44px] shrink-0 items-center border-b ${
          isCollapsed ? 'justify-center px-2' : 'justify-between px-3.5'
        }`}
        style={{ borderColor: 'var(--border-hairline)' }}
      >
        {!isCollapsed && (
          <button
            type="button"
            onClick={() => {
              onSelectModule('home');
              onAfterNav?.();
            }}
            className="flex items-center gap-2 text-[13px] font-semibold tracking-[-0.02em] whitespace-nowrap shrink-0"
            style={{ color: 'var(--text-primary)' }}
          >
            <BrandMark size={16} />
            <span>Afno Workspace</span>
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

      {/* Scrollable Grouped Monoline Navigation */}
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain py-3">
        {!isCollapsed && onSwitchMode && (
          <div className="mb-3 px-2.5 sm:hidden">
            <SegmentedControl<WorkspaceMode>
              fullWidth
              ariaLabel="Workspace mode"
              value={activeMode}
              onChange={(mode) => {
                onSwitchMode(mode);
                onAfterNav?.();
              }}
              options={[
                { value: 'self', label: selfLabel },
                { value: 'work', label: workLabel },
              ]}
            />
          </div>
        )}
        <nav className="space-y-4 px-2" aria-label="Workspace modules">
          {navGroups.map((group) => (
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
                const tier = MODULE_MATURITY[id]?.tier ?? 'core';
                const showTierBadge = !isCollapsed && tier !== 'core' && count === 0;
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
                      isCollapsed
                        ? 'h-[36px] justify-center md:h-[32px]'
                        : 'min-h-[42px] justify-between px-3 md:min-h-0 md:h-[30px] md:px-2.5'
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
                    {showTierBadge && (
                      <span
                        className="font-mono-tabular rounded-[4px] border px-1 py-0.5 text-[9.5px] leading-none uppercase tracking-[0.04em]"
                        style={{
                          borderColor: 'var(--border-hairline)',
                          color: 'var(--text-faint)',
                        }}
                      >
                        {TIER_LABELS[tier]}
                      </span>
                    )}
                  </button>
                );
              })}
              {group.label === 'System' && (
                <button
                  type="button"
                  onClick={() => {
                    onOpenPlugins();
                    onAfterNav?.();
                  }}
                  title={isCollapsed ? 'Plugins' : undefined}
                  className={`flex w-full items-center rounded-[6px] text-[12.5px] font-medium transition-colors whitespace-nowrap hover:bg-[var(--bg-hover)] ${
                    isCollapsed ? 'h-[32px] justify-center' : 'h-[30px] justify-between px-2.5'
                  }`}
                  style={{ color: 'var(--text-muted)' }}
                >
                  <span className="flex items-center gap-2.5 truncate">
                    <Blocks className="h-[15px] w-[15px] shrink-0" strokeWidth={1.5} />
                    {!isCollapsed && <span className="truncate">Plugins</span>}
                  </span>
                  {!isCollapsed && (prefs.enabledPlugins?.length ?? 0) > 0 && (
                    <span
                      className="font-mono-tabular text-[11px] font-medium"
                      style={{ color: 'var(--text-faint)' }}
                    >
                      {prefs.enabledPlugins!.length}
                    </span>
                  )}
                </button>
              )}
            </div>
          ))}
        </nav>
      </div>

      {/* Rail Footer */}
      <div
        ref={vaultMenuRef}
        className="relative shrink-0 space-y-2 border-t p-2.5"
        style={{ borderColor: 'var(--border-hairline)' }}
      >
        <PWAInstallButton compact={isCollapsed} />

        {vault && vaultMenuOpen && !isCollapsed && (
          <div
            className="absolute right-2.5 bottom-full left-2.5 z-30 mb-1.5 overflow-hidden rounded-[6px] border"
            style={{
              backgroundColor: 'var(--bg-elevated)',
              borderColor: 'var(--border-strong)',
              boxShadow: 'var(--shadow-md)',
            }}
          >
            <div
              className="border-b px-3 py-2 text-[11px] font-medium"
              style={{ borderColor: 'var(--border-hairline)', color: 'var(--text-faint)' }}
            >
              Switch Vault
            </div>
            <div className="divide-y" style={{ borderColor: 'var(--border-hairline)' }}>
              {vaults.map((v) => {
                const isActive = v.id === vault.id;
                const Icon =
                  v.profileType === 'work'
                    ? Briefcase
                    : v.profileType === 'custom'
                      ? KeyRound
                      : User;
                return (
                  <button
                    key={v.id}
                    type="button"
                    onClick={() => {
                      setVaultMenuOpen(false);
                      onAfterNav?.();
                      if (!isActive) onSwitchVault?.(v.id);
                    }}
                    className="flex w-full items-center gap-2.5 px-3 py-2 text-left text-xs transition-colors hover:bg-[var(--bg-hover)]"
                    style={{
                      backgroundColor: isActive ? 'var(--bg-active)' : 'transparent',
                      borderColor: 'var(--border-hairline)',
                    }}
                  >
                    <Icon
                      className="h-3.5 w-3.5 shrink-0"
                      strokeWidth={1.5}
                      style={{ color: isActive ? 'var(--accent)' : 'var(--text-muted)' }}
                    />
                    <div className="min-w-0 flex-1">
                      <p className="truncate font-medium" style={{ color: 'var(--text-primary)' }}>
                        {v.label || 'Personal'}
                      </p>
                      <p
                        className="font-mono-tabular truncate text-[10.5px]"
                        style={{ color: 'var(--text-faint)' }}
                      >
                        {formatCleanHandle(v.handle)}
                      </p>
                    </div>
                  </button>
                );
              })}
            </div>
            <div
              className="flex items-center justify-between border-t px-2 py-1.5"
              style={{ borderColor: 'var(--border-hairline)' }}
            >
              <button
                type="button"
                onClick={() => {
                  setVaultMenuOpen(false);
                  onAfterNav?.();
                  onAddVault?.();
                }}
                className="flex flex-1 items-center gap-1.5 rounded-[4px] px-2 py-1.5 text-[11.5px] font-medium hover:bg-[var(--bg-hover)]"
                style={{ color: 'var(--accent)' }}
              >
                <Plus className="h-3.5 w-3.5" strokeWidth={1.5} />
                Add Vault
              </button>
              <button
                type="button"
                onClick={() => {
                  setVaultMenuOpen(false);
                  onLockVault();
                }}
                className="flex items-center gap-1 rounded-[4px] px-2 py-1.5 text-[11.5px] font-medium hover:bg-[var(--bg-hover)]"
                style={{ color: 'var(--text-muted)' }}
              >
                <Lock className="h-3 w-3" strokeWidth={1.5} />
                Lock
              </button>
            </div>
          </div>
        )}

        {vault && (
          <Button
            variant="secondary"
            size="sm"
            fullWidth
            onClick={onLockVault}
            title="Lock vault & clear session key across all tabs"
            className={isCollapsed ? 'px-0' : 'justify-start px-2.5'}
          >
            <Lock className="h-3.5 w-3.5 shrink-0" strokeWidth={1.5} />
            {!isCollapsed && <span>Lock Vault</span>}
          </Button>
        )}

        {!isCollapsed && (
          <div className="px-1 pt-0.5">
            {vault ? (
              <button
                type="button"
                onClick={() => setVaultMenuOpen((o) => !o)}
                className="flex w-full items-center justify-between gap-2 rounded-[6px] px-1.5 py-1.5 text-left transition-colors hover:bg-[var(--bg-hover)]"
                title="Switch vault profile or add a Work/Personal identity"
              >
                <div className="flex min-w-0 items-center gap-2">
                  <StatusMark
                    variant={telemetry.connectedPeers > 0 ? 'connected' : 'verified'}
                    size={13}
                    title={telemetry.connectedPeers > 0 ? 'Peer channel connected' : 'Local vault unlocked'}
                  />
                  <div className="min-w-0">
                    <p
                      className="truncate text-[11.5px] font-medium"
                      style={{ color: 'var(--text-primary)' }}
                    >
                      {vault.label || 'Personal'}
                    </p>
                    <p
                      className="font-mono-tabular truncate text-[10.5px]"
                      style={{ color: 'var(--text-faint)' }}
                    >
                      {formatCleanHandle(vault.handle)}
                    </p>
                  </div>
                </div>
                <ChevronsUpDown
                  className="h-3.5 w-3.5 shrink-0"
                  strokeWidth={1.5}
                  style={{ color: 'var(--text-faint)' }}
                />
              </button>
            ) : (
              <button
                type="button"
                onClick={onStartClaimVault}
                className="px-1.5 py-1 text-left text-[11.5px] font-medium underline-offset-2 hover:underline"
                style={{ color: 'var(--accent)' }}
              >
                Create Afno Vault
              </button>
            )}
            <p
              className="font-mono-tabular mt-1 truncate px-1.5 text-[10.5px]"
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

  const mobileBottomItems: Array<{
    id: WorkspaceModule | 'more';
    label: string;
    icon: React.ComponentType<{ className?: string; strokeWidth?: number; style?: React.CSSProperties }>;
    badge?: number;
  }> = [
    { id: 'home', label: 'Home', icon: Home },
    { id: 'inbox', label: 'Mail', icon: Inbox, badge: unreadCount },
    { id: 'wallet', label: 'Wallet', icon: Wallet },
    { id: 'vault', label: 'Vault', icon: KeyRound },
    { id: 'more', label: 'More', icon: Menu },
  ];

  return (
    <div
      className="nw-h-dvh flex w-full overflow-hidden"
      style={{ backgroundColor: 'var(--bg-canvas)', color: 'var(--text-primary)' }}
    >
      {/* Desktop Left Rail (224px expanded / 52px collapsed on lg+) */}
      {!focusMode && (
        <aside
          className="hidden h-full shrink-0 border-r lg:block"
          style={{
            width: collapsed ? 52 : 224,
            backgroundColor: 'var(--bg-rail)',
            borderColor: 'var(--border-hairline)',
          }}
        >
          {renderRailContent(collapsed)}
        </aside>
      )}

      {/* Tablet Auto-Compact Icon Rail (56px on md:768px–1023px) */}
      {!focusMode && (
        <aside
          className="hidden h-full w-[56px] shrink-0 border-r md:block lg:hidden"
          style={{
            backgroundColor: 'var(--bg-rail)',
            borderColor: 'var(--border-hairline)',
          }}
        >
          {renderRailContent(true)}
        </aside>
      )}

      {/* Mobile & Tablet Slide-Out Sheet Drawer */}
      {mobileNavOpen && (
        <div className="fixed inset-0 z-50 flex lg:hidden">
          <div
            className="nw-backdrop fixed inset-0"
            onClick={() => setMobileNavOpen(false)}
          />
          <aside
            role="dialog"
            aria-modal="true"
            aria-label="Workspace navigation drawer"
            className="nw-drawer-left nw-safe-top nw-safe-bottom relative z-[51] h-full w-[272px] max-w-[82vw] overflow-hidden rounded-r-2xl border-r"
            style={{
              backgroundColor: 'var(--bg-rail)',
              borderColor: 'var(--border-strong)',
              boxShadow: 'var(--shadow-float)',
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
          className="nw-safe-top nw-wco-drag flex min-h-[44px] shrink-0 items-center justify-between gap-2 border-b px-3 sm:gap-4 sm:px-4"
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
              {currentNav?.subAppName ?? currentNav?.label}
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
            {onSwitchMode && (
              <div className="hidden sm:block" title="Switch isolated workspace mode (Ctrl+Shift+M)">
                <SegmentedControl<WorkspaceMode>
                  ariaLabel="Workspace mode"
                  value={activeMode}
                  onChange={onSwitchMode}
                  options={[
                    { value: 'self', label: selfLabel },
                    { value: 'work', label: workLabel },
                  ]}
                />
              </div>
            )}

            {conflictCount > 0 && onOpenConflicts && (
              <Button
                variant="secondary"
                size="xs"
                onClick={onOpenConflicts}
                className="h-[28px] gap-1.5 px-2"
                style={{ color: 'var(--semantic-warn)' }}
                title="Review sync conflicts"
              >
                <GitMerge className="h-3.5 w-3.5" strokeWidth={1.5} />
                <span className="tabular-nums text-[11px]">{conflictCount}</span>
              </Button>
            )}

            <Button
              variant="secondary"
              size="xs"
              onClick={onOpenPalette}
              aria-label="Open command palette"
              className="h-[28px] gap-2 px-2 sm:gap-2.5 sm:px-2.5"
              style={{ color: 'var(--text-muted)' }}
            >
              <Search className="h-3.5 w-3.5 shrink-0 sm:h-3 sm:w-3" strokeWidth={1.5} />
              <span className="hidden text-[11.5px] sm:inline">Commands</span>
              <Shortcut keys={['⌘', 'K']} className="hidden sm:inline-flex" />
            </Button>

            <IconButton
              size="xs"
              className="hidden h-[28px] w-[28px] sm:inline-flex"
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
              className="h-[28px] w-[28px]"
            >
              <PanelRight className="h-3.5 w-3.5" strokeWidth={1.5} />
            </IconButton>
          </div>
        </header>

        {/* Quiet Persistent Setup Bar for Guest Mode */}
        {!vault && !dismissedPrompt && !focusMode && (
          <div
            className="flex items-center justify-between gap-2 border-b px-3 py-2 text-xs sm:gap-3 sm:px-4"
            style={{
              backgroundColor: 'var(--bg-rail)',
              borderColor: 'var(--border-hairline)',
            }}
          >
            <p className="truncate" style={{ color: 'var(--text-muted)' }}>
              Local preview as{' '}
              <span className="font-mono-tabular" style={{ color: 'var(--text-secondary)' }}>
                {GUEST_DEMO_HANDLE}
              </span>
              <span className="hidden sm:inline">
                {' '}— create a vault to upgrade to{' '}
                <span className="font-mono-tabular" style={{ color: 'var(--text-secondary)' }}>
                  you@afno.me
                </span>{' '}
                or your custom domain with Self &amp; Work modes.
              </span>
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
        <main className="nw-pane-container min-h-0 flex-1 overflow-hidden">{children}</main>

        {/* Mobile Thumb-Zone Bottom Navigation Bar (<768px · 54px height <= 15% sticky chrome) */}
        {!focusMode && (
          <nav
            aria-label="Quick navigation"
            className="nw-safe-bottom grid h-[48px] shrink-0 grid-cols-5 items-center border-t md:hidden"
            style={{
              backgroundColor: 'var(--bg-rail)',
              borderColor: 'var(--border-hairline)',
              boxSizing: 'content-box',
            }}
          >
            {mobileBottomItems.map(({ id, label, icon: Icon, badge }) => {
              const active = id !== 'more' && activeModule === id;
              return (
                <button
                  key={id}
                  type="button"
                  onClick={() => {
                    if (id === 'more') {
                      setMobileNavOpen(true);
                    } else {
                      onSelectModule(id);
                    }
                  }}
                  aria-label={label}
                  aria-current={active ? 'page' : undefined}
                  className="relative flex h-full min-h-[44px] flex-col items-center justify-center gap-1 transition-colors"
                  style={{ color: active ? 'var(--accent)' : 'var(--text-muted)' }}
                >
                  <span className="relative">
                    <Icon className="h-[19px] w-[19px]" strokeWidth={active ? 2 : 1.5} />
                    {typeof badge === 'number' && badge > 0 && (
                      <span
                        className="font-mono-tabular absolute -right-2 -top-1 rounded-full px-1 text-[9px] font-semibold leading-tight"
                        style={{
                          backgroundColor: 'var(--accent)',
                          color: 'var(--accent-fg)',
                        }}
                      >
                        {badge > 99 ? '99+' : badge}
                      </span>
                    )}
                  </span>
                  <span className="text-[10.5px] font-medium leading-none">{label}</span>
                </button>
              );
            })}
          </nav>
        )}
      </div>
    </div>
  );
};
