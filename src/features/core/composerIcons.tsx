import type { ReactNode } from 'react';

function ComposerIcon({ size, children }: { size: number; children: ReactNode }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {children}
    </svg>
  );
}

export function PermissionsIcon({ size = 14 }: { size?: number }) {
  return (
    <ComposerIcon size={size}>
      <path d="M11.25 2.75a1.8 1.8 0 0 1 1.5 0l6.5 2.9a1.7 1.7 0 0 1 1 1.55v4.3c0 4.65-3.1 7.5-7.5 9.75a1.65 1.65 0 0 1-1.5 0c-4.4-2.25-7.5-5.1-7.5-9.75V7.2a1.7 1.7 0 0 1 1-1.55z" />
      <path d="m8.6 11.9 2.3 2.35 4.6-4.6" />
    </ComposerIcon>
  );
}

export function EffortIcon({ size = 14 }: { size?: number }) {
  return (
    <ComposerIcon size={size}>
      <rect x="4" y="6" width="4" height="12" rx="1.6" />
      <rect x="16" y="6" width="4" height="12" rx="1.6" />
      <path d="M8 10.5h8m-8 3h8M4 9H2.9a1.2 1.2 0 0 0-1.2 1.2v3.6A1.2 1.2 0 0 0 2.9 15H4m16-6h1.1a1.2 1.2 0 0 1 1.2 1.2v3.6a1.2 1.2 0 0 1-1.2 1.2H20" />
    </ComposerIcon>
  );
}
