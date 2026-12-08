import React, { useId } from 'react'
import { petGifState, petStateMeta, petStyleMeta, type PetDisplayState, type PetState, type VectorPetStyleId } from '@qb/core/pet'
import { cn } from '@qb/core/utils'

export interface VectorPetSpriteProps {
  style: VectorPetStyleId
  state: PetDisplayState
  /** Normalized horizontal pupil offset in [-1, 1] (+right). */
  pupilX?: number
  /** Normalized vertical pupil offset in [-1, 1] (+down). */
  pupilY?: number
  className?: string
}

function clampUnit(n: number | undefined): number {
  if (typeof n !== 'number' || !Number.isFinite(n)) return 0
  return Math.max(-1, Math.min(1, n))
}

function bodyMotionClass(state: PetState, floatingDefault = false): string {
  switch (state) {
    case 'thinking':
      return 'qb-vpet-think-tilt'
    case 'busy':
      return 'qb-vpet-busy-bob'
    case 'alert':
      return 'qb-vpet-alert-jolt'
    case 'celebrate':
      return 'qb-vpet-celebrate-hop'
    case 'idle':
    default:
      return floatingDefault ? 'qb-vpet-float' : 'qb-vpet-breathe'
  }
}

interface CharacterRenderProps {
  uid: string
  animState: PetState
  px: number
  py: number
}

function FourPointStar({
  cx,
  cy,
  r,
  fill,
  className
}: {
  cx: number
  cy: number
  r: number
  fill: string
  className?: string
}) {
  const inner = r * 0.34
  const d = [
    `M ${cx} ${cy - r}`,
    `L ${cx + inner} ${cy - inner}`,
    `L ${cx + r} ${cy}`,
    `L ${cx + inner} ${cy + inner}`,
    `L ${cx} ${cy + r}`,
    `L ${cx - inner} ${cy + inner}`,
    `L ${cx - r} ${cy}`,
    `L ${cx - inner} ${cy - inner} Z`
  ].join(' ')
  return <path d={d} fill={fill} className={className} />
}

function KungfuPandaSvg({ uid, animState, px, py }: CharacterRenderProps) {
  const eyeDx = +(px * 2.4).toFixed(2)
  const eyeDy = +(py * 1.9).toFixed(2)
  const furGrad = `${uid}-panda-fur`
  const giGrad = `${uid}-panda-gi`
  const sashGrad = `${uid}-panda-sash`
  const chiGrad = `${uid}-panda-chi`

  return (
    <>
      <defs>
        <radialGradient id={furGrad} cx="42%" cy="32%" r="68%">
          <stop offset="0%" stopColor="#ffffff" />
          <stop offset="72%" stopColor="#f3f4f6" />
          <stop offset="100%" stopColor="#dce1e8" />
        </radialGradient>
        <linearGradient id={giGrad} x1="0%" y1="0%" x2="0%" y2="100%">
          <stop offset="0%" stopColor="#ffffff" />
          <stop offset="100%" stopColor="#e2e8f0" />
        </linearGradient>
        <linearGradient id={sashGrad} x1="0%" y1="0%" x2="100%" y2="0%">
          <stop offset="0%" stopColor="#be123c" />
          <stop offset="50%" stopColor="#f43f5e" />
          <stop offset="100%" stopColor="#be123c" />
        </linearGradient>
        <linearGradient id={chiGrad} x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor="#34d399" />
          <stop offset="50%" stopColor="#fde047" />
          <stop offset="100%" stopColor="#38bdf8" />
        </linearGradient>
      </defs>

      {/* State back aura */}
      {animState === 'busy' ? (
        <g data-pet-state-fx="busy" className="qb-vpet-part qb-vpet-spin-fast">
          <circle
            cx="48"
            cy="52"
            r="34"
            fill="none"
            stroke={`url(#${chiGrad})`}
            strokeWidth="2.8"
            strokeDasharray="16 8 6 8"
            strokeLinecap="round"
            opacity="0.92"
          />
          <circle
            cx="48"
            cy="52"
            r="28"
            fill="none"
            stroke="#fde047"
            strokeWidth="1.4"
            strokeDasharray="6 10"
            opacity="0.7"
          />
        </g>
      ) : null}

      <g className={cn('qb-vpet-part', bodyMotionClass(animState))}>
        {/* Ground soft shadow */}
        <ellipse cx="48" cy="86" rx="18" ry="4" fill="#0f172a" opacity="0.24" />

        {/* Dark feet */}
        <ellipse cx="38" cy="81" rx="7.2" ry="4.5" fill="#1e293b" stroke="#0f172a" strokeWidth="1.2" />
        <ellipse cx="58" cy="81" rx="7.2" ry="4.5" fill="#1e293b" stroke="#0f172a" strokeWidth="1.2" />
        <ellipse cx="38" cy="81.5" rx="3.2" ry="1.8" fill="#475569" opacity="0.55" />
        <ellipse cx="58" cy="81.5" rx="3.2" ry="1.8" fill="#475569" opacity="0.55" />

        {/* Kungfu tunic body */}
        <path
          d="M 31 56 C 29 66, 30 78, 37 80 L 59 80 C 66 78, 67 66, 65 56 C 61 52, 35 52, 31 56 Z"
          fill={`url(#${giGrad})`}
          stroke="#1e293b"
          strokeWidth="1.7"
          strokeLinejoin="round"
        />
        {/* Martial arts lapel */}
        <path d="M 42 54 L 50 64 L 54 54" fill="none" stroke="#334155" strokeWidth="1.5" strokeLinecap="round" />
        <path d="M 44 55 L 49 62" fill="none" stroke="#e11d48" strokeWidth="1.6" strokeLinecap="round" />

        {/* Red kungfu waist sash & knot */}
        <rect x="30.5" y="65" width="35" height="6.2" rx="3" fill={`url(#${sashGrad})`} stroke="#881337" strokeWidth="1.1" />
        <path d="M 55 70 L 60 79 L 55.5 78 L 53 71 Z" fill="#e11d48" stroke="#881337" strokeWidth="0.9" />
        <path d="M 51 70 L 53.5 79.5 L 49.5 78 L 48.5 71 Z" fill="#fb7185" stroke="#881337" strokeWidth="0.9" />
        <circle cx="52.5" cy="68" r="2.6" fill="#be123c" />

        {/* Arms: martial salute (busy) / raised cheer (celebrate) / relaxed */}
        {animState === 'busy' ? (
          <g>
            <path d="M 31 59 C 34 64, 41 64, 46 61" fill="none" stroke="#1e293b" strokeWidth="6.5" strokeLinecap="round" />
            <path d="M 65 59 C 62 64, 55 64, 50 61" fill="none" stroke="#1e293b" strokeWidth="6.5" strokeLinecap="round" />
            <circle cx="46.5" cy="61" r="4.2" fill="#1e293b" stroke="#0f172a" strokeWidth="1.2" />
            <circle cx="50.5" cy="61" r="4.2" fill="#334155" stroke="#0f172a" strokeWidth="1.2" />
          </g>
        ) : animState === 'celebrate' ? (
          <g>
            <path d="M 32 60 C 24 55, 22 46, 25 41" fill="none" stroke="#1e293b" strokeWidth="6.5" strokeLinecap="round" />
            <path d="M 64 60 C 72 54, 74 45, 71 40" fill="none" stroke="#1e293b" strokeWidth="6.5" strokeLinecap="round" />
            {/* Waving bamboo twig */}
            <g className="qb-vpet-part qb-vpet-chew">
              <path d="M 71 40 L 80 26" stroke="#15803d" strokeWidth="2.2" strokeLinecap="round" />
              <ellipse cx="81" cy="24" rx="5.5" ry="2.4" transform="rotate(-28 81 24)" fill="#22c55e" stroke="#14532d" strokeWidth="0.9" />
              <ellipse cx="76" cy="30" rx="4.5" ry="2" transform="rotate(24 76 30)" fill="#4ade80" stroke="#14532d" strokeWidth="0.9" />
            </g>
          </g>
        ) : (
          <g>
            <ellipse cx="29" cy="63" rx="4.6" ry="7.2" transform="rotate(16 29 63)" fill="#1e293b" stroke="#0f172a" strokeWidth="1.2" />
            <ellipse cx="67" cy="63" rx="4.6" ry="7.2" transform="rotate(-16 67 63)" fill="#1e293b" stroke="#0f172a" strokeWidth="1.2" />
          </g>
        )}

        {/* Ears (perk up on alert) */}
        <g transform={animState === 'alert' ? 'translate(0, -2)' : undefined}>
          <circle cx="29.5" cy="24" r="7.4" fill="#1e293b" stroke="#0f172a" strokeWidth="1.5" />
          <circle cx="29.5" cy="24" r="3.2" fill="#475569" opacity="0.55" />
          <circle cx="66.5" cy="24" r="7.4" fill="#1e293b" stroke="#0f172a" strokeWidth="1.5" />
          <circle cx="66.5" cy="24" r="3.2" fill="#475569" opacity="0.55" />
        </g>

        {/* Round Panda Head */}
        <ellipse cx="48" cy="39" rx="22.5" ry="19.5" fill={`url(#${furGrad})`} stroke="#1e293b" strokeWidth="1.8" />

        {/* Bamboo Leaf Hair Clip */}
        <g transform="translate(36, 17)">
          <ellipse cx="0" cy="1.5" rx="6.2" ry="2.6" transform="rotate(-22 0 1.5)" fill="#22c55e" stroke="#14532d" strokeWidth="1" />
          <ellipse cx="6" cy="2" rx="5.2" ry="2.3" transform="rotate(18 6 2)" fill="#4ade80" stroke="#14532d" strokeWidth="1" />
          <circle cx="3" cy="3" r="1.6" fill="#fde047" stroke="#b45309" strokeWidth="0.7" />
        </g>

        {/* Signature Eye Patches */}
        <ellipse cx="38.5" cy="39.5" rx="7.6" ry="6.2" transform="rotate(-18 38.5 39.5)" fill="#1e293b" />
        <ellipse cx="57.5" cy="39.5" rx="7.6" ry="6.2" transform="rotate(18 57.5 39.5)" fill="#1e293b" />

        {/* Eyes with Gaze Tracking + Blink */}
        <g className={animState === 'celebrate' ? undefined : 'qb-vpet-part qb-vpet-blink'}>
          {/* Left Eye Socket */}
          <circle cx="39" cy="39.2" r="4.3" fill="#ffffff" />
          <g data-pet-pupil="left" transform={`translate(${eyeDx}, ${eyeDy})`}>
            <circle cx="39" cy="39.2" r="2.55" fill="#0f172a" />
            <circle cx="39.9" cy="38.2" r="0.95" fill="#ffffff" />
            <circle cx="38.1" cy="40.1" r="0.45" fill="#ffffff" opacity="0.8" />
          </g>
          {/* Right Eye Socket */}
          <circle cx="57" cy="39.2" r="4.3" fill="#ffffff" />
          <g data-pet-pupil="right" transform={`translate(${eyeDx}, ${eyeDy})`}>
            <circle cx="57" cy="39.2" r="2.55" fill="#0f172a" />
            <circle cx="57.9" cy="38.2" r="0.95" fill="#ffffff" />
            <circle cx="56.1" cy="40.1" r="0.45" fill="#ffffff" opacity="0.8" />
          </g>
        </g>

        {/* Blush cheeks */}
        <ellipse cx="31.5" cy="45.5" rx="3.8" ry="2.1" fill="#fb7185" opacity="0.55" />
        <ellipse cx="64.5" cy="45.5" rx="3.8" ry="2.1" fill="#fb7185" opacity="0.55" />

        {/* Nose & Mouth */}
        <ellipse cx="48" cy="44.2" rx="3.1" ry="2.1" fill="#1e293b" />
        {animState === 'alert' ? (
          <circle cx="48" cy="49.2" r="2.3" fill="#be123c" stroke="#1e293b" strokeWidth="1.1" />
        ) : animState === 'thinking' ? (
          <path d="M 45.2 49 C 47 48.2, 49.5 48.2, 51.2 49.3" fill="none" stroke="#1e293b" strokeWidth="1.5" strokeLinecap="round" />
        ) : animState === 'celebrate' ? (
          <path d="M 43.2 47.4 Q 48 53, 52.8 47.4 Z" fill="#fb7185" stroke="#1e293b" strokeWidth="1.3" strokeLinejoin="round" />
        ) : (
          <path d="M 44 47.8 Q 46 50.2, 48 48.2 Q 50 50.2, 52 47.8" fill="none" stroke="#1e293b" strokeWidth="1.5" strokeLinecap="round" />
        )}

        {/* Idle bamboo sprig being chewed */}
        {animState === 'idle' ? (
          <g data-pet-state-fx="idle" className="qb-vpet-part qb-vpet-chew">
            <path d="M 52 49 L 68 53" stroke="#16a34a" strokeWidth="2.1" strokeLinecap="round" />
            <ellipse cx="69" cy="51.5" rx="4.6" ry="2.1" transform="rotate(-18 69 51.5)" fill="#22c55e" stroke="#14532d" strokeWidth="0.8" />
            <ellipse cx="65" cy="55" rx="3.8" ry="1.8" transform="rotate(24 65 55)" fill="#4ade80" stroke="#14532d" strokeWidth="0.8" />
          </g>
        ) : null}
      </g>

      {/* Foreground State FX */}
      {animState === 'thinking' ? (
        <g data-pet-state-fx="thinking">
          <circle cx="71" cy="23" r="2.2" fill="#e2e8f0" stroke="#334155" strokeWidth="1" className="qb-vpet-part qb-vpet-rise-1" />
          <circle cx="77" cy="17" r="3" fill="#f8fafc" stroke="#334155" strokeWidth="1" className="qb-vpet-part qb-vpet-rise-2" />
          <circle cx="84" cy="11" r="3.8" fill="#ffffff" stroke="#334155" strokeWidth="1.1" className="qb-vpet-part qb-vpet-rise-3" />
        </g>
      ) : null}

      {animState === 'alert' ? (
        <g data-pet-state-fx="alert" className="qb-vpet-part qb-vpet-radar">
          <circle cx="79" cy="17" r="9" fill="#ef4444" stroke="#ffffff" strokeWidth="1.8" />
          <rect x="77.6" y="11.5" width="2.8" height="6.8" rx="1.4" fill="#ffffff" />
          <circle cx="79" cy="21.4" r="1.6" fill="#ffffff" />
        </g>
      ) : null}

      {animState === 'celebrate' ? (
        <g data-pet-state-fx="celebrate">
          <FourPointStar cx={18} cy={22} r={5.5} fill="#fde047" className="qb-vpet-part qb-vpet-sparkle" />
          <FourPointStar cx={80} cy={14} r={6} fill="#facc15" className="qb-vpet-part qb-vpet-sparkle-delay" />
          <FourPointStar cx={15} cy={48} r={4} fill="#4ade80" className="qb-vpet-part qb-vpet-sparkle-delay" />
          <circle cx="84" cy="36" r="2.4" fill="#fb7185" className="qb-vpet-part qb-vpet-sparkle" />
        </g>
      ) : null}
    </>
  )
}

function AstroBunnySvg({ uid, animState, px, py }: CharacterRenderProps) {
  const eyeDx = +(px * 2.5).toFixed(2)
  const eyeDy = +(py * 2.0).toFixed(2)
  const helmetGrad = `${uid}-bunny-helmet`
  const suitGrad = `${uid}-bunny-suit`
  const flameGrad = `${uid}-bunny-flame`
  const ringGrad = `${uid}-bunny-ring`

  return (
    <>
      <defs>
        <radialGradient id={helmetGrad} cx="35%" cy="28%" r="72%">
          <stop offset="0%" stopColor="#e0f2fe" stopOpacity="0.65" />
          <stop offset="55%" stopColor="#7dd3fc" stopOpacity="0.22" />
          <stop offset="100%" stopColor="#38bdf8" stopOpacity="0.45" />
        </radialGradient>
        <linearGradient id={suitGrad} x1="0%" y1="0%" x2="0%" y2="100%">
          <stop offset="0%" stopColor="#f8fafc" />
          <stop offset="100%" stopColor="#cbd5e1" />
        </linearGradient>
        <linearGradient id={flameGrad} x1="0%" y1="0%" x2="0%" y2="100%">
          <stop offset="0%" stopColor="#e0f2fe" />
          <stop offset="40%" stopColor="#38bdf8" />
          <stop offset="100%" stopColor="#8b5cf6" stopOpacity="0.15" />
        </linearGradient>
        <linearGradient id={ringGrad} x1="0%" y1="0%" x2="100%" y2="0%">
          <stop offset="0%" stopColor="#38bdf8" />
          <stop offset="50%" stopColor="#c084fc" />
          <stop offset="100%" stopColor="#f472b6" />
        </linearGradient>
      </defs>

      <g className={cn('qb-vpet-part', bodyMotionClass(animState, true))}>
        {/* Back orbital ring arc */}
        <g className={animState === 'thinking' ? 'qb-vpet-part qb-vpet-spin-slow' : undefined}>
          <ellipse
            cx="48"
            cy="44"
            rx="38"
            ry="11"
            transform="rotate(-18 48 44)"
            fill="none"
            stroke={`url(#${ringGrad})`}
            strokeWidth="2.4"
            strokeDasharray="48 72"
            opacity="0.72"
          />
        </g>

        {/* Busy blue-violet jetpack flames */}
        {animState === 'busy' ? (
          <g data-pet-state-fx="busy">
            <path d="M 35 77 Q 38 93, 41 77 Z" fill={`url(#${flameGrad})`} className="qb-vpet-part qb-vpet-flame" />
            <path d="M 55 77 Q 58 93, 61 77 Z" fill={`url(#${flameGrad})`} className="qb-vpet-part qb-vpet-flame" />
            <path d="M 44 79 Q 48 95, 52 79 Z" fill={`url(#${flameGrad})`} className="qb-vpet-part qb-vpet-flame" />
          </g>
        ) : (
          <ellipse cx="48" cy="87" rx="15" ry="3.2" fill="#0f172a" opacity="0.2" />
        )}

        {/* Spacesuit backpack */}
        <rect x="30" y="57" width="36" height="19" rx="7" fill="#64748b" stroke="#1e293b" strokeWidth="1.5" />

        {/* Spacesuit torso */}
        <path
          d="M 34 57 L 62 57 C 65 65, 64 76, 59 79 L 37 79 C 32 76, 31 65, 34 57 Z"
          fill={`url(#${suitGrad})`}
          stroke="#334155"
          strokeWidth="1.6"
        />
        {/* Chest core panel */}
        <rect x="41.5" y="62.5" width="13" height="8" rx="3" fill="#0f172a" stroke="#64748b" strokeWidth="1" />
        <circle cx="48" cy="66.5" r="2.4" fill={animState === 'alert' ? '#ef4444' : '#38bdf8'} />
        <circle cx="44" cy="66.5" r="0.9" fill="#a855f7" />
        <circle cx="52" cy="66.5" r="0.9" fill="#34d399" />

        {/* Arms & Boots */}
        <ellipse cx="30" cy="65" rx="4.5" ry="6.2" transform="rotate(24 30 65)" fill="#f8fafc" stroke="#334155" strokeWidth="1.5" />
        <ellipse cx="66" cy="65" rx="4.5" ry="6.2" transform="rotate(-24 66 65)" fill="#f8fafc" stroke="#334155" strokeWidth="1.5" />
        <rect x="36.5" y="76" width="9" height="6.5" rx="3.2" fill="#38bdf8" stroke="#1e293b" strokeWidth="1.4" />
        <rect x="50.5" y="76" width="9" height="6.5" rx="3.2" fill="#38bdf8" stroke="#1e293b" strokeWidth="1.4" />

        {/* Helmet collar ring */}
        <ellipse cx="48" cy="57.5" rx="18" ry="4.6" fill="#0ea5e9" stroke="#1e293b" strokeWidth="1.5" />
        <ellipse cx="48" cy="57" rx="14.5" ry="2.6" fill="#7dd3fc" opacity="0.7" />

        {/* Playful tall bunny ears */}
        <g>
          <ellipse cx="38" cy="18.5" rx="5.2" ry="12.5" transform="rotate(-14 38 18.5)" fill="#ffffff" stroke="#334155" strokeWidth="1.6" />
          <ellipse cx="38.2" cy="19.5" rx="2.5" ry="8" transform="rotate(-14 38.2 19.5)" fill="#f9a8d4" />
          <ellipse cx="58" cy="18.5" rx="5.2" ry="12.5" transform="rotate(14 58 18.5)" fill="#ffffff" stroke="#334155" strokeWidth="1.6" />
          <ellipse cx="57.8" cy="19.5" rx="2.5" ry="8" transform="rotate(14 57.8 19.5)" fill="#f9a8d4" />
        </g>

        {/* Bunny Head inside glass dome */}
        <ellipse cx="48" cy="40.5" rx="16.2" ry="14.5" fill="#ffffff" stroke="#475569" strokeWidth="1.3" />

        {/* Eyes with Gaze Tracking + Blink */}
        <g className={animState === 'celebrate' ? undefined : 'qb-vpet-part qb-vpet-blink'}>
          <ellipse cx="41.5" cy="40.2" rx="4.2" ry="4.5" fill="#e0e7ff" stroke="#334155" strokeWidth="0.9" />
          <g data-pet-pupil="left" transform={`translate(${eyeDx}, ${eyeDy})`}>
            <circle cx="41.5" cy="40.2" r="2.7" fill="#312e81" />
            <circle cx="42.5" cy="39.1" r="1.05" fill="#ffffff" />
            <circle cx="40.6" cy="41.2" r="0.5" fill="#38bdf8" />
          </g>

          <ellipse cx="54.5" cy="40.2" rx="4.2" ry="4.5" fill="#e0e7ff" stroke="#334155" strokeWidth="0.9" />
          <g data-pet-pupil="right" transform={`translate(${eyeDx}, ${eyeDy})`}>
            <circle cx="54.5" cy="40.2" r="2.7" fill="#312e81" />
            <circle cx="55.5" cy="39.1" r="1.05" fill="#ffffff" />
            <circle cx="53.6" cy="41.2" r="0.5" fill="#38bdf8" />
          </g>
        </g>

        {/* Blush + Pink Nose + Mouth */}
        <ellipse cx="35.5" cy="44.8" rx="2.8" ry="1.6" fill="#f472b6" opacity="0.55" />
        <ellipse cx="60.5" cy="44.8" rx="2.8" ry="1.6" fill="#f472b6" opacity="0.55" />
        <path d="M 46.2 43.8 L 49.8 43.8 L 48 45.8 Z" fill="#ec4899" />
        <path d="M 45.2 47.4 Q 48 50, 50.8 47.4" fill="none" stroke="#334155" strokeWidth="1.3" strokeLinecap="round" />

        {/* Translucent Glass Space Helmet Bubble */}
        <circle cx="48" cy="39.5" r="21.5" fill={`url(#${helmetGrad})`} stroke="#7dd3fc" strokeWidth="1.9" />
        {/* Helmet Gloss Specular Arc */}
        <path
          d="M 33 28.5 C 36.5 23.5, 43 21.2, 49.5 21.5"
          fill="none"
          stroke="#ffffff"
          strokeWidth="2.6"
          strokeLinecap="round"
          opacity="0.82"
        />
        <circle cx="30.8" cy="33.5" r="1.6" fill="#ffffff" opacity="0.78" />

        {/* Front orbital star ring */}
        <path
          d="M 12 52 C 26 60, 70 50, 84 36"
          fill="none"
          stroke={`url(#${ringGrad})`}
          strokeWidth="2.3"
          strokeLinecap="round"
          opacity="0.9"
        />
        <FourPointStar cx={82} cy={36} r={3.8} fill="#fde047" className="qb-vpet-part qb-vpet-sparkle" />
      </g>

      {/* State-specific Foreground FX */}
      {animState === 'idle' ? (
        <g data-pet-state-fx="idle">
          <FourPointStar cx={15} cy={22} r={3.2} fill="#7dd3fc" className="qb-vpet-part qb-vpet-sparkle" />
        </g>
      ) : null}

      {animState === 'thinking' ? (
        <g data-pet-state-fx="thinking" className="qb-vpet-part qb-vpet-rise-1">
          <circle cx="79" cy="19" r="8.5" fill="#1e1b4b" stroke="#c084fc" strokeWidth="1.6" />
          <text x="79" y="22.8" textAnchor="middle" fill="#fde047" fontSize="11" fontWeight="700">
            ?
          </text>
        </g>
      ) : null}

      {animState === 'alert' ? (
        <g data-pet-state-fx="alert" className="qb-vpet-part qb-vpet-radar">
          <circle cx="77" cy="17" r="4.2" fill="#ef4444" stroke="#ffffff" strokeWidth="1.4" />
          <path d="M 71 11 A 9 9 0 0 1 83 11" fill="none" stroke="#f87171" strokeWidth="1.8" strokeLinecap="round" />
          <path d="M 68 8 A 13 13 0 0 1 86 8" fill="none" stroke="#fca5a5" strokeWidth="1.4" strokeLinecap="round" />
        </g>
      ) : null}

      {animState === 'celebrate' ? (
        <g data-pet-state-fx="celebrate">
          <path d="M 10 22 Q 20 14, 28 18" fill="none" stroke="#f472b6" strokeWidth="2.4" strokeLinecap="round" />
          <path d="M 70 15 Q 79 11, 86 19" fill="none" stroke="#38bdf8" strokeWidth="2.4" strokeLinecap="round" />
          <FourPointStar cx={16} cy={32} r={5} fill="#fde047" className="qb-vpet-part qb-vpet-sparkle" />
          <FourPointStar cx={82} cy={22} r={5.5} fill="#c084fc" className="qb-vpet-part qb-vpet-sparkle-delay" />
        </g>
      ) : null}
    </>
  )
}

function BabyDragonSvg({ uid, animState, px, py }: CharacterRenderProps) {
  const eyeDx = +(px * 2.5).toFixed(2)
  const eyeDy = +(py * 2.0).toFixed(2)
  const bodyGrad = `${uid}-dragon-body`
  const bellyGrad = `${uid}-dragon-belly`
  const wingGrad = `${uid}-dragon-wing`
  const fireGrad = `${uid}-dragon-fire`
  const fastWings = animState === 'busy' || animState === 'alert' || animState === 'celebrate'

  return (
    <>
      <defs>
        <radialGradient id={bodyGrad} cx="42%" cy="30%" r="72%">
          <stop offset="0%" stopColor="#34d399" />
          <stop offset="65%" stopColor="#10b981" />
          <stop offset="100%" stopColor="#047857" />
        </radialGradient>
        <linearGradient id={bellyGrad} x1="0%" y1="0%" x2="0%" y2="100%">
          <stop offset="0%" stopColor="#fef08a" />
          <stop offset="100%" stopColor="#f59e0b" />
        </linearGradient>
        <linearGradient id={wingGrad} x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor="#2dd4bf" />
          <stop offset="100%" stopColor="#0f766e" />
        </linearGradient>
        <linearGradient id={fireGrad} x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor="#fef08a" />
          <stop offset="50%" stopColor="#fb923c" />
          <stop offset="100%" stopColor="#ef4444" />
        </linearGradient>
      </defs>

      {/* Celebrate Golden Flame Halo */}
      {animState === 'celebrate' ? (
        <g data-pet-state-fx="celebrate" className="qb-vpet-part qb-vpet-spin-slow">
          <circle
            cx="48"
            cy="50"
            r="35"
            fill="none"
            stroke={`url(#${fireGrad})`}
            strokeWidth="2.8"
            strokeDasharray="12 8"
            strokeLinecap="round"
            opacity="0.9"
          />
        </g>
      ) : null}

      {/* Alert Fire Alarm Halo */}
      {animState === 'alert' ? (
        <circle
          data-pet-state-fx="alert"
          cx="48"
          cy="48"
          r="33"
          fill="#ef4444"
          opacity="0.16"
          className="qb-vpet-part qb-vpet-radar"
        />
      ) : null}

      <g className={cn('qb-vpet-part', bodyMotionClass(animState, true))}>
        <ellipse cx="48" cy="86" rx="16" ry="3.5" fill="#0f172a" opacity="0.22" />

        {/* Left & Right Flapping Wings */}
        <g
          className={cn('qb-vpet-part', fastWings ? 'qb-vpet-wing-left-fast' : 'qb-vpet-wing-left')}
          transform={animState === 'alert' ? 'rotate(18 32 54)' : undefined}
        >
          <path
            d="M 33 53 C 19 41, 10 42, 11 54 C 15 52, 18 55, 17 61 C 22 57, 26 59, 32 61 Z"
            fill={`url(#${wingGrad})`}
            stroke="#064e3b"
            strokeWidth="1.6"
            strokeLinejoin="round"
          />
        </g>
        <g
          className={cn('qb-vpet-part', fastWings ? 'qb-vpet-wing-right-fast' : 'qb-vpet-wing-right')}
          transform={animState === 'alert' ? 'rotate(-18 64 54)' : undefined}
        >
          <path
            d="M 63 53 C 77 41, 86 42, 85 54 C 81 52, 78 55, 79 61 C 74 57, 70 59, 64 61 Z"
            fill={`url(#${wingGrad})`}
            stroke="#064e3b"
            strokeWidth="1.6"
            strokeLinejoin="round"
          />
        </g>

        {/* Curly Dragon Tail */}
        <path
          d="M 60 72 C 74 75, 80 68, 77 60"
          fill="none"
          stroke="#059669"
          strokeWidth="5.2"
          strokeLinecap="round"
        />
        <path d="M 76 55 L 82 61 L 74 63 Z" fill="#f59e0b" stroke="#064e3b" strokeWidth="1.1" />

        {/* Plump Dragon Body */}
        <ellipse cx="48" cy="64" rx="17" ry="15.5" fill={`url(#${bodyGrad})`} stroke="#064e3b" strokeWidth="1.7" />
        {/* Golden Ribbed Belly */}
        <ellipse cx="48" cy="66.5" rx="10.5" ry="10.5" fill={`url(#${bellyGrad})`} />
        <path d="M 41 64 Q 48 66.5, 55 64" fill="none" stroke="#d97706" strokeWidth="1.2" opacity="0.7" />
        <path d="M 40.5 69 Q 48 71.5, 55.5 69" fill="none" stroke="#d97706" strokeWidth="1.2" opacity="0.7" />

        {/* Little Claws / Feet */}
        <ellipse cx="38" cy="78.5" rx="5.6" ry="3.8" fill="#10b981" stroke="#064e3b" strokeWidth="1.4" />
        <ellipse cx="58" cy="78.5" rx="5.6" ry="3.8" fill="#10b981" stroke="#064e3b" strokeWidth="1.4" />

        {/* Cute Curved Horns */}
        <path d="M 35 27 C 31 19, 34 14, 38 15 C 37 19, 38.5 22, 40 25 Z" fill="#fef3c7" stroke="#92400e" strokeWidth="1.3" />
        <path d="M 61 27 C 65 19, 62 14, 58 15 C 59 19, 57.5 22, 56 25 Z" fill="#fef3c7" stroke="#92400e" strokeWidth="1.3" />

        {/* Little Head Crest */}
        <path d="M 45.5 22 L 48 16 L 50.5 22 Z" fill="#fbbf24" stroke="#92400e" strokeWidth="1.1" />

        {/* Dragon Head */}
        <ellipse cx="48" cy="39" rx="19.5" ry="16.8" fill={`url(#${bodyGrad})`} stroke="#064e3b" strokeWidth="1.7" />

        {/* Luminous Amber Eyes with Gaze Tracking + Blink */}
        <g className={animState === 'celebrate' ? undefined : 'qb-vpet-part qb-vpet-blink'}>
          <ellipse cx="40" cy="38.5" rx="5" ry="5.4" fill="#fef9c3" stroke="#064e3b" strokeWidth="1.2" />
          <g data-pet-pupil="left" transform={`translate(${eyeDx}, ${eyeDy})`}>
            <circle cx="40" cy="38.5" r="3.1" fill="#064e3b" />
            <circle cx="41.1" cy="37.2" r="1.2" fill="#ffffff" />
            <circle cx="38.9" cy="39.8" r="0.55" fill="#fde047" />
          </g>

          <ellipse cx="56" cy="38.5" rx="5" ry="5.4" fill="#fef9c3" stroke="#064e3b" strokeWidth="1.2" />
          <g data-pet-pupil="right" transform={`translate(${eyeDx}, ${eyeDy})`}>
            <circle cx="56" cy="38.5" r="3.1" fill="#064e3b" />
            <circle cx="57.1" cy="37.2" r="1.2" fill="#ffffff" />
            <circle cx="54.9" cy="39.8" r="0.55" fill="#fde047" />
          </g>
        </g>

        {/* Snout, Nostrils & Smile */}
        <circle cx="45.2" cy="44.2" r="1.1" fill="#064e3b" />
        <circle cx="50.8" cy="44.2" r="1.1" fill="#064e3b" />
        <ellipse cx="33.5" cy="44.5" rx="2.9" ry="1.6" fill="#fb7185" opacity="0.48" />
        <ellipse cx="62.5" cy="44.5" rx="2.9" ry="1.6" fill="#fb7185" opacity="0.48" />
        <path d="M 43.5 47.4 Q 48 51, 52.5 47.4" fill="none" stroke="#064e3b" strokeWidth="1.5" strokeLinecap="round" />

        {/* Busy fire spark puff */}
        {animState === 'busy' ? (
          <g data-pet-state-fx="busy" className="qb-vpet-part qb-vpet-flame">
            <path d="M 55 47 C 66 42, 74 44, 79 49 C 72 52, 64 53, 55 50 Z" fill={`url(#${fireGrad})`} />
            <circle cx="83" cy="45" r="2" fill="#fde047" />
            <circle cx="81" cy="53" r="1.5" fill="#fb923c" />
          </g>
        ) : null}
      </g>

      {/* State Foreground FX */}
      {animState === 'idle' ? (
        <g data-pet-state-fx="idle">
          <circle cx="72" cy="24" r="1.8" fill="#6ee7b7" opacity="0.8" className="qb-vpet-part qb-vpet-sparkle" />
        </g>
      ) : null}

      {animState === 'thinking' ? (
        <g data-pet-state-fx="thinking">
          <circle cx="63" cy="32" r="2.6" fill="#e2e8f0" opacity="0.85" className="qb-vpet-part qb-vpet-rise-1" />
          <circle cx="69" cy="25" r="3.6" fill="#f1f5f9" opacity="0.8" className="qb-vpet-part qb-vpet-rise-2" />
          <circle cx="75" cy="17" r="4.6" fill="#ffffff" opacity="0.75" className="qb-vpet-part qb-vpet-rise-3" />
        </g>
      ) : null}

      {animState === 'alert' ? (
        <g className="qb-vpet-part qb-vpet-radar">
          <path d="M 79 8 L 87 22 L 71 22 Z" fill="#ef4444" stroke="#fef08a" strokeWidth="1.5" strokeLinejoin="round" />
          <rect x="78" y="13" width="2" height="4.8" rx="1" fill="#ffffff" />
          <circle cx="79" cy="19.8" r="1.1" fill="#ffffff" />
        </g>
      ) : null}

      {animState === 'celebrate' ? (
        <g>
          <FourPointStar cx={17} cy={20} r={5.5} fill="#fde047" className="qb-vpet-part qb-vpet-sparkle" />
          <FourPointStar cx={80} cy={18} r={5} fill="#fb923c" className="qb-vpet-part qb-vpet-sparkle-delay" />
        </g>
      ) : null}
    </>
  )
}

function PixelPenguinSvg({ animState, px, py }: CharacterRenderProps) {
  // Smooth crisp-edged pixel offset inside the 8x8 pixel lenses
  const eyeDx = +(px * 2.2).toFixed(2)
  const eyeDy = +(py * 1.8).toFixed(2)

  return (
    <>
      <g shapeRendering="crispEdges" className={cn('qb-vpet-part', bodyMotionClass(animState))}>
        {/* Ground shadow */}
        <rect x="28" y="84" width="40" height="4" fill="#0f172a" opacity="0.28" />

        {/* Orange pixel webbed feet */}
        <rect x="32" y="80" width="12" height="4" fill="#f97316" />
        <rect x="52" y="80" width="12" height="4" fill="#f97316" />

        {/* Penguin outer dark-navy 8-bit silhouette */}
        <rect x="32" y="16" width="32" height="4" fill="#0f172a" />
        <rect x="28" y="20" width="40" height="8" fill="#1e293b" />
        <rect x="24" y="28" width="48" height="44" fill="#1e293b" />
        <rect x="28" y="72" width="40" height="8" fill="#1e293b" />
        {/* Crisp top highlight pixels */}
        <rect x="36" y="20" width="24" height="4" fill="#334155" />

        {/* White penguin face mask & belly */}
        <rect x="32" y="28" width="32" height="20" fill="#f8fafc" />
        <rect x="32" y="52" width="32" height="24" fill="#f8fafc" />
        <rect x="36" y="76" width="24" height="4" fill="#e2e8f0" />

        {/* Coder Pixel Glasses Frames (cyan-blue) */}
        <rect x="28" y="32" width="16" height="12" fill="#0284c7" />
        <rect x="52" y="32" width="16" height="12" fill="#0284c7" />
        <rect x="44" y="36" width="8" height="4" fill="#0284c7" />
        {/* Lenses */}
        <rect x="30" y="34" width="12" height="8" fill="#e0f2fe" />
        <rect x="54" y="34" width="12" height="8" fill="#e0f2fe" />

        {/* Gaze-tracked 8-bit pupils inside lenses */}
        <g className={animState === 'celebrate' ? undefined : 'qb-vpet-part qb-vpet-blink'}>
          <g data-pet-pupil="left" transform={`translate(${eyeDx}, ${eyeDy})`}>
            <rect x="34" y="36" width="4" height="4" fill="#0f172a" />
            <rect x="36" y="36" width="2" height="2" fill="#ffffff" />
          </g>
          <g data-pet-pupil="right" transform={`translate(${eyeDx}, ${eyeDy})`}>
            <rect x="58" y="36" width="4" height="4" fill="#0f172a" />
            <rect x="60" y="36" width="2" height="2" fill="#ffffff" />
          </g>
        </g>

        {/* Thinking glasses glint */}
        {animState === 'thinking' ? (
          <g className="qb-vpet-part qb-vpet-glint">
            <rect x="32" y="34" width="3" height="8" fill="#ffffff" opacity="0.85" />
            <rect x="56" y="34" width="3" height="8" fill="#ffffff" opacity="0.85" />
          </g>
        ) : null}

        {/* Pixel Beak & Cheeks */}
        <rect x="44" y="44" width="8" height="4" fill="#f97316" />
        <rect x="46" y="48" width="4" height="4" fill="#ea580c" />
        <rect x="28" y="44" width="4" height="4" fill="#fda4af" />
        <rect x="64" y="44" width="4" height="4" fill="#fda4af" />

        {/* Flippers + Props by State */}
        {animState === 'busy' ? (
          <g data-pet-state-fx="busy">
            {/* Rapid typing flippers */}
            <rect x="20" y="54" width="8" height="14" fill="#0f172a" className="qb-vpet-part qb-vpet-type-left" />
            <rect x="68" y="54" width="8" height="14" fill="#0f172a" className="qb-vpet-part qb-vpet-type-right" />
            {/* Mini 8-bit keyboard */}
            <rect x="24" y="68" width="48" height="8" fill="#334155" />
            <rect x="28" y="70" width="4" height="2" fill="#38bdf8" />
            <rect x="34" y="70" width="4" height="2" fill="#4ade80" />
            <rect x="40" y="70" width="16" height="2" fill="#e2e8f0" />
            <rect x="58" y="70" width="4" height="2" fill="#38bdf8" />
            <rect x="64" y="70" width="4" height="2" fill="#facc15" />
            {/* Code bits flying */}
            <rect x="14" y="36" width="4" height="4" fill="#4ade80" className="qb-vpet-part qb-vpet-rise-1" />
            <rect x="78" y="32" width="4" height="4" fill="#38bdf8" className="qb-vpet-part qb-vpet-rise-2" />
            <rect x="74" y="20" width="4" height="4" fill="#c084fc" className="qb-vpet-part qb-vpet-rise-3" />
          </g>
        ) : (
          <g>
            {/* Left flipper */}
            <rect
              x="20"
              y={animState === 'celebrate' ? '44' : '52'}
              width="6"
              height="16"
              fill="#0f172a"
            />
            {/* Right flipper + Coffee Mug */}
            <g transform={animState === 'celebrate' ? 'translate(0, -10)' : animState === 'alert' ? 'translate(2, -5)' : undefined}>
              <rect x="70" y="52" width="6" height="14" fill="#0f172a" />
              {/* Coffee Mug */}
              <rect x="72" y="54" width="12" height="12" fill="#fb7185" />
              <rect x="74" y="54" width="8" height="3" fill="#78350f" />
              <rect x="84" y="56" width="4" height="8" fill="#f43f5e" />
              <rect x="84" y="58" width="2" height="4" fill="transparent" />
              <rect x="76" y="58" width="4" height="4" fill="#fff1f2" />
            </g>
          </g>
        )}
      </g>

      {/* State Pixel FX */}
      {animState === 'idle' ? (
        <g shapeRendering="crispEdges" data-pet-state-fx="idle">
          <rect x="74" y="46" width="4" height="4" fill="#e2e8f0" className="qb-vpet-part qb-vpet-rise-1" />
          <rect x="78" y="40" width="4" height="4" fill="#ffffff" className="qb-vpet-part qb-vpet-rise-2" />
          <rect x="74" y="34" width="4" height="4" fill="#cbd5e1" className="qb-vpet-part qb-vpet-rise-3" />
        </g>
      ) : null}

      {animState === 'thinking' ? (
        <g shapeRendering="crispEdges" data-pet-state-fx="thinking">
          <rect x="68" y="16" width="4" height="4" fill="#38bdf8" className="qb-vpet-part qb-vpet-rise-1" />
          <rect x="74" y="12" width="4" height="4" fill="#7dd3fc" className="qb-vpet-part qb-vpet-rise-2" />
          <rect x="80" y="8" width="4" height="4" fill="#e0f2fe" className="qb-vpet-part qb-vpet-rise-3" />
        </g>
      ) : null}

      {animState === 'alert' ? (
        <g shapeRendering="crispEdges" data-pet-state-fx="alert" className="qb-vpet-part qb-vpet-radar">
          <rect x="76" y="8" width="8" height="16" fill="#ef4444" />
          <rect x="78" y="10" width="4" height="8" fill="#ffffff" />
          <rect x="78" y="20" width="4" height="2" fill="#ffffff" />
        </g>
      ) : null}

      {animState === 'celebrate' ? (
        <g shapeRendering="crispEdges" data-pet-state-fx="celebrate">
          <rect x="14" y="16" width="5" height="5" fill="#fde047" className="qb-vpet-part qb-vpet-sparkle" />
          <rect x="78" y="14" width="5" height="5" fill="#4ade80" className="qb-vpet-part qb-vpet-sparkle-delay" />
          <rect x="16" y="34" width="4" height="4" fill="#fb7185" className="qb-vpet-part qb-vpet-sparkle-delay" />
          <rect x="82" y="28" width="4" height="4" fill="#38bdf8" className="qb-vpet-part qb-vpet-sparkle" />
        </g>
      ) : null}
    </>
  )
}

function PhantomSpiritSvg({ uid, animState, px, py }: CharacterRenderProps) {
  const eyeDx = +(px * 2.7).toFixed(2)
  const eyeDy = +(py * 2.2).toFixed(2)
  const bodyGrad = `${uid}-spirit-body`
  const glowGrad = `${uid}-spirit-glow`

  return (
    <>
      <defs>
        <linearGradient id={bodyGrad} x1="15%" y1="5%" x2="85%" y2="95%">
          <stop offset="0%" stopColor="#e879f9" stopOpacity="0.96" />
          <stop offset="52%" stopColor="#818cf8" stopOpacity="0.93" />
          <stop offset="100%" stopColor="#22d3ee" stopOpacity="0.88" />
        </linearGradient>
        <radialGradient id={glowGrad} cx="50%" cy="46%" r="54%">
          <stop offset="0%" stopColor={animState === 'alert' ? '#fb923c' : '#a855f7'} stopOpacity="0.45" />
          <stop offset="100%" stopColor={animState === 'alert' ? '#f97316' : '#22d3ee'} stopOpacity="0" />
        </radialGradient>
      </defs>

      {/* Ethereal Outer Glow */}
      <circle cx="48" cy="48" r="38" fill={`url(#${glowGrad})`} />

      {/* Busy Neon Charge Ripples */}
      {animState === 'busy' ? (
        <g data-pet-state-fx="busy">
          <circle
            cx="48"
            cy="49"
            r="26"
            fill="none"
            stroke="#22d3ee"
            strokeWidth="2.4"
            className="qb-vpet-part qb-vpet-ripple"
          />
          <circle
            cx="48"
            cy="49"
            r="26"
            fill="none"
            stroke="#e879f9"
            strokeWidth="2.2"
            className="qb-vpet-part qb-vpet-ripple-delay"
          />
        </g>
      ) : null}

      <g className={cn('qb-vpet-part', bodyMotionClass(animState, true))}>
        {/* Soft spirit hover shadow */}
        <ellipse cx="48" cy="86" rx="14" ry="3.2" fill="#312e81" opacity="0.22" />

        {/* Spirit Head + Flowing Wavy Tail */}
        <g className="qb-vpet-part qb-vpet-tail-wave">
          <path
            d="M 24 47 C 24 26, 34 17, 48 17 C 62 17, 72 26, 72 47 L 72 72 C 68 78, 63 72, 58 77 C 53 82, 48 74, 43 79 C 38 82, 33 73, 28 77 C 25 79, 24 75, 24 71 Z"
            fill={`url(#${bodyGrad})`}
            stroke="#f5f3ff"
            strokeWidth="1.8"
            strokeLinejoin="round"
          />
        </g>

        {/* Inner glossy translucent top highlight */}
        <path
          d="M 33 27 C 37 22, 44 20.5, 51 21"
          fill="none"
          stroke="#ffffff"
          strokeWidth="2.8"
          strokeLinecap="round"
          opacity="0.65"
        />

        {/* Tiny floating spirit hands */}
        <ellipse cx="22.5" cy="54" rx="4.2" ry="3" transform="rotate(-22 22.5 54)" fill="#c084fc" stroke="#f5f3ff" strokeWidth="1.2" />
        <ellipse cx="73.5" cy="54" rx="4.2" ry="3" transform="rotate(22 73.5 54)" fill="#67e8f9" stroke="#f5f3ff" strokeWidth="1.2" />

        {/* Luminous Eyes with Gaze Tracking + Blink */}
        <g className={animState === 'celebrate' ? undefined : 'qb-vpet-part qb-vpet-blink'}>
          <ellipse cx="39" cy="44" rx="5.2" ry="5.8" fill="#ffffff" opacity="0.96" />
          <g data-pet-pupil="left" transform={`translate(${eyeDx}, ${eyeDy})`}>
            {animState === 'celebrate' ? (
              <FourPointStar cx={39} cy={44} r={3.8} fill="#4c1d95" />
            ) : (
              <>
                <circle cx="39" cy="44" r="3.2" fill="#1e1b4b" />
                <circle cx="40.2" cy="42.6" r="1.25" fill="#ffffff" />
                <circle cx="38" cy="45.3" r="0.6" fill="#67e8f9" />
              </>
            )}
          </g>

          <ellipse cx="57" cy="44" rx="5.2" ry="5.8" fill="#ffffff" opacity="0.96" />
          <g data-pet-pupil="right" transform={`translate(${eyeDx}, ${eyeDy})`}>
            {animState === 'celebrate' ? (
              <FourPointStar cx={57} cy={44} r={3.8} fill="#4c1d95" />
            ) : (
              <>
                <circle cx="57" cy="44" r="3.2" fill="#1e1b4b" />
                <circle cx="58.2" cy="42.6" r="1.25" fill="#ffffff" />
                <circle cx="56" cy="45.3" r="0.6" fill="#67e8f9" />
              </>
            )}
          </g>
        </g>

        {/* Rosy Blush & Cute Mouth */}
        <ellipse cx="32" cy="50.5" rx="3.4" ry="2" fill="#f472b6" opacity="0.62" />
        <ellipse cx="64" cy="50.5" rx="3.4" ry="2" fill="#f472b6" opacity="0.62" />
        {animState === 'alert' ? (
          <ellipse cx="48" cy="53" rx="2.6" ry="3.2" fill="#1e1b4b" />
        ) : (
          <path d="M 44.5 52 Q 48 55.6, 51.5 52" fill="none" stroke="#1e1b4b" strokeWidth="1.7" strokeLinecap="round" />
        )}
      </g>

      {/* State Foreground FX */}
      {animState === 'idle' ? (
        <g data-pet-state-fx="idle">
          <circle cx="19" cy="28" r="2.2" fill="#67e8f9" className="qb-vpet-part qb-vpet-sparkle" />
          <circle cx="78" cy="30" r="1.8" fill="#f0abfc" className="qb-vpet-part qb-vpet-sparkle-delay" />
        </g>
      ) : null}

      {animState === 'thinking' ? (
        <g data-pet-state-fx="thinking">
          <circle cx="24" cy="18" r="3" fill="#67e8f9" stroke="#ffffff" strokeWidth="0.9" className="qb-vpet-part qb-vpet-rise-1" />
          <circle cx="48" cy="10" r="3.4" fill="#c084fc" stroke="#ffffff" strokeWidth="0.9" className="qb-vpet-part qb-vpet-rise-2" />
          <circle cx="72" cy="18" r="3" fill="#a5f3fc" stroke="#ffffff" strokeWidth="0.9" className="qb-vpet-part qb-vpet-rise-3" />
        </g>
      ) : null}

      {animState === 'alert' ? (
        <g data-pet-state-fx="alert" className="qb-vpet-part qb-vpet-radar">
          <circle cx="78" cy="18" r="8.5" fill="#f97316" stroke="#fef08a" strokeWidth="1.6" />
          <rect x="76.7" y="12.5" width="2.6" height="6.4" rx="1.3" fill="#ffffff" />
          <circle cx="78" cy="21.8" r="1.5" fill="#ffffff" />
        </g>
      ) : null}

      {animState === 'celebrate' ? (
        <g data-pet-state-fx="celebrate">
          <FourPointStar cx={18} cy={22} r={5.5} fill="#fde047" className="qb-vpet-part qb-vpet-sparkle" />
          <FourPointStar cx={80} cy={18} r={6} fill="#67e8f9" className="qb-vpet-part qb-vpet-sparkle-delay" />
          <FourPointStar cx={78} cy={66} r={4.2} fill="#f0abfc" className="qb-vpet-part qb-vpet-sparkle" />
        </g>
      ) : null}
    </>
  )
}

/**
 * High-clarity animated vector SVG desktop pet renderer (5 distinct characters × 5 states).
 * Both pupils + catchlights respond in real time to normalized `(pupilX, pupilY)` in `[-1, 1]`.
 */
export function VectorPetSprite({
  style,
  state,
  pupilX = 0,
  pupilY = 0,
  className
}: VectorPetSpriteProps) {
  const rawId = useId()
  const uid = rawId.replace(/[^a-zA-Z0-9_-]/g, '')
  const animState = petGifState(state)
  const isUnknown = state === 'unknown'
  const px = clampUnit(pupilX)
  const py = clampUnit(pupilY)
  const styleInfo = petStyleMeta(style)
  const stateInfo = petStateMeta(state)

  return (
    <svg
      viewBox="0 0 96 96"
      role="img"
      aria-label={`${styleInfo.name} - ${stateInfo.label}`}
      data-vector-pet={style}
      data-pet-state={state}
      data-pupil-x={px.toFixed(3)}
      data-pupil-y={py.toFixed(3)}
      className={cn(
        'qb-vpet-svg h-full w-full select-none transition-opacity',
        isUnknown && 'opacity-65 grayscale-[45%]',
        className
      )}
    >
      {style === 'kungfu-panda' ? (
        <KungfuPandaSvg uid={uid} animState={animState} px={px} py={py} />
      ) : style === 'astro-bunny' ? (
        <AstroBunnySvg uid={uid} animState={animState} px={px} py={py} />
      ) : style === 'baby-dragon' ? (
        <BabyDragonSvg uid={uid} animState={animState} px={px} py={py} />
      ) : style === 'pixel-penguin' ? (
        <PixelPenguinSvg uid={uid} animState={animState} px={px} py={py} />
      ) : (
        <PhantomSpiritSvg uid={uid} animState={animState} px={px} py={py} />
      )}
    </svg>
  )
}
