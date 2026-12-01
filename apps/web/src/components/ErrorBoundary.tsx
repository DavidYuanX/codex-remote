import { Component, type ErrorInfo, type ReactNode } from "react";
import { RotateCcw, TriangleAlert } from "lucide-react";

type ErrorBoundaryProps = {
  children: ReactNode;
};

type ErrorBoundaryState = {
  error: Error | null;
};

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error("Codex Remote UI error", error, info.componentStack);
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="app-error">
        <div className="app-error-icon"><TriangleAlert size={24} /></div>
        <h1>页面遇到了问题</h1>
        <p>{this.state.error.message || "未知前端错误"}</p>
        <button className="button primary" onClick={() => window.location.reload()}>
          <RotateCcw size={16} /> 重新加载
        </button>
      </div>
    );
  }
}
