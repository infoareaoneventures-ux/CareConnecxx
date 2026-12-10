import React from 'react';

/**
 * RosalyCares brand mark — the blue flower (2026-12-11, from the founder's
 * rosaly_flower_3000 artwork; replaces the one-colour "Bloom" daisy SVG).
 * It is a full-colour image now, so text-* colour classes no longer tint it:
 * put it on a light surface. The name stays BloomMark (code identifier).
 */
export const BloomMark: React.FC<{ className?: string }> = ({ className }) => (
  <img src="/brand/rosalycares-flower.png" alt="" aria-hidden="true" draggable={false} className={`object-contain select-none ${className ?? ''}`} />
);

export default BloomMark;
