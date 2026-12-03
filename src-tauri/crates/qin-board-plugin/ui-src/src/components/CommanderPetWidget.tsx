import { Sparkles, X } from 'lucide-react'
import React, { useState } from 'react'
import {
  petGifUrl,
  petStateMeta,
  petStyleMeta,
  type PetState,
  type PetStyleId
} from '@qb/core/pet'
import { cn } from '@qb/core/utils'

export interface CommanderPetWidgetProps {
  style: PetStyleId
  state: PetState
  bubble?: string | null
  urgent?: boolean
  showBubble?: boolean
  /**
   * `floating`: standalone transparent host window (`?view=pet`).
   * `docked`: compact in-plugin corner companion when host floating window is not yet active.
   */
  mode?: 'floating' | 'docked'
  onActivate?: () => void
  onDismissBubble?: () => void
  onClose?: () => void
}

/**
 * Hub Commander exclusive desktop pet renderer.
 * - Renders the transparent looping GIF for the active style + state.
 * - Displays crisp P0 / completion speech bubbles above the pet.
 * - In standalone `floating` mode, dynamically notifies `se.window.setIgnoreCursorEvents`
 *   when the pointer enters/leaves the pet or bubble hitbox so transparent margins click through.
 */
export function CommanderPetWidget({
  style,
  state,
  bubble,
  urgent = false,
  showBubble = true,
  mode = 'floating',
  onActivate,
  onDismissBubble,
  onClose
}: CommanderPetWidgetProps) {
  const [hovered, setHovered] = useState(false)
  const styleInfo = petStyleMeta(style)
  const stateInfo = petStateMeta(state)
  const visibleBubble = showBubble && bubble && (urgent || state === 'celebrate' || hovered)

  const setHitboxInteractive = (interactive: boolean) => {
    setHovered(interactive)
    if (mode !== 'floating') return
    const setter = window.se?.window?.setIgnoreCursorEvents
    if (typeof setter === 'function') {
      void setter(!interactive).catch(() => {})
    }
  }

  return (
    <div
      className={cn(
        'pointer-events-none relative flex select-none flex-col items-center justify-end',
        mode === 'floating' ? 'h-full w-full p-2' : 'fixed bottom-4 right-4 z-30'
      )}
    >
      {visibleBubble ? (
        <div
          onMouseEnter={() => setHitboxInteractive(true)}
          onMouseLeave={() => setHitboxInteractive(false)}
          onClick={onActivate}
          role="button"
          tabIndex={0}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault()
              onActivate?.()
            }
          }}
          className={cn(
            'pointer-events-auto mb-1.5 flex max-w-[220px] cursor-pointer items-start gap-1.5 rounded-2xl border px-2.5 py-1.5 text-[11.5px] leading-snug shadow-xl backdrop-blur-md transition-transform hover:scale-[1.02]',
            urgent
              ? 'border-[color-mix(in_srgb,var(--qb-wait)_65%,transparent)] bg-[color-mix(in_srgb,var(--qb-wait)_18%,var(--qb-elevated))] text-foreground'
              : 'border-border/80 bg-popover/95 text-foreground'
          )}
        >
          {urgent ? <Sparkles className="mt-0.5 size-3.5 shrink-0 text-[var(--qb-wait)]" /> : null}
          <span className="min-w-0 flex-1 break-words">{bubble}</span>
          {onDismissBubble ? (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation()
                onDismissBubble()
              }}
              className="mt-0.5 inline-flex size-4 shrink-0 items-center justify-center rounded-full text-muted-foreground hover:bg-secondary hover:text-foreground"
              aria-label="关闭气泡"
            >
              <X className="size-2.5" />
            </button>
          ) : null}
        </div>
      ) : null}

      <div
        onMouseEnter={() => setHitboxInteractive(true)}
        onMouseLeave={() => setHitboxInteractive(false)}
        className="pointer-events-auto group relative flex flex-col items-center"
      >
        {mode === 'docked' && onClose ? (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation()
              onClose()
            }}
            className="absolute -right-1 -top-1 z-10 inline-flex size-5 items-center justify-center rounded-full border border-border bg-popover/90 text-muted-foreground opacity-0 shadow transition-opacity group-hover:opacity-100 hover:text-foreground focus-visible:opacity-100"
            title="隐藏桌宠"
            aria-label="隐藏桌宠"
          >
            <X className="size-3" />
          </button>
        ) : null}

        <button
          type="button"
          onClick={onActivate}
          title={`${styleInfo.name} · ${stateInfo.label}（点击打开主总控）`}
          aria-label={`主总控桌宠：${styleInfo.name}，当前状态：${stateInfo.label}，点击打开主总控`}
          className="relative flex size-[96px] items-center justify-center rounded-2xl bg-transparent transition-transform hover:scale-105 active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary sm:size-[108px]"
        >
          <img
            src={petGifUrl(style, state)}
            alt={`${styleInfo.name} - ${stateInfo.label}`}
            draggable={false}
            className="h-full w-full object-contain drop-shadow-[0_6px_12px_rgba(0,0,0,0.35)]"
            style={styleInfo.pixelated ? { imageRendering: 'pixelated' } : undefined}
          />
          {urgent ? (
            <span
              className="absolute right-1.5 top-1.5 flex size-2.5 rounded-full bg-[var(--qb-wait)] ring-2 ring-background animate-ping"
              aria-hidden="true"
            />
          ) : null}
        </button>
      </div>
    </div>
  )
}
