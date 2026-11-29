import { Component, type ErrorInfo, type ReactNode } from 'react';
import { Icon } from './Icon';
import { tr } from '../i18n';
import { isChunkError, reloadIntoNewBuild } from '../lib/lazyScreen';

interface Props { children: ReactNode; onReset?: () => void; }
interface State { hasError: boolean; updated: boolean; }

/**
 * Route-level error boundary with a recovery-oriented fallback
 * (what happened / what to do), per the BMAD error-message standard.
 */
export class ErrorBoundary extends Component<Props, State> {
  state: State = { hasError: false, updated: false };

  /* A file from an older build that is gone (the app was open across a
     deploy) is not a fault in the screen: say so, and offer the new build. */
  static getDerivedStateFromError(error: unknown): State {
    return { hasError: true, updated: isChunkError(error) };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    // In production this would report to monitoring.
    console.error('Vuka screen error:', error, info);
  }

  reset = () => {
    this.setState({ hasError: false, updated: false });
    this.props.onReset?.();
  };

  render() {
    if (!this.state.hasError) return this.props.children;
    if (this.state.updated) {
      return (
        <div className="p-8 text-center" role="alert">
          <div className="inline-grid place-items-center w-14 h-14 rounded-2xl bg-brand-soft text-brand mb-3" aria-hidden="true"><Icon name="retry" size={26} /></div>
          <h2 className="font-display text-ink text-lead font-bold m-0">{tr('common.error.updatedTitle')}</h2>
          <p className="text-dim text-small leading-relaxed mt-2 mb-5">{tr('common.error.updatedBody')}</p>
          <button onClick={() => { void reloadIntoNewBuild(); }} className="inline-flex items-center justify-center rounded-pill bg-brand-solid text-brand-on font-bold text-small px-6 py-3">
            {tr('common.error.reload')}
          </button>
        </div>
      );
    }
    return (
      <div className="p-8 text-center" role="alert">
        <div className="inline-grid place-items-center w-14 h-14 rounded-2xl bg-surface-2 border border-line text-dim mb-3" aria-hidden="true"><Icon name="alert" size={26} /></div>
        <h2 className="font-display text-ink text-lead font-bold m-0">{tr('common.error.title')}</h2>
        <p className="text-dim text-small leading-relaxed mt-2 mb-5">
          {tr('common.error.body')}
        </p>
        <button onClick={this.reset} className="inline-flex items-center justify-center rounded-pill bg-brand-solid text-brand-on font-bold text-small px-6 py-3">
          {tr('common.error.backHome')}
        </button>
      </div>
    );
  }
}
