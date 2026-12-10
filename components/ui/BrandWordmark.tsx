import React from 'react';

/**
 * The RosalyCares wordmark (the flower is the "o"), brand-ink letters on a
 * transparent background. Sized by `height` in px (width follows) — set inline
 * because index.css has an unlayered `img { height: auto }` that beats Tailwind
 * h-* utilities.
 */
export const BrandWordmark: React.FC<{ height?: number; className?: string }> = ({ height = 28, className }) => (
  <img src="/brand/rosalycares-wordmark.png" alt="RosalyCares" draggable={false} style={{ height, width: 'auto' }} className={`select-none ${className ?? ''}`} />
);

export default BrandWordmark;
