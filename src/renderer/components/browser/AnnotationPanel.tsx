import {
  Check,
  Code2,
  Copy,
  Crosshair,
  FileDown,
  MoreHorizontal,
  Square,
  StickyNote,
  Trash2,
  X
} from 'lucide-react'
import type React from 'react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { SendToAgentMenu } from '@/components/workspace/SendToAgentMenu'
import {
  exportAnnotationsToAfsJson,
  exportAnnotationsToJson,
  exportAnnotationsToMarkdown
} from '@/lib/annotation-export'
import { clipboardApi } from '@/lib/clipboard-api'
import { cn } from '@/lib/utils'
import {
  type Annotation,
  type ElementGeometry,
  type Intent,
  normalizeUrl,
  type Severity,
  useAnnotationStore
} from '@/stores/annotation-store'
import type { AnnotationSubMode } from '@/stores/browser-session-store'
import {
  buildAgentPromptFromAnnotations,
  clearElementGrabMetadata,
  getElementGrabMetadata
} from './element-grab-script'

interface AnnotationPanelProps {
  url: string
  annotationSubMode: AnnotationSubMode
  annotationOverlayAvailable: boolean
  /** True only when the element-grab guest bridge is actively connected for this tab. */
  elementGrabConnected?: boolean
  onExitAnnotationMode: () => void
  onChangeAnnotationSubMode: (mode: AnnotationSubMode) => void
  onAddNote: () => void
  onExport: () => void
}

const intentOptions: Intent[] = ['fix', 'change', 'question', 'approve']
const severityOptions: Severity[] = ['blocking', 'important', 'suggestion']

const INTENT_LABEL_KEYS = {
  fix: 'annotation.intent.fix',
  change: 'annotation.intent.change',
  question: 'annotation.intent.question',
  approve: 'annotation.intent.approve'
} as const satisfies Record<Intent, string>

const SEVERITY_LABEL_KEYS = {
  blocking: 'annotation.severity.blocking',
  important: 'annotation.severity.important',
  suggestion: 'annotation.severity.suggestion'
} as const satisfies Record<Severity, string>

const SELECTOR_CONFIDENCE_KEYS = {
  'unique-id': 'annotation.selectorConfidence.unique-id',
  'unique-class': 'annotation.selectorConfidence.unique-class',
  fallback: 'annotation.selectorConfidence.fallback'
} as const satisfies Record<ElementGeometry['selectorConfidence'], string>

// Semantic design tokens (P0-7): monochrome-quiet & Velvet Plum harmonious.
const severityColorClass: Record<Severity, string> = {
  blocking: 'bg-destructive',
  important: 'bg-warning',
  suggestion: 'bg-primary'
}

const intentBadgeClass: Record<Intent, string> = {
  fix: 'bg-destructive/15 text-destructive border-destructive/30',
  change: 'bg-warning/15 text-warning border-warning/30',
  question: 'bg-primary/15 text-primary border-primary/30',
  approve: 'bg-success/15 text-success border-success/30'
}

const selectorConfidenceClass: Record<ElementGeometry['selectorConfidence'], string> = {
  'unique-id': 'bg-success/15 text-success border-success/30',
  'unique-class': 'bg-warning/15 text-warning border-warning/30',
  fallback: 'bg-secondary text-secondary-foreground border-border'
}

function truncateForDisplay(value: string, maxLength: number): string {
  if (value.length <= maxLength) return value
  return `${value.slice(0, Math.max(0, maxLength - 1))}…`
}

function AnnotationElementDetails({
  annotationId,
  geometry
}: {
  annotationId: string
  geometry: ElementGeometry
}): React.JSX.Element {
  const { t } = useTranslation('browser')
  const selectorPreview = truncateForDisplay(geometry.selector, 60)
  const textPreview = truncateForDisplay(geometry.textContent, 80) || t('annotation.noText')
  const grabMeta = getElementGrabMetadata(annotationId)

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-1.5">
        <Badge variant="outline" className="font-mono text-3xs px-1.5 py-0">
          {`<${geometry.tagName}>`}
        </Badge>
        {grabMeta?.reactFiber && (
          <Badge
            variant="outline"
            className="font-mono text-3xs px-1.5 py-0 bg-primary/10 text-primary border-primary/30"
          >
            {`<${grabMeta.reactFiber.componentName} />`}
          </Badge>
        )}
        <Badge
          className={cn('text-3xs border', selectorConfidenceClass[geometry.selectorConfidence])}
        >
          {t(SELECTOR_CONFIDENCE_KEYS[geometry.selectorConfidence])}
        </Badge>
      </div>

      {grabMeta?.reactFiber?.sourcePath && (
        <div className="text-3xs text-muted-foreground font-mono truncate">
          {grabMeta.reactFiber.sourcePath}
          {grabMeta.reactFiber.lineNumber !== null ? `:${grabMeta.reactFiber.lineNumber}` : ''}
        </div>
      )}

      {(grabMeta?.ariaRole || grabMeta?.ariaLabel) && (
        <div className="text-3xs text-muted-foreground font-mono truncate">
          {[
            grabMeta.ariaRole ? `role="${grabMeta.ariaRole}"` : null,
            grabMeta.ariaLabel ? `aria-label="${grabMeta.ariaLabel}"` : null
          ]
            .filter(Boolean)
            .join(' · ')}
        </div>
      )}

      <Tooltip>
        <TooltipTrigger asChild>
          <div className="text-2xs text-muted-foreground font-mono break-all cursor-default">
            {selectorPreview}
          </div>
        </TooltipTrigger>
        <TooltipContent side="top" className="max-w-md break-all text-xs font-mono">
          {geometry.selector}
        </TooltipContent>
      </Tooltip>

      <Tooltip>
        <TooltipTrigger asChild>
          <div className="text-2xs text-muted-foreground cursor-default whitespace-pre-wrap break-words">
            {textPreview}
          </div>
        </TooltipTrigger>
        <TooltipContent side="top" className="max-w-md whitespace-pre-wrap break-words text-xs">
          {geometry.textContent || t('annotation.noText')}
        </TooltipContent>
      </Tooltip>

      {grabMeta?.screenshotDataUrl && (
        <div className="overflow-hidden rounded border border-border/70 bg-muted/30">
          <img
            src={grabMeta.screenshotDataUrl}
            alt={geometry.selector}
            className="max-h-24 w-full object-contain"
          />
        </div>
      )}
    </div>
  )
}

function AnnotationItem({
  annotation,
  isSelected,
  onSelect,
  onUpdate,
  onDelete
}: {
  annotation: Annotation
  isSelected: boolean
  onSelect: () => void
  onUpdate: (
    id: string,
    updates: Partial<Pick<Annotation, 'intent' | 'severity' | 'description'>>
  ) => void
  onDelete: (id: string) => void
}): React.JSX.Element {
  const { t } = useTranslation('browser')
  const [isEditing, setIsEditing] = useState(false)
  const [draftDescription, setDraftDescription] = useState(annotation.description)
  const cardRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (isSelected && cardRef.current) {
      cardRef.current.scrollIntoView({ behavior: 'smooth', block: 'center' })
    }
  }, [isSelected])

  const handleSave = () => {
    onUpdate(annotation.id, { description: draftDescription })
    setIsEditing(false)
  }

  return (
    <div
      ref={cardRef}
      onClick={onSelect}
      className={cn(
        'rounded-md border border-border bg-card p-3 space-y-2 cursor-pointer',
        'motion-safe:transition-all motion-safe:duration-200',
        'hover:border-primary/50 hover:shadow-sm',
        isSelected && 'ring-2 ring-primary border-primary shadow-md shadow-primary/10'
      )}
    >
      <div className="flex items-center gap-2">
        <span
          data-intent={annotation.intent}
          className={cn(
            'inline-flex items-center rounded-full border px-2 py-0.5 text-3xs font-semibold',
            intentBadgeClass[annotation.intent]
          )}
        >
          {t(INTENT_LABEL_KEYS[annotation.intent])}
        </span>
        <div
          className={cn('h-2 w-2 rounded-full', severityColorClass[annotation.severity])}
          title={t(SEVERITY_LABEL_KEYS[annotation.severity])}
        />
        <span className="text-3xs text-muted-foreground">
          {t(SEVERITY_LABEL_KEYS[annotation.severity])}
        </span>
        <div className="flex-1" />
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation()
            onDelete(annotation.id)
          }}
          className="p-1 rounded hover:bg-destructive/10 text-muted-foreground hover:text-destructive transition-colors"
          title={t('annotation.delete')}
        >
          <Trash2 size={12} />
        </button>
      </div>

      {annotation.type === 'region' && annotation.geometry.type === 'rect' && (
        <div className="text-2xs text-muted-foreground font-mono">
          rect(
          {Math.round(annotation.geometry.x)}, {Math.round(annotation.geometry.y)},{' '}
          {Math.round(annotation.geometry.width)}, {Math.round(annotation.geometry.height)})
        </div>
      )}

      {annotation.type === 'element' && annotation.geometry.type === 'element' && (
        <AnnotationElementDetails annotationId={annotation.id} geometry={annotation.geometry} />
      )}

      {isEditing ? (
        <div className="space-y-2">
          <Textarea
            value={draftDescription}
            onChange={(e) => setDraftDescription(e.target.value)}
            placeholder={t('annotation.descriptionPlaceholder')}
            className="min-h-[60px] text-xs"
          />
          <div className="flex justify-end gap-1">
            <Button
              size="sm"
              variant="ghost"
              className="h-7 text-xs"
              onClick={() => {
                setDraftDescription(annotation.description)
                setIsEditing(false)
              }}
            >
              {t('annotation.cancel')}
            </Button>
            <Button size="sm" className="h-7 text-xs" onClick={handleSave}>
              {t('annotation.save')}
            </Button>
          </div>
        </div>
      ) : (
        <div
          onClick={(e) => {
            e.stopPropagation()
            setDraftDescription(annotation.description)
            setIsEditing(true)
          }}
          className="text-xs text-foreground cursor-text min-h-[1.5em] hover:bg-secondary/50 rounded px-1 -mx-1 transition-colors"
        >
          {annotation.description || (
            <span className="text-muted-foreground italic">{t('annotation.descriptionEmpty')}</span>
          )}
        </div>
      )}

      <div className="flex gap-2">
        <Select
          value={annotation.intent}
          onValueChange={(v) => onUpdate(annotation.id, { intent: v as Intent })}
        >
          <SelectTrigger className="h-7 text-xs w-[110px]">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {intentOptions.map((opt) => (
              <SelectItem key={opt} value={opt} className="text-xs">
                {t(INTENT_LABEL_KEYS[opt])}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        <Select
          value={annotation.severity}
          onValueChange={(v) => onUpdate(annotation.id, { severity: v as Severity })}
        >
          <SelectTrigger className="h-7 text-xs w-[110px]">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {severityOptions.map((opt) => (
              <SelectItem key={opt} value={opt} className="text-xs">
                {t(SEVERITY_LABEL_KEYS[opt])}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
    </div>
  )
}

export function AnnotationPanel({
  url,
  annotationSubMode,
  annotationOverlayAvailable,
  elementGrabConnected = false,
  onExitAnnotationMode,
  onChangeAnnotationSubMode,
  onAddNote,
  onExport
}: AnnotationPanelProps): React.JSX.Element {
  const { t } = useTranslation('browser')
  const annotations = useAnnotationStore((state) => state.getAnnotationsForUrl(url))
  const removeAnnotation = useAnnotationStore((state) => state.removeAnnotation)
  const updateAnnotation = useAnnotationStore((state) => state.updateAnnotation)
  const setSelectedAnnotationId = useAnnotationStore((state) => state.setSelectedAnnotationId)
  const selectedAnnotationId = useAnnotationStore(
    (state) => state.selectedAnnotationIdByUrl.get(normalizeUrl(url)) ?? null
  )
  const [copiedFormat, setCopiedFormat] = useState<'markdown' | 'json' | 'afs' | null>(null)

  const normalizedUrl = normalizeUrl(url)
  const selectDisabled = !annotationOverlayAvailable
  const hasAnnotations = annotations.length > 0

  // Capture the exact ids being sent so concurrent additions during async delivery are preserved.
  const pendingDeliveryIdsRef = useRef<string[]>([])

  const buildAnnotationsPayload = useCallback(() => {
    const current = useAnnotationStore.getState().getAnnotationsForUrl(url)
    pendingDeliveryIdsRef.current = current.map((a) => a.id)
    const baseMarkdown = exportAnnotationsToMarkdown(current, 'detailed')
    return buildAgentPromptFromAnnotations(current, baseMarkdown)
  }, [url])

  const handleAnnotationsDelivered = useCallback(() => {
    const ids = pendingDeliveryIdsRef.current
    pendingDeliveryIdsRef.current = []
    for (const id of ids) {
      removeAnnotation(normalizedUrl, id)
    }
    clearElementGrabMetadata(ids)
  }, [normalizedUrl, removeAnnotation])

  const handleQuickCopy = useCallback(
    async (format: 'markdown' | 'json' | 'afs') => {
      const text =
        format === 'markdown'
          ? buildAgentPromptFromAnnotations(
              annotations,
              exportAnnotationsToMarkdown(annotations, 'standard')
            )
          : format === 'json'
            ? exportAnnotationsToJson(annotations)
            : exportAnnotationsToAfsJson(annotations)
      const result = await clipboardApi.writeText(text)
      if (result.success) {
        setCopiedFormat(format)
        toast.success(t('export.copied'))
        setTimeout(() => setCopiedFormat(null), 1500)
      } else {
        toast.error(t('export.copyFailed'))
      }
    },
    [annotations, t]
  )

  const handleToolbarKeyDown = useCallback((e: React.KeyboardEvent<HTMLDivElement>) => {
    const buttons = e.currentTarget.querySelectorAll('button:not([disabled])')
    const currentIndex = Array.from(buttons).findIndex((btn) => btn === document.activeElement)
    if (currentIndex === -1) return

    if (e.key === 'ArrowRight') {
      e.preventDefault()
      const next = buttons[(currentIndex + 1) % buttons.length] as HTMLElement
      next?.focus()
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault()
      const prev = buttons[(currentIndex - 1 + buttons.length) % buttons.length] as HTMLElement
      prev?.focus()
    } else if (e.key === 'Home') {
      e.preventDefault()
      ;(buttons[0] as HTMLElement)?.focus()
    } else if (e.key === 'End') {
      e.preventDefault()
      ;(buttons[buttons.length - 1] as HTMLElement)?.focus()
    }
  }, [])

  return (
    <div className="w-72 border-l border-border bg-background flex flex-col shrink-0 motion-safe:animate-slide-in">
      <div className="px-3 py-2 border-b border-border bg-card space-y-2">
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-medium">{t('annotation.title')}</h3>
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="sm"
                type="button"
                onClick={onExitAnnotationMode}
                className="h-7 w-7 p-0"
                aria-label={t('annotation.exit')}
              >
                <X size={14} />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="bottom">{t('annotation.exit')}</TooltipContent>
          </Tooltip>
        </div>

        <div
          role="toolbar"
          aria-label={t('annotation.tools')}
          className="flex items-center gap-1"
          onKeyDown={handleToolbarKeyDown}
        >
          <div
            role="group"
            aria-label={t('annotation.mode')}
            className="flex items-center rounded-md border border-border bg-background overflow-hidden"
          >
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  variant={annotationSubMode === 'draw' ? 'default' : 'ghost'}
                  size="sm"
                  aria-pressed={annotationSubMode === 'draw'}
                  onClick={() => onChangeAnnotationSubMode('draw')}
                  className="h-7 w-7 p-0 motion-safe:transition-all motion-safe:duration-150"
                  aria-label={t('annotation.drawRectangle')}
                >
                  <Square size={13} />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="bottom">{t('annotation.drawRectangleTooltip')}</TooltipContent>
            </Tooltip>

            <Tooltip>
              <TooltipTrigger asChild>
                <span tabIndex={-1} className="outline-none">
                  <Button
                    type="button"
                    variant={annotationSubMode === 'select' ? 'default' : 'ghost'}
                    size="sm"
                    aria-pressed={annotationSubMode === 'select'}
                    onClick={() => onChangeAnnotationSubMode('select')}
                    disabled={selectDisabled}
                    className="h-7 w-7 p-0 motion-safe:transition-all motion-safe:duration-150"
                    aria-label={
                      selectDisabled
                        ? t('annotation.selectUnavailable')
                        : t('annotation.selectElements')
                    }
                  >
                    <Crosshair size={13} />
                  </Button>
                </span>
              </TooltipTrigger>
              <TooltipContent side="bottom">
                {selectDisabled
                  ? t('annotation.selectUnavailableTooltip')
                  : t('annotation.selectElements')}
              </TooltipContent>
            </Tooltip>
          </div>

          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="sm"
                type="button"
                onClick={onAddNote}
                className="h-7 w-7 p-0 motion-safe:transition-all motion-safe:duration-150 hover:bg-primary/10"
                aria-label={t('annotation.addNote')}
              >
                <StickyNote size={13} />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="bottom">{t('annotation.addNote')}</TooltipContent>
          </Tooltip>

          <div className="flex-1" />

          {/* Compact secondary export menu (P0-4: keeps Export accessible without bottlenecking Send) */}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="sm"
                type="button"
                disabled={!hasAnnotations}
                className="h-7 w-7 p-0 motion-safe:transition-all motion-safe:duration-150 hover:bg-primary/10"
                aria-label={hasAnnotations ? t('annotation.export') : t('annotation.noExport')}
                title={hasAnnotations ? t('annotation.export') : t('annotation.noExport')}
              >
                <MoreHorizontal size={14} />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-48">
              <DropdownMenuItem onSelect={onExport} className="gap-2 cursor-pointer">
                <FileDown size={13} />
                {t('annotation.export')}…
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                onSelect={() => void handleQuickCopy('markdown')}
                className="gap-2 cursor-pointer"
              >
                {copiedFormat === 'markdown' ? (
                  <Check size={13} className="text-success" />
                ) : (
                  <Copy size={13} />
                )}
                {t('export.markdown')}
              </DropdownMenuItem>
              <DropdownMenuItem
                onSelect={() => void handleQuickCopy('json')}
                className="gap-2 cursor-pointer"
              >
                {copiedFormat === 'json' ? (
                  <Check size={13} className="text-success" />
                ) : (
                  <Code2 size={13} />
                )}
                {t('export.json')}
              </DropdownMenuItem>
              <DropdownMenuItem
                onSelect={() => void handleQuickCopy('afs')}
                className="gap-2 cursor-pointer"
              >
                {copiedFormat === 'afs' ? (
                  <Check size={13} className="text-success" />
                ) : (
                  <Code2 size={13} />
                )}
                {t('export.afs')}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>

        {/* Primary P0-4 action: Send N notes directly to any active Agent Chat or Terminal */}
        <SendToAgentMenu
          itemCount={annotations.length}
          label={
            annotations.length > 0
              ? t('annotation.sendNotes', { count: annotations.length })
              : t('annotation.sendToAgent')
          }
          buildPayload={buildAnnotationsPayload}
          onDelivered={handleAnnotationsDelivered}
          disabled={!hasAnnotations}
          className="w-full justify-between"
        />

        {annotationSubMode === 'select' && elementGrabConnected && (
          <p className="text-3xs text-muted-foreground font-mono">
            {t('annotation.elementGrabHint')}
          </p>
        )}

        <p className="text-3xs text-muted-foreground">{t('annotation.sessionScoped')}</p>
      </div>

      <div className="flex-1 overflow-y-auto p-3 space-y-3">
        {annotations.length === 0 ? (
          <div className="text-xs text-muted-foreground text-center py-8">
            {t('annotation.empty')}
          </div>
        ) : (
          annotations.map((annotation) => (
            <AnnotationItem
              key={annotation.id}
              annotation={annotation}
              isSelected={selectedAnnotationId === annotation.id}
              onSelect={() => setSelectedAnnotationId(normalizedUrl, annotation.id)}
              onUpdate={(id, updates) => {
                updateAnnotation(normalizedUrl, id, updates)
              }}
              onDelete={(id) => {
                removeAnnotation(normalizedUrl, id)
                clearElementGrabMetadata([id])
              }}
            />
          ))
        )}
      </div>
    </div>
  )
}
