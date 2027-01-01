import { useEffect, useRef, useState, type JSX, type ReactNode } from 'react';
import { toMessage } from '../format';

interface ConfirmDialogProps {
  title: string;
  /** What will happen, in paragraphs */
  children: ReactNode;
  confirmLabel: string;
  onConfirm: () => Promise<void>;
  onClose: () => void;
}

/** Asks before deleting. Render it only while it is needed: it opens as soon as it is on the page. */
export function ConfirmDialog({
  title,
  children,
  confirmLabel,
  onConfirm,
  onClose,
}: ConfirmDialogProps): JSX.Element {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [isWorking, setIsWorking] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    dialogRef.current?.showModal();
  }, []);

  const confirm = async (): Promise<void> => {
    setIsWorking(true);
    setError(null);
    try {
      await onConfirm();
      // Closing it this way, instead of only removing it, puts the focus back where it was
      dialogRef.current?.close();
    } catch (err) {
      setError(toMessage(err));
      setIsWorking(false);
    }
  };

  return (
    <dialog
      ref={dialogRef}
      className="dialog"
      aria-labelledby="confirm-title"
      aria-describedby="confirm-text"
      onCancel={(event) => {
        if (isWorking) event.preventDefault();
      }}
      onClose={onClose}
    >
      <h2 id="confirm-title">{title}</h2>
      <div id="confirm-text">{children}</div>
      {error && (
        <p className="fail" role="alert">
          {error}
        </p>
      )}
      <div className="dialog-actions">
        <button
          className="button"
          autoFocus
          disabled={isWorking}
          onClick={() => dialogRef.current?.close()}
        >
          Cancel
        </button>
        <button className="button danger" disabled={isWorking} onClick={() => void confirm()}>
          {isWorking ? 'Deleting…' : confirmLabel}
        </button>
      </div>
    </dialog>
  );
}
