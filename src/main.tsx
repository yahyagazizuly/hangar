import ReactDOM from "react-dom/client";
import "./styles.css";

async function start() {
  // In a plain browser (UI development) there is no Rust backend: use an in-memory mock.
  if (import.meta.env.DEV && !("__TAURI_INTERNALS__" in window)) {
    (await import("./core/browserMock")).installBrowserMock();
  }
  const { default: App } = await import("./app/App");
  // No StrictMode: its double-mounted effects would start every terminal twice.
  ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(<App />);
}

void start();
