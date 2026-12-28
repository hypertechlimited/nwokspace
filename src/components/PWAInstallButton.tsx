import React, { useState } from 'react';
import { Download, X } from 'lucide-react';
import { usePWAInstall } from '../hooks/usePWAInstall';
import { Button, IconButton, ModalFrame } from './ui/primitives';

export const PWAInstallButton: React.FC<{ compact?: boolean }> = ({ compact = false }) => {
  const { isInstallable, isInstalled, isIOS, install } = usePWAInstall();
  const [showIOSGuide, setShowIOSGuide] = useState(false);

  if (isInstalled) return null;

  if (isInstallable) {
    return (
      <Button
        variant="secondary"
        size="sm"
        fullWidth
        onClick={() => void install()}
        title="Install Afno Workspace"
        className={compact ? 'px-0' : 'justify-start px-2.5'}
      >
        <Download className="h-3.5 w-3.5 shrink-0" strokeWidth={1.5} />
        {!compact && <span>Install App</span>}
      </Button>
    );
  }

  if (isIOS) {
    return (
      <>
        <Button
          variant="secondary"
          size="sm"
          fullWidth
          onClick={() => setShowIOSGuide(true)}
          title="Install on iPhone or iPad"
          className={compact ? 'px-0' : 'justify-start px-2.5'}
        >
          <Download className="h-3.5 w-3.5 shrink-0" strokeWidth={1.5} />
          {!compact && <span>Install on iOS</span>}
        </Button>

        <ModalFrame
          open={showIOSGuide}
          onClose={() => setShowIOSGuide(false)}
          ariaLabel="Install Afno Workspace on iOS"
          maxWidthClass="max-w-sm"
        >
          <div className="p-5">
            <div className="flex items-center justify-between">
              <h3 className="text-[13.5px] font-semibold">Install Afno Workspace on iOS</h3>
              <IconButton
                size="xs"
                onClick={() => setShowIOSGuide(false)}
                aria-label="Close install instructions"
              >
                <X className="h-4 w-4" strokeWidth={1.5} />
              </IconButton>
            </div>
            <p className="mt-3 text-xs leading-relaxed" style={{ color: 'var(--text-muted)' }}>
              1. Tap the <strong style={{ color: 'var(--text-primary)' }}>Share</strong> icon in Safari&apos;s toolbar.
              <br />
              2. Scroll down and select <strong style={{ color: 'var(--text-primary)' }}>Add to Home Screen</strong>.
              <br />
              3. Launch Afno Workspace offline like a native app.
            </p>
            <Button
              variant="primary"
              fullWidth
              className="mt-5"
              onClick={() => setShowIOSGuide(false)}
            >
              Done
            </Button>
          </div>
        </ModalFrame>
      </>
    );
  }

  return null;
};
