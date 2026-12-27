interface BrandMarkProps {
  size?: 'xs' | 'sm' | 'md' | 'lg';
  busy?: boolean;
  className?: string;
}

const SIZE_CLASSES: Record<NonNullable<BrandMarkProps['size']>, string> = {
  xs: 'h-5 w-5',
  sm: 'h-6 w-6',
  md: 'h-8 w-8',
  lg: 'h-12 w-12',
};

/**
 * Minimal geometric orbital emblem paired with the Conclave wordmark.
 * Inherits the active color scheme and gently accelerates while a run is active.
 */
export function BrandMark({
  size = 'sm',
  busy = false,
  className = '',
}: BrandMarkProps) {
  return (
    <span
      className={`brand-mark inline-flex shrink-0 items-center justify-center ${SIZE_CLASSES[size]} ${className}`.trim()}
      data-busy={busy ? 'true' : undefined}
      aria-hidden="true"
    >
      <svg
        viewBox="0 0 40 40"
        fill="none"
        className="h-full w-full overflow-visible"
      >
        {/* Outer rotating orbital ring with two nodes */}
        <g className="brand-mark-orbit-a">
          <ellipse
            cx="20"
            cy="20"
            rx="16"
            ry="7.5"
            transform="rotate(-28 20 20)"
            stroke="var(--text-accent)"
            strokeOpacity="0.62"
            strokeWidth="1.5"
          />
          <circle
            cx="34.13"
            cy="12.49"
            r="2.1"
            fill="var(--text-accent)"
          />
          <circle
            cx="5.87"
            cy="27.51"
            r="1.6"
            fill="var(--accent)"
            fillOpacity="0.9"
          />
        </g>

        {/* Intersecting counter-rotating orbital ring with one node */}
        <g className="brand-mark-orbit-b">
          <ellipse
            cx="20"
            cy="20"
            rx="16"
            ry="7.5"
            transform="rotate(32 20 20)"
            stroke="var(--accent)"
            strokeOpacity="0.82"
            strokeWidth="1.5"
          />
          <circle
            cx="33.57"
            cy="28.48"
            r="2"
            fill="var(--text-primary)"
            fillOpacity="0.9"
          />
        </g>

        {/* Center breathing core representing shared consensus */}
        <circle
          className="brand-mark-core"
          cx="20"
          cy="20"
          r="3.2"
          fill="var(--focus-ring)"
        />

        {/* Sci-Fi HUD corner reticle (revealed when html[data-icon-style='scifi']) */}
        <g
          className="brand-mark-hud"
          fill="none"
          stroke="var(--focus-ring)"
          strokeWidth="1.4"
          strokeLinecap="square"
        >
          <path d="M1 7.5V1H7.5" />
          <path d="M32.5 1H39V7.5" />
          <path d="M39 32.5V39H32.5" />
          <path d="M7.5 39H1V32.5" />
        </g>
      </svg>
    </span>
  );
}
