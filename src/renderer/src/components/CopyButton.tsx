import { useEffect, useState, type JSX } from 'react';

interface CopyButtonProps {
  text: string;
  /** What is copied, as in "Copy address" */
  label: string;
}

export function CopyButton({ text, label }: CopyButtonProps): JSX.Element {
  const [result, setResult] = useState<'copied' | 'failed' | null>(null);

  useEffect(() => {
    if (!result) return;
    const timer = setTimeout(() => setResult(null), 2_000);
    return () => clearTimeout(timer);
  }, [result]);

  const copy = (): void => {
    navigator.clipboard.writeText(text).then(
      () => setResult('copied'),
      () => setResult('failed')
    );
  };

  return (
    <button type="button" className="button copy" onClick={copy}>
      <span aria-live="polite">
        {result === 'copied' ? 'Copied' : result === 'failed' ? "Couldn't copy" : label}
      </span>
    </button>
  );
}
