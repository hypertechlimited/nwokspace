import React from 'react';
import { RotateCcw } from 'lucide-react';
import { StatusMark } from './ui/marks';
import { Button, EmptyState } from './ui/primitives';

interface State {
  hasError: boolean;
  message: string;
}

export class ErrorBoundary extends React.Component<
  { children: React.ReactNode; label?: string },
  State
> {
  state: State = { hasError: false, message: '' };

  static getDerivedStateFromError(error: Error): State {
    return {
      hasError: true,
      message: error.message || 'An unexpected error occurred in this view.',
    };
  }

  render() {
    if (this.state.hasError) {
      return (
        <div
          className="flex h-full w-full items-center justify-center"
          style={{ backgroundColor: 'var(--bg-canvas)' }}
        >
          <EmptyState
            icon={<StatusMark variant="error" size={16} />}
            title={
              this.props.label ? `${this.props.label} encountered an issue` : 'View unavailable'
            }
            description={this.state.message}
            action={
              <Button
                variant="secondary"
                onClick={() => this.setState({ hasError: false, message: '' })}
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
