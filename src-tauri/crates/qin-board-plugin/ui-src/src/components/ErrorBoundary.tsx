import React from 'react'

interface State {
  error: Error | null
}

/**
 * Catches unexpected render errors inside the plugin UI so a transient runtime
 * error never bubbles into the host WebView as an unrecoverable "load failed".
 */
export class ErrorBoundary extends React.Component<{ children: React.ReactNode }, State> {
  state: State = { error: null }

  static getDerivedStateFromError(error: Error): State {
    return { error }
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    console.error('qin-board: render error caught by ErrorBoundary', error, info.componentStack)
  }

  private handleReset = () => {
    this.setState({ error: null })
  }

  render() {
    if (!this.state.error) return this.props.children
    return (
      <div className="flex h-full w-full flex-col items-center justify-center gap-3 p-6 text-center">
        <div className="text-[13.5px] font-medium text-foreground">界面渲染异常</div>
        <div className="max-w-sm break-words text-[12px] text-muted-foreground">
          {this.state.error.message || '未知错误'}
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={this.handleReset}
            className="rounded-lg bg-primary px-3 py-1.5 text-[12px] font-medium text-primary-foreground hover:opacity-90"
          >
            恢复视图
          </button>
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="rounded-lg border border-border bg-secondary/60 px-3 py-1.5 text-[12px] text-foreground hover:bg-secondary"
          >
            重新加载
          </button>
        </div>
      </div>
    )
  }
}
