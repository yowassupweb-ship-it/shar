import { useEffect } from 'react';

type WakeLockSentinelLike = {
  released?: boolean;
  release: () => Promise<void>;
  addEventListener?: (type: string, listener: () => void) => void;
  removeEventListener?: (type: string, listener: () => void) => void;
};

type WakeLockNavigator = Navigator & {
  wakeLock?: { request: (type: string) => Promise<WakeLockSentinelLike> };
};

/**
 * Не даём телефону погасить экран во время разговора (Screen Wake Lock API).
 * Браузер сам отпускает блокировку при уходе вкладки в фон, поэтому после
 * возврата (visibilitychange/pageshow) и первого жеста запрашиваем её заново.
 * Если API нет или разрешение не дали — молча живём без него.
 */
export function useWakeLock(active: boolean): void {
  useEffect(() => {
    if (!active || typeof navigator === 'undefined' || typeof document === 'undefined') return undefined;
    const wakeLock = (navigator as WakeLockNavigator).wakeLock;
    if (!wakeLock) return undefined;
    let lock: WakeLockSentinelLike | null = null;
    let cancelled = false;

    const request = async () => {
      if (cancelled || lock || document.visibilityState !== 'visible') return;
      try {
        const next = await wakeLock.request('screen');
        if (cancelled) {
          void next.release().catch(() => undefined);
          return;
        }
        lock = next;
        const onRelease = () => { if (lock === next) lock = null; };
        next.addEventListener?.('release', onRelease);
      } catch { /* API недоступен или нет разрешения */ }
    };

    void request();
    const onVisible = () => { if (document.visibilityState === 'visible') void request(); };
    const onGesture = () => { if (!lock) void request(); };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('pageshow', onVisible);
    window.addEventListener('pointerdown', onGesture, true);
    window.addEventListener('keydown', onGesture, true);
    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('pageshow', onVisible);
      window.removeEventListener('pointerdown', onGesture, true);
      window.removeEventListener('keydown', onGesture, true);
      const current = lock;
      lock = null;
      if (current) void current.release().catch(() => undefined);
    };
  }, [active]);
}
