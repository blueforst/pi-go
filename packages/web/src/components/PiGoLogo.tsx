import React, { useId } from 'react';

export interface PiGoLogoProps {
  /** Pixel width & height (defaults to 24) */
  size?: number;
  /** 'app' renders the full cobalt glass tile; 'glyph' renders monochrome π→ using currentColor */
  variant?: 'app' | 'glyph';
  className?: string;
}

/**
 * Unified Pi-Go geometric brand mark (π→), matching the multi-platform app icon.
 */
export function PiGoLogo({ size = 24, variant = 'app', className = '' }: PiGoLogoProps) {
  const uid = useId().replace(/:/g, '');

  if (variant === 'glyph') {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 512 512"
        fill="none"
        aria-hidden="true"
        className={className}
      >
        <path d="M180 172 V382" stroke="currentColor" strokeWidth="44" strokeLinecap="round" />
        <path
          d="M304 172 V322 C304 358 328 380 364 380 H370"
          stroke="currentColor"
          strokeWidth="44"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <path d="M114 168 H386" stroke="currentColor" strokeWidth="44" strokeLinecap="round" />
        <path
          d="M362 118 L414 168 L362 218"
          stroke="currentColor"
          strokeWidth="36"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  }

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 512 512"
      fill="none"
      aria-hidden="true"
      className={className}
    >
      <defs>
        <linearGradient id={`${uid}-bg`} x1="256" y1="0" x2="256" y2="512" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#6482D6" />
          <stop offset="52%" stopColor="#4A66BF" />
          <stop offset="100%" stopColor="#314999" />
        </linearGradient>
        <radialGradient id={`${uid}-sheen`} cx="50%" cy="16%" r="64%">
          <stop offset="0%" stopColor="#FFFFFF" stopOpacity="0.18" />
          <stop offset="100%" stopColor="#FFFFFF" stopOpacity="0" />
        </radialGradient>
        <linearGradient id={`${uid}-bar`} x1="112" y1="168" x2="394" y2="168" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FFFFFF" stopOpacity="0.98" />
          <stop offset="72%" stopColor="#F1F5FF" stopOpacity="0.94" />
          <stop offset="100%" stopColor="#D7E4FF" stopOpacity="0.52" />
        </linearGradient>
        <linearGradient id={`${uid}-leg`} x1="256" y1="168" x2="256" y2="386" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FFFFFF" stopOpacity="0.96" />
          <stop offset="100%" stopColor="#E4ECFF" stopOpacity="0.88" />
        </linearGradient>
      </defs>
      <rect width="512" height="512" rx="116" fill={`url(#${uid}-bg)`} />
      <rect width="512" height="512" rx="116" fill={`url(#${uid}-sheen)`} />
      <rect x="4" y="4" width="504" height="504" rx="112" stroke="#FFFFFF" strokeOpacity="0.22" strokeWidth="4" />
      <path d="M188 170 V372" stroke={`url(#${uid}-leg)`} strokeWidth="40" strokeLinecap="round" />
      <path
        d="M304 170 V318 C304 352 326 372 360 372 H364"
        stroke={`url(#${uid}-leg)`}
        strokeWidth="40"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path d="M126 168 H382" stroke={`url(#${uid}-bar)`} strokeWidth="40" strokeLinecap="round" />
      <path
        d="M362 122 L408 168 L362 214"
        stroke="#FFFFFF"
        strokeOpacity="0.98"
        strokeWidth="32"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
