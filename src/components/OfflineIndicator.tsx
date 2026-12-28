import React from 'react';
import { useOnlineStatus } from '../hooks/useOnlineStatus';
import { StatusMark } from './ui/marks';

export const OfflineIndicator: React.FC = () => {
  const isOnline = useOnlineStatus();
  if (isOnline) return null;

  return (
    <div
      role="status"
      aria-live="polite"
      className="nw-float nw-animate-float nw-bottom-nav-offset fixed left-4 z-50 flex items-center gap-2 rounded-[6px] px-3 py-1.5 text-[11.5px] font-medium"
      style={{ color: 'var(--semantic-warn)' }}
    >
      <StatusMark variant="offline" size={13} style={{ color: 'var(--semantic-warn)' }} />
      <span>Offline · Local vault active</span>
    </div>
  );
};
