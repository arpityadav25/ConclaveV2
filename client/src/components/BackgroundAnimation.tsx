import { useEffect, useRef } from 'react';
import {
  getIntensityMultiplier,
  getSpeedMultiplier,
  type AnimationIntensity,
  type AnimationSpeed,
  type BackgroundAnimationStyle,
} from '@/utils/appearance';

interface ThemePalette {
  orbs: Array<[number, number, number]>;
  ringPrimary: [number, number, number];
  ringSecondary: [number, number, number];
  circleFill: [number, number, number];
  circleAlt: [number, number, number];
  circleStroke: [number, number, number];
  waveColors: Array<[number, number, number]>;
  dotBase: [number, number, number];
  dotHighlight: [number, number, number];
  baseAlpha: number;
}

const DARK_PALETTE: ThemePalette = {
  orbs: [
    [86, 124, 141], // Teal
    [138, 186, 212], // Sky cyan
    [52, 82, 110], // Deep slate blue
    [200, 217, 230], // Soft sky blue
    [70, 105, 120], // Muted accent teal
  ],
  ringPrimary: [168, 204, 224],
  ringSecondary: [86, 124, 141],
  circleFill: [168, 204, 224],
  circleAlt: [86, 124, 141],
  circleStroke: [216, 232, 244],
  waveColors: [
    [86, 124, 141],
    [122, 166, 189],
    [200, 217, 230],
    [58, 92, 116],
  ],
  dotBase: [168, 198, 218],
  dotHighlight: [224, 238, 248],
  baseAlpha: 1,
};

const LIGHT_PALETTE: ThemePalette = {
  orbs: [
    [140, 148, 106], // Moss sage
    [182, 150, 120], // Warm sand
    [105, 114, 84], // Forest
    [167, 173, 137], // Sage
    [146, 115, 92], // Earth
  ],
  ringPrimary: [96, 106, 76],
  ringSecondary: [146, 115, 92],
  circleFill: [122, 130, 94],
  circleAlt: [168, 138, 110],
  circleStroke: [86, 94, 68],
  waveColors: [
    [105, 114, 84],
    [140, 145, 108],
    [168, 138, 110],
    [122, 130, 96],
  ],
  dotBase: [96, 106, 78],
  dotHighlight: [72, 82, 54],
  baseAlpha: 0.92,
};

function rgba(rgb: [number, number, number], alpha: number): string {
  const clamped = Math.max(0, Math.min(1, alpha));
  return `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${clamped.toFixed(4)})`;
}

interface CircleSeed {
  x: number;
  y: number;
  r: number;
  vx: number;
  vy: number;
  phase: number;
  depth: number;
  alt: boolean;
}

const CIRCLE_SEEDS: CircleSeed[] = [
  { x: 0.08, y: 0.16, r: 0.11, vx: 0.024, vy: -0.028, phase: 0.3, depth: 0.7, alt: false },
  { x: 0.23, y: 0.72, r: 0.085, vx: -0.018, vy: -0.034, phase: 1.4, depth: 0.55, alt: true },
  { x: 0.38, y: 0.34, r: 0.06, vx: 0.026, vy: -0.038, phase: 2.7, depth: 0.9, alt: false },
  { x: 0.52, y: 0.84, r: 0.125, vx: -0.016, vy: -0.024, phase: 0.9, depth: 0.45, alt: true },
  { x: 0.67, y: 0.22, r: 0.075, vx: 0.02, vy: -0.032, phase: 3.8, depth: 0.8, alt: false },
  { x: 0.82, y: 0.61, r: 0.105, vx: -0.022, vy: -0.026, phase: 5.1, depth: 0.65, alt: true },
  { x: 0.92, y: 0.28, r: 0.055, vx: -0.018, vy: -0.042, phase: 4.2, depth: 0.95, alt: false },
  { x: 0.15, y: 0.48, r: 0.045, vx: 0.03, vy: -0.04, phase: 2.1, depth: 1.0, alt: true },
  { x: 0.46, y: 0.14, r: 0.095, vx: -0.014, vy: -0.022, phase: 5.6, depth: 0.5, alt: false },
  { x: 0.74, y: 0.86, r: 0.068, vx: 0.018, vy: -0.036, phase: 1.9, depth: 0.85, alt: true },
  { x: 0.31, y: 0.58, r: 0.038, vx: 0.028, vy: -0.044, phase: 3.1, depth: 0.9, alt: false },
  { x: 0.88, y: 0.79, r: 0.05, vx: -0.024, vy: -0.034, phase: 0.6, depth: 0.75, alt: false },
];

const MESH_ORBS = [
  { bx: 0.18, by: 0.22, ax: 0.2, ay: 0.17, fx: 0.46, fy: 0.34, p: 0.0, r: 0.48 },
  { bx: 0.82, by: 0.24, ax: 0.21, ay: 0.18, fx: 0.38, fy: 0.5, p: 1.8, r: 0.44 },
  { bx: 0.62, by: 0.78, ax: 0.22, ay: 0.16, fx: 0.42, fy: 0.32, p: 3.1, r: 0.52 },
  { bx: 0.28, by: 0.76, ax: 0.19, ay: 0.2, fx: 0.52, fy: 0.4, p: 4.4, r: 0.46 },
  { bx: 0.5, by: 0.46, ax: 0.22, ay: 0.18, fx: 0.32, fy: 0.56, p: 2.3, r: 0.4 },
];

function drawMesh(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  t: number,
  palette: ThemePalette,
  gain: number
) {
  const minDim = Math.min(w, h);
  const maxDim = Math.max(w, h);
  const baseRadius = maxDim * 0.52 + minDim * 0.12;

  for (let i = 0; i < MESH_ORBS.length; i++) {
    const orb = MESH_ORBS[i];
    const x = (orb.bx + Math.sin(t * orb.fx + orb.p) * orb.ax) * w;
    const y = (orb.by + Math.cos(t * orb.fy + orb.p * 0.8) * orb.ay) * h;
    const pulse = 1 + Math.sin(t * 0.65 + orb.p) * 0.16;
    const radius = baseRadius * orb.r * pulse;
    const color = palette.orbs[i % palette.orbs.length];
    const peak = (i === 3 ? 0.38 : i === 0 ? 0.44 : 0.34) * gain;

    const grad = ctx.createRadialGradient(x, y, 0, x, y, radius);
    grad.addColorStop(0, rgba(color, peak));
    grad.addColorStop(0.45, rgba(color, peak * 0.5));
    grad.addColorStop(1, rgba(color, 0));
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, w, h);
  }
}

function drawRings(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  t: number,
  palette: ThemePalette,
  gain: number,
  compact: boolean
) {
  const maxR = Math.hypot(w, h) * 0.62;
  const ringCount = compact ? 5 : 8;
  const centers = [
    {
      x: w * (0.28 + Math.sin(t * 0.36) * 0.1),
      y: h * (0.38 + Math.cos(t * 0.29) * 0.09),
      color: palette.ringPrimary,
      offset: 0,
      scale: 1,
    },
    {
      x: w * (0.76 + Math.cos(t * 0.31 + 1.2) * 0.09),
      y: h * (0.68 + Math.sin(t * 0.38 + 0.6) * 0.09),
      color: palette.ringSecondary,
      offset: 0.42,
      scale: 0.78,
    },
  ];

  const strokeScale = compact ? 1.15 : 1;

  for (const c of centers) {
    for (let i = 0; i < ringCount; i++) {
      const progress = ((t * 0.14 + c.offset + i / ringCount) % 1 + 1) % 1;
      const radius = (0.04 + progress * 0.96) * maxR * c.scale;
      const fade = Math.sin(progress * Math.PI);
      const alpha = fade * fade * 0.34 * gain;
      if (alpha < 0.004) continue;

      ctx.beginPath();
      ctx.arc(c.x, c.y, radius, 0, Math.PI * 2);
      ctx.strokeStyle = rgba(c.color, alpha);
      ctx.lineWidth = (1 + (1 - progress) * 0.9) * strokeScale;
      ctx.stroke();

      // Delicate rotating orbital arc segment for Morphe-style depth
      if (i % 2 === 0) {
        const start = t * (0.45 + (i % 3) * 0.14) + i * 1.1;
        const sweep = Math.PI * (0.34 + (i % 2) * 0.18);
        ctx.beginPath();
        ctx.arc(c.x, c.y, radius, start, start + sweep);
        ctx.strokeStyle = rgba(c.color, alpha * 1.75);
        ctx.lineWidth = 1.75 * strokeScale;
        ctx.stroke();
      }
    }

    // Soft glowing center halo
    const haloR = Math.min(w, h) * 0.28 * c.scale;
    const grad = ctx.createRadialGradient(c.x, c.y, 0, c.x, c.y, haloR);
    grad.addColorStop(0, rgba(c.color, 0.14 * gain));
    grad.addColorStop(1, rgba(c.color, 0));
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.arc(c.x, c.y, haloR, 0, Math.PI * 2);
    ctx.fill();
  }
}

function drawCircles(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  t: number,
  palette: ThemePalette,
  gain: number,
  compact: boolean
) {
  const minDim = Math.min(w, h);
  const count = compact ? 8 : CIRCLE_SEEDS.length;

  for (let i = 0; i < count; i++) {
    const s = CIRCLE_SEEDS[i];
    const rawX = s.x + t * s.vx + Math.sin(t * 0.75 + s.phase) * 0.045;
    const rawY = s.y + t * s.vy + Math.cos(t * 0.6 + s.phase) * 0.03;
    const pad = s.r * 1.5;
    const span = 1 + pad * 2;
    const nx = (((rawX + pad) % span) + span) % span - pad;
    const ny = (((rawY + pad) % span) + span) % span - pad;

    const x = nx * w;
    const y = ny * h;
    const breathe = 1 + Math.sin(t * 0.95 + s.phase * 1.3) * 0.1;
    const radius = s.r * minDim * (compact ? 1.55 : 1.15) * breathe;
    const color = s.alt ? palette.circleAlt : palette.circleFill;
    const fillAlpha = (0.09 + s.depth * 0.09) * gain;

    const grad = ctx.createRadialGradient(
      x - radius * 0.26,
      y - radius * 0.28,
      radius * 0.08,
      x,
      y,
      radius
    );
    grad.addColorStop(0, rgba(palette.circleStroke, fillAlpha * 1.25));
    grad.addColorStop(0.65, rgba(color, fillAlpha * 0.72));
    grad.addColorStop(1, rgba(color, 0.015 * gain));

    ctx.beginPath();
    ctx.arc(x, y, radius, 0, Math.PI * 2);
    ctx.fillStyle = grad;
    ctx.fill();

    ctx.beginPath();
    ctx.arc(x, y, radius, 0, Math.PI * 2);
    ctx.strokeStyle = rgba(palette.circleStroke, (0.08 + s.depth * 0.1) * gain);
    ctx.lineWidth = compact ? 1 : 1.15;
    ctx.stroke();
  }
}

function drawWaves(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  t: number,
  palette: ThemePalette,
  gain: number,
  compact: boolean
) {
  const layers = compact ? 4 : 5;
  const step = Math.max(8, Math.floor(w / (compact ? 26 : 56)));

  for (let l = 0; l < layers; l++) {
    const ratio = l / Math.max(1, layers - 1);
    const baseY = h * (0.28 + ratio * 0.56);
    const amp = h * (0.055 + (1 - ratio) * 0.032);
    const freq = (Math.PI * 2) / w * (1.2 + l * 0.28);
    const speed = 0.62 + l * 0.16;
    const phase = l * 1.35;
    const color = palette.waveColors[l % palette.waveColors.length];

    ctx.beginPath();
    ctx.moveTo(0, h);
    for (let x = 0; x <= w + step; x += step) {
      const clampedX = Math.min(x, w);
      const y =
        baseY +
        Math.sin(clampedX * freq + t * speed + phase) * amp +
        Math.cos(clampedX * freq * 0.55 - t * speed * 0.72 + phase * 1.4) * (amp * 0.45);
      ctx.lineTo(clampedX, y);
    }
    ctx.lineTo(w, h);
    ctx.closePath();

    const grad = ctx.createLinearGradient(0, baseY - amp, 0, h);
    grad.addColorStop(0, rgba(color, (0.14 + ratio * 0.06) * gain));
    grad.addColorStop(0.55, rgba(color, (0.06 + ratio * 0.03) * gain));
    grad.addColorStop(1, rgba(color, 0.01 * gain));
    ctx.fillStyle = grad;
    ctx.fill();

    // Subtle crest contour line
    ctx.beginPath();
    for (let x = 0; x <= w + step; x += step) {
      const clampedX = Math.min(x, w);
      const y =
        baseY +
        Math.sin(clampedX * freq + t * speed + phase) * amp +
        Math.cos(clampedX * freq * 0.55 - t * speed * 0.72 + phase * 1.4) * (amp * 0.45);
      if (x === 0) ctx.moveTo(clampedX, y);
      else ctx.lineTo(clampedX, y);
    }
    ctx.strokeStyle = rgba(color, (0.24 + (1 - ratio) * 0.08) * gain);
    ctx.lineWidth = compact ? 1.1 : 1.25;
    ctx.stroke();
  }
}

function drawGrid(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  t: number,
  palette: ThemePalette,
  gain: number,
  compact: boolean
) {
  const spacing = compact ? 18 : 44;
  const cols = Math.ceil(w / spacing) + 1;
  const rows = Math.ceil(h / spacing) + 1;
  const ox = (w - (cols - 1) * spacing) * 0.5;
  const oy = (h - (rows - 1) * spacing) * 0.5;

  const p1x = w * (0.25 + Math.sin(t * 0.52) * 0.25);
  const p1y = h * (0.35 + Math.cos(t * 0.42) * 0.25);
  const p2x = w * (0.75 + Math.cos(t * 0.46 + 1.5) * 0.24);
  const p2y = h * (0.68 + Math.sin(t * 0.56 + 0.7) * 0.24);
  const diag = Math.hypot(w, h);
  const waveBand = diag * 0.28;

  // Faint architectural guide lines
  ctx.strokeStyle = rgba(palette.dotBase, 0.06 * gain);
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let c = 0; c < cols; c++) {
    const x = ox + c * spacing;
    ctx.moveTo(x, 0);
    ctx.lineTo(x, h);
  }
  for (let r = 0; r < rows; r++) {
    const y = oy + r * spacing;
    ctx.moveTo(0, y);
    ctx.lineTo(w, y);
  }
  ctx.stroke();

  // Pulsing dot matrix intersections
  for (let r = 0; r < rows; r++) {
    const y = oy + r * spacing;
    for (let c = 0; c < cols; c++) {
      const x = ox + c * spacing;
      const d1 = Math.hypot(x - p1x, y - p1y);
      const d2 = Math.hypot(x - p2x, y - p2y);
      const w1 = Math.max(0, 1 - d1 / waveBand);
      const w2 = Math.max(0, 1 - d2 / (waveBand * 0.85));
      const rawWave =
        0.5 +
        0.5 * Math.sin(d1 * 0.024 - t * 2.3) * w1 +
        0.5 * Math.sin(d2 * 0.028 - t * 1.9) * w2;
      const wave = Math.max(0, Math.min(1, rawWave));
      const boost = Math.min(1, w1 * 0.85 + w2 * 0.72);
      const radius = (compact ? 1.1 : 1.55) + boost * (compact ? 1.1 : 1.8) * wave;
      const alpha = (0.14 + boost * 0.42 * wave) * gain;

      ctx.beginPath();
      ctx.arc(x, y, radius, 0, Math.PI * 2);
      ctx.fillStyle = rgba(boost > 0.32 ? palette.dotHighlight : palette.dotBase, alpha);
      ctx.fill();
    }
  }
}

export function drawBackgroundFrame(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  elapsedSeconds: number,
  options: {
    style: BackgroundAnimationStyle;
    theme: 'dark' | 'light';
    intensity: AnimationIntensity;
    compact?: boolean;
  }
): void {
  ctx.clearRect(0, 0, width, height);
  if (options.style === 'none' || width <= 0 || height <= 0) return;

  const palette = options.theme === 'dark' ? DARK_PALETTE : LIGHT_PALETTE;
  const gain = getIntensityMultiplier(options.intensity) * palette.baseAlpha;
  const compact = Boolean(options.compact);

  switch (options.style) {
    case 'mesh':
      drawMesh(ctx, width, height, elapsedSeconds, palette, gain);
      break;
    case 'rings':
      drawRings(ctx, width, height, elapsedSeconds, palette, gain, compact);
      break;
    case 'circles':
      drawCircles(ctx, width, height, elapsedSeconds, palette, gain, compact);
      break;
    case 'waves':
      drawWaves(ctx, width, height, elapsedSeconds, palette, gain, compact);
      break;
    case 'grid':
      drawGrid(ctx, width, height, elapsedSeconds, palette, gain, compact);
      break;
  }
}

interface BackgroundAnimationProps {
  theme: 'dark' | 'light';
  animation: BackgroundAnimationStyle;
  intensity: AnimationIntensity;
  speed: AnimationSpeed;
}

/**
 * Full-viewport ambient background animation rendered on a single DPR-capped
 * canvas behind the frosted-glass workspace. Pauses when the tab is hidden
 * and stops immediately when the user turns background animation off.
 */
export function BackgroundAnimation({
  theme,
  animation,
  intensity,
  speed,
}: BackgroundAnimationProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    if (animation === 'none') return;
    const canvas = canvasRef.current;
    if (!canvas || typeof window === 'undefined') return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    let hidden = document.hidden;
    let raf: number | null = null;
    let width = 0;
    let height = 0;
    let elapsed = 2.4; // Start mid-motion so the opening frame looks balanced
    let lastTs = 0;
    const speedMult = getSpeedMultiplier(speed);

    const resize = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      width = window.innerWidth;
      height = window.innerHeight;
      canvas.width = Math.max(1, Math.floor(width * dpr));
      canvas.height = Math.max(1, Math.floor(height * dpr));
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      drawBackgroundFrame(ctx, width, height, elapsed, {
        style: animation,
        theme,
        intensity,
      });
    };

    const stopLoop = () => {
      if (raf !== null) {
        window.cancelAnimationFrame(raf);
        raf = null;
      }
      lastTs = 0;
    };

    const tick = (ts: number) => {
      raf = null;
      if (hidden) return;
      if (lastTs === 0) lastTs = ts;
      const dt = Math.min(0.08, Math.max(0, (ts - lastTs) / 1000));
      lastTs = ts;
      elapsed += dt * speedMult;

      drawBackgroundFrame(ctx, width, height, elapsed, {
        style: animation,
        theme,
        intensity,
      });
      raf = window.requestAnimationFrame(tick);
    };

    const startLoop = () => {
      if (hidden || raf !== null) return;
      lastTs = 0;
      raf = window.requestAnimationFrame(tick);
    };

    const onVisibility = () => {
      hidden = document.hidden;
      if (hidden) stopLoop();
      else startLoop();
    };

    resize();
    startLoop();

    window.addEventListener('resize', resize, { passive: true });
    document.addEventListener('visibilitychange', onVisibility);

    return () => {
      stopLoop();
      window.removeEventListener('resize', resize);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [theme, animation, intensity, speed]);

  if (animation === 'none') return null;

  return (
    <canvas
      ref={canvasRef}
      data-testid="background-animation"
      data-style={animation}
      aria-hidden="true"
      className="pointer-events-none fixed inset-0 z-0 h-full w-full"
    />
  );
}
