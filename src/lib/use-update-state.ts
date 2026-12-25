import { useEffect, useState } from 'react';
import type { UpdateState } from '../shared/types';

export function useUpdateState(): UpdateState {
  const [state, setState] = useState<UpdateState>({ status: 'unsupported' });
  useEffect(() => {
    window.fpsmax?.getUpdateState?.().then(setState).catch(() => {});
    return window.fpsmax?.onUpdateStateChange?.(setState);
  }, []);
  return state;
}
