import { useTranslation } from 'react-i18next'

interface HtmlPreviewProps {
  /** Slash-preserving preview URL (`se-preview://` or `/fs/preview/...`), so relative images, CSS and scripts resolve natively. */
  src?: string
  /**
   * Inline document source. Used while the buffer has unsaved edits (with an
   * injected `<base href>` so relative assets still resolve).
   */
  srcDoc?: string
  name: string
  /** The buffer has edits the saved file does not have yet. */
  unsaved: boolean
}

const INTERACTIVE_SANDBOX_BASE =
  'allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads'

function isCrossOriginPreviewUrl(url: string | undefined): boolean {
  if (!url) return false
  return /^(se-preview:\/\/|http:\/\/se-preview\.localhost\/)/i.test(url)
}

/**
 * Renders an HTML file interactively.
 * - Cross-origin `se-preview://` frames receive `allow-same-origin` so relative
 *   `fetch()`, ES modules, canvas, and local assets work natively while staying
 *   strictly isolated from the main app's origin and Tauri IPC.
 * - Inline `srcDoc` or same-origin `/fs/preview/...` frames keep an opaque origin
 *   (no `allow-same-origin`) while still allowing scripts, forms, popups, modals,
 *   and downloads.
 */
export function HtmlPreview({ src, srcDoc, name, unsaved }: HtmlPreviewProps): React.JSX.Element {
  const { t } = useTranslation('settings')
  const sandbox =
    srcDoc === undefined && isCrossOriginPreviewUrl(src)
      ? `${INTERACTIVE_SANDBOX_BASE} allow-same-origin`
      : INTERACTIVE_SANDBOX_BASE

  return (
    <div className="flex h-full w-full flex-col">
      {unsaved ? (
        <p className="shrink-0 border-b border-border/70 px-3 py-1.5 text-2xs text-muted-foreground">
          {t('editor.htmlPreviewUnsaved')}
        </p>
      ) : null}
      <iframe
        title={t('editor.htmlPreviewTitle', { name })}
        {...(srcDoc === undefined ? { src } : { srcDoc })}
        sandbox={sandbox}
        className="min-h-0 w-full flex-1 border-0 bg-white"
      />
    </div>
  )
}
