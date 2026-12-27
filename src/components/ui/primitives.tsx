import React, { useEffect } from 'react';

/* ============================================================================
 * Tactile Button System (6px radius + 1px inner sheen + subtle press)
 * ============================================================================ */

export type ButtonVariant = 'primary' | 'secondary' | 'accent' | 'ghost' | 'danger';
export type ButtonSize = 'xs' | 'sm' | 'md' | 'lg';

const BUTTON_SIZE_CLASSES: Record<ButtonSize, string> = {
  xs: 'h-[26px] px-2.5 text-[11px]',
  sm: 'h-[30px] px-3 text-xs',
  md: 'h-[34px] px-3.5 text-xs',
  lg: 'h-[40px] px-4.5 text-[13px]',
};

const ICON_BUTTON_SIZE_CLASSES: Record<ButtonSize, string> = {
  xs: 'h-[26px] w-[26px]',
  sm: 'h-[30px] w-[30px]',
  md: 'h-[34px] w-[34px]',
  lg: 'h-[40px] w-[40px]',
};

export interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  fullWidth?: boolean;
}

export const Button: React.FC<ButtonProps> = ({
  variant = 'secondary',
  size = 'md',
  fullWidth = false,
  className = '',
  type = 'button',
  children,
  ...rest
}) => (
  <button
    type={type}
    className={`nw-btn nw-btn-${variant} ${BUTTON_SIZE_CLASSES[size]} ${fullWidth ? 'w-full' : ''} ${className}`}
    {...rest}
  >
    {children}
  </button>
);

export interface IconButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: Exclude<ButtonVariant, 'accent'>;
  size?: ButtonSize;
  active?: boolean;
}

export const IconButton: React.FC<IconButtonProps> = ({
  variant = 'ghost',
  size = 'sm',
  active = false,
  className = '',
  type = 'button',
  style,
  children,
  ...rest
}) => (
  <button
    type={type}
    className={`nw-btn nw-btn-${variant} ${ICON_BUTTON_SIZE_CLASSES[size]} ${className}`}
    style={{
      ...(active
        ? {
            backgroundColor: variant === 'ghost' ? 'var(--bg-active)' : undefined,
            borderColor: variant !== 'ghost' ? 'var(--border-strong)' : undefined,
            color: 'var(--text-primary)',
          }
        : undefined),
      ...style,
    }}
    {...rest}
  >
    {children}
  </button>
);

/* ============================================================================
 * Raycast-grade Physical Keycaps
 * ============================================================================ */

export const Keycap: React.FC<{ children: React.ReactNode; className?: string }> = ({
  children,
  className = '',
}) => <kbd className={`nw-keycap ${className}`}>{children}</kbd>;

export const Shortcut: React.FC<{ keys: string[]; className?: string }> = ({
  keys,
  className = '',
}) => (
  <span className={`inline-flex items-center gap-[3px] shrink-0 ${className}`}>
    {keys.map((k, idx) => (
      <Keycap key={`${k}-${idx}`}>{k}</Keycap>
    ))}
  </span>
);

/* ============================================================================
 * Surface Cards & Hairline Section Lists (Zero Nested Cards)
 * ============================================================================ */

export interface SurfaceCardProps {
  children: React.ReactNode;
  className?: string;
  subtle?: boolean;
  padding?: 'none' | 'sm' | 'md' | 'lg';
  style?: React.CSSProperties;
}

const CARD_PAD = {
  none: '',
  sm: 'p-4',
  md: 'p-5 sm:p-6',
  lg: 'p-6 sm:p-8',
};

export const SurfaceCard: React.FC<SurfaceCardProps> = ({
  children,
  className = '',
  subtle = false,
  padding = 'md',
  style,
}) => (
  <div
    className={`${subtle ? 'nw-card-subtle' : 'nw-card'} ${CARD_PAD[padding]} ${className}`}
    style={style}
  >
    {children}
  </div>
);

export interface SectionCardProps {
  title: string;
  description?: string;
  headerRight?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
}

/**
 * Stripe/Linear-inspired grouped section card with flush hairline dividers
 * separating inner rows instead of nested boxes.
 */
export const SectionCard: React.FC<SectionCardProps> = ({
  title,
  description,
  headerRight,
  children,
  className = '',
}) => (
  <section className={`nw-card overflow-hidden ${className}`}>
    <div
      className="flex flex-wrap items-start justify-between gap-3 border-b px-5 py-4"
      style={{ borderColor: 'var(--border-hairline)' }}
    >
      <div className="min-w-0">
        <h3 className="text-[13.5px] font-semibold tracking-[-0.012em]" style={{ color: 'var(--text-primary)' }}>
          {title}
        </h3>
        {description && (
          <p className="mt-1 text-xs leading-relaxed" style={{ color: 'var(--text-muted)' }}>
            {description}
          </p>
        )}
      </div>
      {headerRight && <div className="shrink-0">{headerRight}</div>}
    </div>
    <div className="divide-y" style={{ borderColor: 'var(--border-hairline)' }}>
      {children}
    </div>
  </section>
);

export interface SettingRowProps {
  label: string;
  description?: string;
  children: React.ReactNode;
  className?: string;
}

export const SettingRow: React.FC<SettingRowProps> = ({
  label,
  description,
  children,
  className = '',
}) => (
  <div
    className={`flex flex-col gap-3 px-5 py-4 sm:flex-row sm:items-center sm:justify-between ${className}`}
    style={{ borderColor: 'var(--border-hairline)' }}
  >
    <div className="min-w-0 flex-1 pr-2">
      <p className="text-[13px] font-medium" style={{ color: 'var(--text-primary)' }}>
        {label}
      </p>
      {description && (
        <p className="mt-0.5 text-xs leading-relaxed" style={{ color: 'var(--text-muted)' }}>
          {description}
        </p>
      )}
    </div>
    <div className="shrink-0">{children}</div>
  </div>
);

/* ============================================================================
 * Segmented Control (Recessed rail + elevated sheen thumb, concentric radii)
 * ============================================================================ */

export interface SegmentedOption<T extends string | number> {
  value: T;
  label: React.ReactNode;
}

export function SegmentedControl<T extends string | number>({
  options,
  value,
  onChange,
  fullWidth = false,
  className = '',
  ariaLabel,
}: {
  options: SegmentedOption<T>[];
  value: T;
  onChange: (next: T) => void;
  fullWidth?: boolean;
  className?: string;
  ariaLabel?: string;
}) {
  return (
    <div
      role="group"
      aria-label={ariaLabel}
      className={`nw-segmented ${fullWidth ? 'flex w-full' : ''} ${className}`}
    >
      {options.map((opt) => {
        const active = opt.value === value;
        return (
          <button
            key={String(opt.value)}
            type="button"
            data-active={active ? 'true' : 'false'}
            onClick={() => onChange(opt.value)}
            className={`nw-segmented-item ${fullWidth ? 'flex-1 text-center' : ''}`}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}

/* ============================================================================
 * Form Inputs & Quiet Labels
 * ============================================================================ */

export const FieldLabel: React.FC<{
  label: string;
  hint?: string;
  children: React.ReactNode;
  className?: string;
}> = ({ label, hint, children, className = '' }) => (
  <label className={`block ${className}`}>
    <span className="flex items-baseline justify-between gap-2 text-xs font-medium" style={{ color: 'var(--text-secondary)' }}>
      <span>{label}</span>
      {hint && (
        <span className="font-mono-tabular text-[11px] font-normal" style={{ color: 'var(--text-faint)' }}>
          {hint}
        </span>
      )}
    </span>
    <div className="mt-1.5">{children}</div>
  </label>
);

export const Input = React.forwardRef<
  HTMLInputElement,
  React.InputHTMLAttributes<HTMLInputElement> & { mono?: boolean }
>(({ className = '', mono = false, ...rest }, ref) => (
  <input
    ref={ref}
    className={`nw-input h-[34px] w-full px-3 text-[12.5px] ${mono ? 'font-mono-tabular' : ''} ${className}`}
    {...rest}
  />
));
Input.displayName = 'Input';

export const Textarea = React.forwardRef<
  HTMLTextAreaElement,
  React.TextareaHTMLAttributes<HTMLTextAreaElement> & { mono?: boolean }
>(({ className = '', mono = false, ...rest }, ref) => (
  <textarea
    ref={ref}
    className={`nw-input w-full px-3 py-2 text-[12.5px] leading-relaxed ${mono ? 'font-mono-tabular text-[11.5px]' : ''} ${className}`}
    {...rest}
  />
));
Textarea.displayName = 'Textarea';

/* ============================================================================
 * Unboxed Metadata & Quiet Empty State
 * ============================================================================ */

export const MetaLine: React.FC<{
  items: (React.ReactNode | false | null | undefined)[];
  mono?: boolean;
  className?: string;
}> = ({ items, mono = false, className = '' }) => {
  const valid = items.filter((item): item is React.ReactNode => item !== false && item != null && item !== '');
  return (
    <div
      className={`flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11.5px] ${mono ? 'font-mono-tabular' : ''} ${className}`}
      style={{ color: 'var(--text-faint)' }}
    >
      {valid.map((item, idx) => (
        <React.Fragment key={idx}>
          {idx > 0 && <span aria-hidden="true">·</span>}
          <span>{item}</span>
        </React.Fragment>
      ))}
    </div>
  );
};

export const EmptyState: React.FC<{
  icon: React.ReactNode;
  title: string;
  description?: string;
  action?: React.ReactNode;
  className?: string;
}> = ({ icon, title, description, action, className = '' }) => (
  <div className={`flex flex-col items-center justify-center px-6 py-14 text-center ${className}`}>
    <div
      className="nw-card-subtle flex h-9 w-9 items-center justify-center"
      style={{ color: 'var(--text-muted)' }}
    >
      {icon}
    </div>
    <p className="mt-4 text-[13.5px] font-medium tracking-[-0.01em]" style={{ color: 'var(--text-primary)' }}>
      {title}
    </p>
    {description && (
      <p className="mt-1.5 max-w-xs text-xs leading-relaxed" style={{ color: 'var(--text-muted)' }}>
        {description}
      </p>
    )}
    {action && <div className="mt-5">{action}</div>}
  </div>
);

/* ============================================================================
 * Frosted Modal Frame (10px radius, concentric inner rhythm)
 * ============================================================================ */

export const ModalFrame: React.FC<{
  open: boolean;
  onClose: () => void;
  ariaLabel: string;
  maxWidthClass?: string;
  children: React.ReactNode;
  alignTop?: boolean;
}> = ({ open, onClose, ariaLabel, maxWidthClass = 'max-w-lg', children, alignTop = false }) => {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      className={`nw-backdrop fixed inset-0 z-50 flex justify-center px-4 ${
        alignTop ? 'items-start pt-[13vh]' : 'items-center'
      }`}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={ariaLabel}
        className={`nw-float nw-animate-float w-full ${maxWidthClass} overflow-hidden`}
        style={{ color: 'var(--text-primary)' }}
      >
        {children}
      </div>
    </div>
  );
};
