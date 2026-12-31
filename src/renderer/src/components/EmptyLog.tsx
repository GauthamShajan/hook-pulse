import type { JSX } from 'react';
import { CopyButton } from './CopyButton';

interface EmptyLogProps {
  address: string;
  isLoading: boolean;
  isFiltered: boolean;
  canReceive: boolean;
  onClearFilter: () => void;
  onError: (message: string) => void;
}

export function EmptyLog({
  address,
  isLoading,
  isFiltered,
  canReceive,
  onClearFilter,
  onError,
}: EmptyLogProps): JSX.Element {
  const sendTestRequest = (): void => {
    // "no-cors" because the sink answers without the headers a web page needs to read the reply
    fetch(`${address}/test`, {
      method: 'POST',
      mode: 'no-cors',
      body: JSON.stringify({ event: 'test', message: 'Sent from HookPulse' }),
    }).catch(() => onError(`The test request didn't reach ${address}.`));
  };

  if (isLoading) return <p className="empty">Loading requests…</p>;

  if (isFiltered) {
    return (
      <div className="empty">
        <h2>No stored requests match</h2>
        <p>New requests that match will appear here.</p>
        <button className="button" onClick={onClearFilter}>
          Clear search
        </button>
      </div>
    );
  }

  return (
    <div className="empty">
      <h2>No requests yet</h2>
      <p>Set this as the webhook URL in the service or script you are testing:</p>
      <p className="empty-address">
        <code>{address}</code>
        <CopyButton text={address} label="Copy" />
      </p>
      <p>
        Any path works. Services on the internet can&apos;t reach your computer directly, so they
        also need a tunnel such as ngrok.
      </p>
      <button className="button primary" onClick={sendTestRequest} disabled={!canReceive}>
        Send a test request
      </button>
    </div>
  );
}
