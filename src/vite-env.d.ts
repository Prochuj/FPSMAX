/// <reference types="vite/client" />
import type { FpsmaxApi } from './shared/types';

declare global {
  interface Window {
    fpsmax: FpsmaxApi;
  }
}
