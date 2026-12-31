import { useEffect, useState, type JSX, type RefObject } from 'react';

const SECONDS = 60;
const BAR_STEP = 3;
const HEIGHT = 30;
/** Keeps a single request from filling the whole height */
const MIN_SCALE = 4;

interface TrafficPulseProps {
  /** Requests received per second, keyed by Unix time in seconds */
  countsRef: RefObject<Map<number, number>>;
  lastMinute: number;
}

function drawBars(counts: Map<number, number>): string {
  const now = Math.floor(Date.now() / 1_000);
  for (const second of counts.keys()) if (second <= now - SECONDS) counts.delete(second);

  const scale = Math.max(MIN_SCALE, ...counts.values());
  let path = '';
  for (let i = 0; i < SECONDS; i++) {
    const count = counts.get(now - SECONDS + 1 + i) ?? 0;
    if (count === 0) continue;
    const height = Math.max(3, Math.round((count / scale) * HEIGHT));
    path += `M${i * BAR_STEP} ${HEIGHT}v-${height}h2v${height}z`;
  }
  return path;
}

/** One bar per second for the last minute, newest on the right. */
export function TrafficPulse({ countsRef, lastMinute }: TrafficPulseProps): JSX.Element {
  const [path, setPath] = useState('');

  useEffect(() => {
    const timer = setInterval(() => setPath(drawBars(countsRef.current)), 500);
    return () => clearInterval(timer);
  }, [countsRef]);

  return (
    <div className="pulse">
      <svg
        width={SECONDS * BAR_STEP}
        height={HEIGHT + 1}
        viewBox={`0 0 ${SECONDS * BAR_STEP} ${HEIGHT + 1}`}
        aria-hidden="true"
      >
        <path className="pulse-base" d={`M0 ${HEIGHT}h${SECONDS * BAR_STEP}v1H0z`} />
        <path className="pulse-bars" d={path} />
      </svg>
      <span>
        <strong>{lastMinute.toLocaleString()}</strong> in the last minute
      </span>
    </div>
  );
}
