import { Component, type ReactNode } from "react";

/** Keeps a crash inside one screen (an overlay, a panel) from blanking the whole app. */
export class ErrorBoundary extends Component<{ children: ReactNode; onClose?: () => void; label?: string }, { error: Error | null }> {
  state = { error: null as Error | null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error) {
    console.error(`[${this.props.label ?? "Hangar"}]`, error);
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <div className="crash">
        <b>{this.props.label ?? "This view"} stopped working</b>
        <code>{error.message}</code>
        <div>
          <button className="btn" onClick={() => this.setState({ error: null })}>
            Try again
          </button>
          {this.props.onClose && (
            <button className="btn" onClick={this.props.onClose}>
              Close
            </button>
          )}
        </div>
      </div>
    );
  }
}
