import { Brain } from 'lucide-react';
import { Chain, MarkdownText } from '@/features/core';
import type { StudioRunBlock } from './api';

export default function RunTrace({ run }: { run: StudioRunBlock }) {
  const agent = run.agentMessage;
  if (!agent) return null;
  const steps = agent.steps || [];
  const reasoning = agent.reasoning || [];
  if (!steps.length && !reasoning.length && !agent.body) return null;
  return (
    <div className="nst-trace" data-live={run.status === 'working' || undefined}>
      <Chain steps={steps} live={run.status === 'working' && agent.status === 'working'}
        durationMs={agent.work?.duration_ms} body={agent.body} />
      {agent.body && <div className="nst-trace-text"><MarkdownText text={agent.body} /></div>}
      {!!reasoning.length && (
        <details className="nst-reason">
          <summary><Brain size={12} aria-hidden="true" /> Ход мысли</summary>
          {reasoning.map((text, i) => <p key={i}>{text}</p>)}
        </details>
      )}
    </div>
  );
}
