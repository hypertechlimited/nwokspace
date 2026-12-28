import React from 'react';
import { Download, FolderInput, Pin, Trash2 } from 'lucide-react';
import { Button } from '../../components/ui/primitives';

interface DriveBatchBarProps {
  selectedCount: number;
  selectedFileCount: number;
  downloading?: boolean;
  onDownloadSelected: () => void;
  onPinSelected: () => void;
  onMoveSelected: () => void;
  onTrashSelected: () => void;
  onClearSelection: () => void;
}

export const DriveBatchBar: React.FC<DriveBatchBarProps> = ({
  selectedCount,
  selectedFileCount,
  downloading = false,
  onDownloadSelected,
  onPinSelected,
  onMoveSelected,
  onTrashSelected,
  onClearSelection,
}) => {
  if (selectedCount === 0) return null;

  return (
    <div
      className="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-2 text-xs"
      style={{
        borderColor: 'var(--border-hairline)',
        backgroundColor: 'var(--accent-subtle)',
      }}
    >
      <span className="font-medium tabular-nums" style={{ color: 'var(--text-primary)' }}>
        {selectedCount} selected
      </span>
      <div className="flex flex-wrap items-center gap-1.5">
        {selectedFileCount > 0 && (
          <Button
            variant="secondary"
            size="xs"
            disabled={downloading}
            onClick={onDownloadSelected}
          >
            <Download className="h-3 w-3" strokeWidth={1.5} />
            {downloading ? 'Decrypting…' : `Decrypt (${selectedFileCount})`}
          </Button>
        )}
        <Button variant="secondary" size="xs" onClick={onPinSelected}>
          <Pin className="h-3 w-3" strokeWidth={1.5} />
          Pin
        </Button>
        <Button variant="secondary" size="xs" onClick={onMoveSelected}>
          <FolderInput className="h-3 w-3" strokeWidth={1.5} />
          Move
        </Button>
        <Button variant="danger" size="xs" onClick={onTrashSelected}>
          <Trash2 className="h-3 w-3" strokeWidth={1.5} />
          Trash
        </Button>
        <Button variant="ghost" size="xs" onClick={onClearSelection}>
          Clear
        </Button>
      </div>
    </div>
  );
};
