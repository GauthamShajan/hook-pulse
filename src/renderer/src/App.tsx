import { useEffect, useState } from "react";
import { IPC_INVOKE } from "../../shared/ipc-channels";
import { WorkerStatus } from "../../shared/types";

function App(): React.JSX.Element {

  const [workerStatus, setWorkerStatus] = useState<WorkerStatus | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    window.hookpulse
      .invoke(IPC_INVOKE.WORKER_GET_STATUS)
      .then(setWorkerStatus)
      .catch((err: unknown) => setError(String(err)));
  }, []);

  if (error) return <pre style={{ color: 'crimson' }}>IPC Error: {error}</pre>;
  if (!workerStatus) return <p>Connecting to main process...</p>;

  return (
    <>
      <div className="creator">Powered by electron-vite</div>
      <div className="text">
        Build an Electron app with <span className="react">React</span>
        &nbsp;and <span className="ts">TypeScript</span>
      </div>
      <p className="tip">
        Please try pressing <code>F12</code> to open the devTool
      </p>
      <div style={{ padding: 16, fontFamily: 'monospace' }}>
      <h3>IPC Round-Trip Verified</h3>
      <pre>{JSON.stringify(workerStatus, null, 2)}</pre>
    </div>
      <div className="actions">
        <div className="action">
          <a href="https://electron-vite.org/" target="_blank" rel="noreferrer">
            Documentation
          </a>
        </div>
      </div>
    </>
  )
}

export default App
