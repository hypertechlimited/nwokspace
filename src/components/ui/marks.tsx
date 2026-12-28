import React from 'react';

export interface MarkProps {
  className?: string;
  size?: number;
  style?: React.CSSProperties;
  title?: string;
}

/**
 * Minimal geometric vault-frame mark for Afno Workspace.
 * Built strictly on a 20×20 integer grid with uniform 1.5px monoline strokes.
 */
export const BrandMark: React.FC<MarkProps> = ({
  className,
  size = 18,
  style,
  title = 'Afno Workspace',
}) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 20 20"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    className={className}
    style={style}
    role="img"
    aria-label={title}
  >
    <rect
      x="2.75"
      y="2.75"
      width="14.5"
      height="14.5"
      rx="3.75"
      stroke="currentColor"
      strokeWidth="1.5"
    />
    <path
      d="M7 13V7L13 13V7"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);

export type StatusMarkVariant =
  | 'draft'
  | 'queued'
  | 'sent'
  | 'delivered'
  | 'read'
  | 'verified'
  | 'unverified'
  | 'changed'
  | 'syncing'
  | 'connected'
  | 'offline'
  | 'error'
  | 'locked';

interface StatusMarkProps extends MarkProps {
  variant: StatusMarkVariant;
}

/**
 * Linear-inspired custom geometric status marks (uniform 1.5px monoline stroke).
 * Never uses filled candy dots or pulsing indicators; conveys state via shape + color.
 */
export const StatusMark: React.FC<StatusMarkProps> = ({
  variant,
  className,
  size = 14,
  style,
  title,
}) => {
  const defaultColor = (): string => {
    switch (variant) {
      case 'verified':
      case 'connected':
      case 'read':
        return 'var(--semantic-ok)';
      case 'delivered':
      case 'syncing':
        return 'var(--accent)';
      case 'changed':
      case 'queued':
        return 'var(--semantic-warn)';
      case 'error':
        return 'var(--semantic-err)';
      case 'sent':
        return 'var(--text-secondary)';
      case 'draft':
      case 'unverified':
      case 'offline':
      case 'locked':
      default:
        return 'var(--text-faint)';
    }
  };

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      style={{ color: defaultColor(), flexShrink: 0, ...style }}
      aria-label={title ?? variant}
      role={title ? 'img' : undefined}
      aria-hidden={title ? undefined : true}
    >
      {title && <title>{title}</title>}

      {/* Open dashed ring for draft / unverified */}
      {(variant === 'draft' || variant === 'unverified') && (
        <circle
          cx="8"
          cy="8"
          r="5.75"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeDasharray="2.2 2.4"
          strokeLinecap="round"
        />
      )}

      {/* Offline muted ring with slash */}
      {variant === 'offline' && (
        <>
          <circle cx="8" cy="8" r="5.75" stroke="currentColor" strokeWidth="1.5" strokeOpacity="0.45" />
          <path d="M4.25 11.75L11.75 4.25" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
        </>
      )}

      {/* Queued partial ring (quarter-arc) */}
      {variant === 'queued' && (
        <>
          <circle cx="8" cy="8" r="5.75" stroke="currentColor" strokeWidth="1.5" strokeOpacity="0.28" />
          <path
            d="M8 2.25A5.75 5.75 0 0 1 13.75 8"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
          />
        </>
      )}

      {/* Syncing dual opposing arcs */}
      {variant === 'syncing' && (
        <>
          <circle cx="8" cy="8" r="5.75" stroke="currentColor" strokeWidth="1.5" strokeOpacity="0.24" />
          <path
            d="M8 2.25A5.75 5.75 0 0 1 13.75 8M8 13.75A5.75 5.75 0 0 1 2.25 8"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
          />
        </>
      )}

      {/* Sent: crisp open ring with center hairline dot */}
      {variant === 'sent' && (
        <>
          <circle cx="8" cy="8" r="5.75" stroke="currentColor" strokeWidth="1.5" strokeOpacity="0.7" />
          <circle cx="8" cy="8" r="1.5" fill="currentColor" />
        </>
      )}

      {/* Delivered: double-accent half-filled ring */}
      {variant === 'delivered' && (
        <>
          <circle cx="8" cy="8" r="5.75" stroke="currentColor" strokeWidth="1.5" strokeOpacity="0.35" />
          <path
            d="M8 2.25A5.75 5.75 0 1 1 2.25 8"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
          />
          <path
            d="M5.75 8.15L7.3 9.7L10.45 6.35"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </>
      )}

      {/* Verified / Read / Connected: full ring with precision check */}
      {(variant === 'verified' || variant === 'read' || variant === 'connected') && (
        <>
          <circle cx="8" cy="8" r="5.75" stroke="currentColor" strokeWidth="1.5" />
          <path
            d="M5.45 8.15L7.25 9.9L10.65 6.25"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </>
      )}

      {/* Key changed: crisp warning triangle mark */}
      {variant === 'changed' && (
        <>
          <path
            d="M8 2.5L13.75 12.75H2.25L8 2.5Z"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinejoin="round"
          />
          <path d="M8 6.4V9.3" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
          <circle cx="8" cy="11.15" r="0.7" fill="currentColor" />
        </>
      )}

      {/* Error: ring with cross */}
      {variant === 'error' && (
        <>
          <circle cx="8" cy="8" r="5.75" stroke="currentColor" strokeWidth="1.5" />
          <path
            d="M5.8 5.8L10.2 10.2M10.2 5.8L5.8 10.2"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
          />
        </>
      )}

      {/* Locked: compact padlock outline */}
      {variant === 'locked' && (
        <>
          <rect x="3.5" y="7.25" width="9" height="6" rx="1.5" stroke="currentColor" strokeWidth="1.5" />
          <path
            d="M5.5 7.25V5.5a2.5 2.5 0 0 1 5 0v1.75"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
          />
        </>
      )}
    </svg>
  );
};

interface ProgressArcProps extends MarkProps {
  /** Normalized progress value between 0 and 1. */
  value: number;
  strokeWidth?: number;
  trackOpacity?: number;
}

/**
 * Exact SVG circumference progress arc for transfers, PoW, or compaction state.
 */
export const ProgressArc: React.FC<ProgressArcProps> = ({
  value,
  size = 16,
  strokeWidth = 1.5,
  trackOpacity = 0.2,
  className,
  style,
  title,
}) => {
  const clamped = Math.max(0, Math.min(1, Number.isFinite(value) ? value : 0));
  const r = 6;
  const c = 2 * Math.PI * r;
  const offset = c * (1 - clamped);
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      className={className}
      style={{ color: 'var(--accent)', flexShrink: 0, ...style }}
      aria-label={title}
      role={title ? 'img' : undefined}
    >
      <circle
        cx="8"
        cy="8"
        r={r}
        stroke="currentColor"
        strokeOpacity={trackOpacity}
        strokeWidth={strokeWidth}
      />
      <circle
        cx="8"
        cy="8"
        r={r}
        stroke="currentColor"
        strokeWidth={strokeWidth}
        strokeDasharray={c}
        strokeDashoffset={offset}
        strokeLinecap="round"
        transform="rotate(-90 8 8)"
      />
    </svg>
  );
};

/**
 * Minimal sealed-sender diamond envelope symbol (uniform 1.5px stroke).
 */
export const SealMark: React.FC<MarkProps> = ({ className, size = 14, style, title }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 16 16"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    className={className}
    style={{ flexShrink: 0, ...style }}
    aria-hidden={title ? undefined : true}
    aria-label={title}
  >
    <path
      d="M8 1.75L13.75 8L8 14.25L2.25 8L8 1.75Z"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinejoin="round"
    />
    <circle cx="8" cy="8" r="1.4" stroke="currentColor" strokeWidth="1.5" />
  </svg>
);

/**
 * Geometric key-suite emblem (uniform 1.5px stroke).
 */
export const KeySuiteMark: React.FC<MarkProps> = ({ className, size = 14, style, title }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 16 16"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    className={className}
    style={{ flexShrink: 0, ...style }}
    aria-hidden={title ? undefined : true}
    aria-label={title}
  >
    <circle cx="5.75" cy="8" r="3" stroke="currentColor" strokeWidth="1.5" />
    <path
      d="M8.75 8H13.75M11.75 8V10.5M13.5 8V9.75"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
    />
  </svg>
);
