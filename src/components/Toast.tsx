import React from 'react';
import { X } from 'lucide-react';
import type { ToastMessage } from '../core/types';
import { StatusMark, type StatusMarkVariant } from './ui/marks';
import { IconButton } from './ui/primitives';

export const ToastStack: React.FC<{
  toasts: ToastMessage[];
  onDismiss: (id: string) => void;
}> = ({ toasts, onDismiss }) => {
  if (toasts.length === 0) return null;

  const markForTone = (tone?: ToastMessage['tone']): StatusMarkVariant => {
    if (tone === 'ok') return 'verified';
    if (tone === 'warn') return 'changed';
    if (tone === 'err') return 'error';
    return 'sent';
  };

  return (
    <div
      aria-live="polite"
      className="nw-bottom-nav-offset fixed left-3 right-3 z-50 flex flex-col gap-2 sm:left-auto sm:right-4 sm:w-full sm:max-w-sm"
    >
      {toasts.map((toast) => (
        <div
          key={toast.id}
          className="nw-float nw-animate-float flex items-center justify-between gap-3 rounded-[8px] px-3.5 py-2.5 text-[12px]"
          style={{ color: 'var(--text-primary)' }}
        >
          <span className="flex items-center gap-2.5 leading-snug">
            <StatusMark variant={markForTone(toast.tone)} size={14} />
            <span>{toast.message}</span>
          </span>
          <div className="flex items-center gap-1.5 shrink-0">
            {toast.actionLabel && toast.onAction && (
              <button
                type="button"
                onClick={() => {
                  toast.onAction?.();
                  onDismiss(toast.id);
                }}
                className="px-1.5 text-[11.5px] font-medium underline-offset-2 hover:underline"
                style={{ color: 'var(--accent)' }}
              >
                {toast.actionLabel}
              </button>
            )}
            <IconButton
              size="xs"
              className="h-6 w-6"
              onClick={() => onDismiss(toast.id)}
              aria-label="Dismiss notification"
            >
              <X className="h-3.5 w-3.5" strokeWidth={1.5} />
            </IconButton>
          </div>
        </div>
      ))}
    </div>
  );
};
