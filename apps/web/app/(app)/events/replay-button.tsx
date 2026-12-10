'use client';

import { useState, useTransition } from 'react';
import { replayDeadLetters, type ReplayResult } from './actions';

export function ReplayButton({ open }: { open: number }) {
  const [result, setResult] = useState<ReplayResult | null>(null);
  const [pending, startTransition] = useTransition();

  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginTop: 12 }}>
      <button
        className="btn sm"
        disabled={pending || open === 0}
        onClick={() =>
          startTransition(async () => {
            setResult(await replayDeadLetters());
          })
        }
      >
        {pending ? 'Replaying…' : `Replay dead letters (${open})`}
      </button>
      {result ? (
        <span
          className="mono"
          style={{ color: result.ok ? 'var(--ok)' : 'var(--bad)' }}
        >
          {result.message}
        </span>
      ) : (
        <span className="mono">bounded to 10 per pass · ordered oldest first</span>
      )}
    </div>
  );
}
