import React, { useState } from 'react';
import { Lock, Plus, Search, Send, Settings2, Trash2 } from 'lucide-react';
import {
  BrandMark,
  KeySuiteMark,
  ProgressArc,
  SealMark,
  StatusMark,
  type StatusMarkVariant,
} from '../../components/ui/marks';
import {
  Button,
  FieldLabel,
  IconButton,
  Input,
  Keycap,
  MetaLine,
  SectionCard,
  SegmentedControl,
  SettingRow,
  Shortcut,
  SurfaceCard,
  Textarea,
} from '../../components/ui/primitives';
import type { AccentPreset, ThemeMode } from '../../core/types';

interface DesignSystemSpecimenProps {
  theme: ThemeMode;
  accent: AccentPreset;
  onThemeChange: (next: ThemeMode) => void;
}

const SURFACE_TOKENS = [
  { name: '--bg-canvas', role: 'Primary workspace canvas' },
  { name: '--bg-rail', role: 'Sidebar & inspector rails' },
  { name: '--bg-surface', role: 'Recessed control tracks' },
  { name: '--bg-elevated', role: 'Cards, buttons & modals' },
  { name: '--bg-input', role: 'Inset form field well' },
];

const SEMANTIC_TOKENS = [
  { name: '--text-primary', role: 'Primary ink' },
  { name: '--text-secondary', role: 'Reading prose' },
  { name: '--text-muted', role: 'Metadata & hints' },
  { name: '--accent', role: 'Rare signal & focus ring' },
  { name: '--semantic-ok', role: 'Verified / connected' },
  { name: '--semantic-warn', role: 'Queued / key changed' },
  { name: '--semantic-err', role: 'Destructive / error' },
];

const ALL_STATUS_MARKS: { variant: StatusMarkVariant; label: string }[] = [
  { variant: 'draft', label: 'Draft' },
  { variant: 'queued', label: 'Queued' },
  { variant: 'sent', label: 'Sent' },
  { variant: 'delivered', label: 'Delivered' },
  { variant: 'read', label: 'Read' },
  { variant: 'verified', label: 'Verified' },
  { variant: 'unverified', label: 'Unverified' },
  { variant: 'changed', label: 'Key changed' },
  { variant: 'syncing', label: 'Syncing' },
  { variant: 'connected', label: 'Connected' },
  { variant: 'offline', label: 'Offline' },
  { variant: 'error', label: 'Error' },
  { variant: 'locked', label: 'Locked' },
];

export const DesignSystemSpecimen: React.FC<DesignSystemSpecimenProps> = ({
  theme,
  accent,
  onThemeChange,
}) => {
  const [sampleTab, setSampleTab] = useState<'all' | 'verified' | 'drafts'>('verified');

  return (
    <div className="space-y-6 nw-animate-in">
      {/* Live Theme Preview Header */}
      <SectionCard
        title="Surface Ladder & Restraint"
        description="Four-step luminance hierarchy with translucent hairlines and a 1px top inner sheen."
        headerRight={
          <SegmentedControl
            ariaLabel="Preview color theme"
            value={theme}
            onChange={onThemeChange}
            options={[
              { value: 'light', label: 'Light' },
              { value: 'dark', label: 'Dark' },
              { value: 'oled', label: 'OLED' },
            ]}
          />
        }
      >
        <div className="grid grid-cols-2 gap-4 px-5 py-4 sm:grid-cols-5">
          {SURFACE_TOKENS.map((t) => (
            <div key={t.name} className="min-w-0">
              <div
                className="h-12 w-full rounded-[6px] border"
                style={{
                  backgroundColor: `var(${t.name})`,
                  borderColor: 'var(--border-strong)',
                  boxShadow: 'inset 0 1px 0 var(--sheen-top)',
                }}
              />
              <p className="font-mono-tabular mt-2 truncate text-[11px] font-medium" style={{ color: 'var(--text-primary)' }}>
                {t.name.replace('--bg-', '')}
              </p>
              <p className="mt-0.5 text-[11px] leading-snug" style={{ color: 'var(--text-faint)' }}>
                {t.role}
              </p>
            </div>
          ))}
        </div>

        <div className="grid grid-cols-2 gap-3 px-5 py-4 sm:grid-cols-4">
          {SEMANTIC_TOKENS.map((t) => (
            <div key={t.name} className="flex items-center gap-2.5 min-w-0">
              <span
                className="h-4 w-4 shrink-0 rounded-[4px] border"
                style={{
                  backgroundColor: `var(${t.name})`,
                  borderColor: 'var(--border-strong)',
                }}
              />
              <div className="min-w-0">
                <p className="font-mono-tabular truncate text-[11px]" style={{ color: 'var(--text-primary)' }}>
                  {t.name.replace('--', '')}
                </p>
                <p className="truncate text-[10.5px]" style={{ color: 'var(--text-faint)' }}>
                  {t.role}
                </p>
              </div>
            </div>
          ))}
          <div className="flex items-center gap-2.5 min-w-0">
            <BrandMark size={16} style={{ color: 'var(--text-primary)' }} />
            <div className="min-w-0">
              <p className="font-mono-tabular truncate text-[11px]" style={{ color: 'var(--text-primary)' }}>
                accent: {accent}
              </p>
              <p className="truncate text-[10.5px]" style={{ color: 'var(--text-faint)' }}>
                Monochrome first
              </p>
            </div>
          </div>
        </div>
      </SectionCard>

      {/* Typography Hierarchy */}
      <SectionCard
        title="Optical Typography"
        description="Plus Jakarta Sans with optical dark-mode tracking compensation paired with tabular JetBrains Mono."
      >
        <div className="px-5 py-4">
          <p className="text-[11px]" style={{ color: 'var(--text-faint)' }}>
            Display · 22px SemiBold · -0.028em
          </p>
          <p
            className="mt-1 text-[22px] font-semibold leading-[1.2] tracking-[-0.028em]"
            style={{ color: 'var(--text-primary)' }}
          >
            Zero-knowledge local workspace
          </p>
        </div>

        <div className="px-5 py-4">
          <p className="text-[11px]" style={{ color: 'var(--text-faint)' }}>
            Editorial Prose · 65ch Measure · 1.65 Leading
          </p>
          <p
            className="mt-1.5 max-w-[65ch] text-[14.5px] leading-[1.65]"
            style={{ color: 'var(--text-secondary)' }}
          >
            Calm reading surfaces separate authoring from chrome. Hairline rules replace heavy card boxes so your attention stays on words, verified keys, and decisions.
          </p>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-4 px-5 py-4">
          <div>
            <p className="text-[11px]" style={{ color: 'var(--text-faint)' }}>
              Tabular Monospace · Cryptographic Figures
            </p>
            <p className="font-mono-tabular mt-1 text-[13px]" style={{ color: 'var(--text-primary)' }}>
              ED25-9F4A-C02E-81B7 · 19 MiB · 600,000 iter · 04:12.88
            </p>
          </div>
          <MetaLine mono items={['v3 Sealed', 'OPFS + IDB', '1.5px stroke']} />
        </div>
      </SectionCard>

      {/* Tactile Buttons & Controls */}
      <SectionCard
        title="Buttons & Tactile Controls"
        description="6px radius, 1px translucent hairline, top inset sheen, and physical 0.98 press response."
      >
        <div className="space-y-4 px-5 py-4">
          <div>
            <p className="mb-2.5 text-[11px]" style={{ color: 'var(--text-faint)' }}>
              Variants (monochrome primary, rare indigo commit)
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <Button variant="primary" size="md">
                <Plus className="h-3.5 w-3.5" strokeWidth={1.5} />
                Primary
              </Button>
              <Button variant="secondary" size="md">
                <Settings2 className="h-3.5 w-3.5" strokeWidth={1.5} />
                Secondary
              </Button>
              <Button variant="accent" size="md">
                <Send className="h-3.5 w-3.5" strokeWidth={1.5} />
                Commit Accent
              </Button>
              <Button variant="ghost" size="md">
                Ghost
              </Button>
              <Button variant="danger" size="md">
                <Trash2 className="h-3.5 w-3.5" strokeWidth={1.5} />
                Destructive
              </Button>
            </div>
          </div>

          <div
            className="flex flex-wrap items-center justify-between gap-4 border-t pt-4"
            style={{ borderColor: 'var(--border-hairline)' }}
          >
            <div>
              <p className="mb-2.5 text-[11px]" style={{ color: 'var(--text-faint)' }}>
                Size scale (xs · sm · md · lg)
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <Button variant="secondary" size="xs">Extra Small</Button>
                <Button variant="secondary" size="sm">Small</Button>
                <Button variant="secondary" size="md">Medium</Button>
                <Button variant="secondary" size="lg">Large</Button>
              </div>
            </div>

            <div>
              <p className="mb-2.5 text-[11px]" style={{ color: 'var(--text-faint)' }}>
                Icon buttons
              </p>
              <div className="flex items-center gap-1.5">
                <IconButton variant="primary" size="sm" aria-label="Add">
                  <Plus className="h-3.5 w-3.5" strokeWidth={1.5} />
                </IconButton>
                <IconButton variant="secondary" size="sm" aria-label="Search">
                  <Search className="h-3.5 w-3.5" strokeWidth={1.5} />
                </IconButton>
                <IconButton variant="ghost" size="sm" active aria-label="Lock">
                  <Lock className="h-3.5 w-3.5" strokeWidth={1.5} />
                </IconButton>
                <IconButton variant="danger" size="sm" aria-label="Delete">
                  <Trash2 className="h-3.5 w-3.5" strokeWidth={1.5} />
                </IconButton>
              </div>
            </div>
          </div>
        </div>

        <SettingRow
          label="Segmented control"
          description="Recessed track with concentric 4px active thumb and top light sheen."
        >
          <SegmentedControl
            ariaLabel="Sample filter"
            value={sampleTab}
            onChange={setSampleTab}
            options={[
              { value: 'all', label: 'All' },
              { value: 'verified', label: 'Verified' },
              { value: 'drafts', label: 'Drafts' },
            ]}
          />
        </SettingRow>

        <SettingRow
          label="Physical keycaps"
          description="Raycast-style beveled legends with 2px bottom edge."
        >
          <div className="flex flex-wrap items-center gap-3">
            <Shortcut keys={['⌘', 'K']} />
            <Shortcut keys={['⌘', '↵']} />
            <Shortcut keys={['G', 'I']} />
            <Keycap>Esc</Keycap>
          </div>
        </SettingRow>
      </SectionCard>

      {/* Form Inputs & Surface Cards */}
      <SectionCard
        title="Inputs & Surface Cards"
        description="Inset wells with 3px soft focus ring paired with single-level elevated surfaces."
      >
        <div className="grid grid-cols-1 gap-4 px-5 py-4 sm:grid-cols-2">
          <div className="space-y-3">
            <FieldLabel label="Identity handle" hint="local-first">
              <Input mono defaultValue="@elena@nwokspace.local" readOnly />
            </FieldLabel>
            <FieldLabel label="Encrypted note">
              <Textarea
                rows={2}
                placeholder="Placeholder ink stays soft until focused…"
                className="resize-none"
              />
            </FieldLabel>
          </div>
          <div className="flex flex-col justify-between gap-3">
            <SurfaceCard padding="sm">
              <p className="text-[12.5px] font-medium" style={{ color: 'var(--text-primary)' }}>
                Elevated surface card
              </p>
              <p className="mt-1 text-xs leading-relaxed" style={{ color: 'var(--text-muted)' }}>
                Crisp hairline border with subtle shadow and 1px top inner sheen.
              </p>
            </SurfaceCard>
            <SurfaceCard subtle padding="sm">
              <p className="text-[12.5px] font-medium" style={{ color: 'var(--text-primary)' }}>
                Subtle inset surface
              </p>
              <p className="mt-1 text-xs leading-relaxed" style={{ color: 'var(--text-muted)' }}>
                Recessed well for secondary metadata or quiet empty state frames.
              </p>
            </SurfaceCard>
          </div>
        </div>
      </SectionCard>

      {/* Custom Geometric Iconography & State Marks */}
      <SectionCard
        title="Iconography & State Marks"
        description="Uniform 1.5px monoline geometric marks built on integer SVG grids—zero filled candy dots."
      >
        <div className="grid grid-cols-2 gap-x-4 gap-y-3.5 px-5 py-4 sm:grid-cols-4 lg:grid-cols-5">
          {ALL_STATUS_MARKS.map(({ variant, label }) => (
            <div key={variant} className="flex items-center gap-2 text-xs">
              <StatusMark variant={variant} size={15} />
              <span style={{ color: 'var(--text-secondary)' }}>{label}</span>
            </div>
          ))}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-6 px-5 py-4">
          <div className="flex items-center gap-5">
            <div className="flex items-center gap-2 text-xs" style={{ color: 'var(--text-secondary)' }}>
              <BrandMark size={18} style={{ color: 'var(--text-primary)' }} />
              <span>BrandMark</span>
            </div>
            <div className="flex items-center gap-2 text-xs" style={{ color: 'var(--text-secondary)' }}>
              <SealMark size={16} style={{ color: 'var(--accent)' }} />
              <span>SealMark</span>
            </div>
            <div className="flex items-center gap-2 text-xs" style={{ color: 'var(--text-secondary)' }}>
              <KeySuiteMark size={16} style={{ color: 'var(--text-primary)' }} />
              <span>KeySuiteMark</span>
            </div>
          </div>

          <div className="flex items-center gap-4">
            {[0.25, 0.62, 0.94].map((val) => (
              <div key={val} className="flex items-center gap-1.5 font-mono-tabular text-[11px]" style={{ color: 'var(--text-muted)' }}>
                <ProgressArc value={val} size={16} />
                <span>{Math.round(val * 100)}%</span>
              </div>
            ))}
          </div>
        </div>
      </SectionCard>
    </div>
  );
};
