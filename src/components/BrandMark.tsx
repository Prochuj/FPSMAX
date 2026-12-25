import React from 'react';

/** The mark's three bars, top to bottom, on a 32x32 grid. */
export const BRAND_BARS = [
  'M10.78 6.75L26.18 6.75L24.78 11.75L9.38 11.75Z',
  'M8.89 13.5L19.89 13.5L18.49 18.5L7.49 18.5Z',
  'M7 20.25L12.4 20.25L11 25.25L5.6 25.25Z',
];

/** FPSMAX mark: three frames stacked into a leaning F. Keep in sync with assets/icon.svg. */
export function BrandMark({ size = 22 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden="true">
      <rect width="32" height="32" rx="7.5" fill="var(--accent)" />
      <path d={BRAND_BARS.join('')} fill="var(--accent-fg)" />
    </svg>
  );
}

/** Custom-drawn wordmark; source of truth is assets/brand/logo-on-dark.svg. */
export function BrandWordmark({ height = 12 }: { height?: number }) {
  return (
    <svg height={height} viewBox="0 0 131 22" role="img" aria-label="FPSMAX">
      <path fillRule="evenodd" d="M0 0H16V4.6H4.8V8.4H14.2V13H4.8V22H0ZM20 0H30A7.6 7.6 0 0 1 30 15.2H24.8V22H20ZM24.8 4.5V10.7H29.8A3.1 3.1 0 0 0 29.8 4.5ZM57 0V4.6H47.3A2 2 0 0 0 47.3 8.6H51.3A6.7 6.7 0 0 1 51.3 22H41V17.4H51A2.1 2.1 0 0 0 51 13.2H47.2A6.6 6.6 0 0 1 47.2 0ZM62 22V0H67.2L73.5 10.5L79.8 0H85V22H80.3V8.2L75.2 16.6H71.8L66.7 8.2V22ZM88.4 22L96.4 0H102L110 22H104.9L103.3 17.4H95.1L93.5 22ZM96.6 13.1H101.8L99.2 5.5ZM111.2 0H116.8L120.9 6.9L125 0H130.4L123.7 10.8L130.7 22H125.1L120.8 14.8L116.5 22H111L117.9 10.9Z" fill="currentColor" />
    </svg>
  );
}
