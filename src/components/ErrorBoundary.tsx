import React from 'react';
import { RotateCcw } from 'lucide-react';
import { StatusMark } from './ui/marks';
import { Button, EmptyState } from './ui/primitives';

interface State {
  hasError: boolean;
  errorCode: string;
}

export class ErrorBoundary extends React.Component<
  { children: React.ReactNode; label?: string },
  State
> {
  state: State = { hasError: false, errorCode: '' };

  static getDerivedStateFromError(): State {
    // Redact raw exception messages from user-facing UI; assign a short correlation code
    const code = `AFNO-${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
    return {
      hasError: true,
      errorCode: code,
    };
  }

  componentDidCatch(error: Error): void {
    // Diagnostic log stays in console for developers only
    console.error(`[ErrorBoundary:${this.props.label || 'view'}] ${this.state.errorCode}`, error);
  }

  render() {
    if (this.state.hasError) {
      return (
        <div
          role="alert"
          aria-live="assertive"
          className="flex h-full w-full items-center justify-center"
          style={{ backgroundColor: 'var(--bg-canvas)' }}
        >
          <EmptyState
            icon={<StatusMark variant="error" size={16} />}
            title={
              this.props.label ? `${this.props.label} encountered an issue` : 'View unavailable'
            }
            description={`Something unexpected interrupted this view. Reference code: ${this.state.errorCode}. Your local vault data was not modified.`}
            action={
              <Button
                variant="secondary"
                onClick={() => this.setState({ hasError: false, errorCode: '' })}
              >
                <RotateCcw className="h-3.5 w-3.5" strokeWidth={1.5} />
                Reload view
              </Button>
            }
          />
        </div>
      );
    }
    return this.props.children;
  }
}
