import { Check, Loader2, X } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { MaterialFileIcon } from '@/components/file-explorer/MaterialFileIcon'
import { cn } from '@/lib/utils'
import { type TabBulkCloseHandlers, TabContextMenu } from './tab-context-menu'

function getBasename(filePath: string): string {
  const parts = filePath.split(/[\\/]/)
  return parts[parts.length - 1] || filePath
}

function getExtname(filePath: string): string {
  const name = getBasename(filePath)
  const dotIndex = name.lastIndexOf('.')
  if (dotIndex <= 0) return ''
  return name.slice(dotIndex)
}

interface EditorTabProps extends TabBulkCloseHandlers {
  filePath: string
  isActive: boolean
  isDirty: boolean
  operationStatus?: 'idle' | 'saving' | 'reloading' | 'saved'
  onSelect: () => void
  onClose: () => void
  onCopyPath?: () => void
}

export function EditorTab({
  filePath,
  isActive,
  isDirty,
  operationStatus = 'idle',
  onSelect,
  onClose,
  onCloseLeft,
  onCloseRight,
  onCloseOthers,
  onCloseAll,
  onCopyPath
}: EditorTabProps): React.JSX.Element {
  const { t } = useTranslation('workspace')
  const fileName = getBasename(filePath)
  const ext = getExtname(filePath).slice(1) || null

  const isBusy = operationStatus === 'saving' || operationStatus === 'reloading'
  const showSuccess = operationStatus === 'saved'
  const showStatusIndicator = isBusy || showSuccess

  return (
    <TabContextMenu
      kind="editor"
      path={filePath}
      onClose={onClose}
      onCloseLeft={onCloseLeft}
      onCloseRight={onCloseRight}
      onCloseOthers={onCloseOthers}
      onCloseAll={onCloseAll}
      onCopyPath={onCopyPath}
    >
      <div
        onClick={onSelect}
        onAuxClick={(e) => {
          if (e.button !== 1) return
          e.preventDefault()
          e.stopPropagation()
          if (!showStatusIndicator) {
            onClose()
          }
        }}
        className={cn(
          'group flex h-full min-w-[100px] cursor-pointer items-center border-r border-border border-b-2 border-b-transparent px-3 transition-colors duration-150 ease-[var(--ease-out)]',
          isActive
            ? 'bg-background border-b-primary'
            : 'hover:bg-secondary/40 text-muted-foreground'
        )}
      >
        {isDirty && <span className="w-2 h-2 rounded-full bg-primary mr-1.5 flex-shrink-0" />}
        <MaterialFileIcon
          name={fileName}
          extension={ext}
          isDirectory={false}
          isExpanded={false}
          depth={0}
          size={14}
          className="mr-2"
        />
        <span className={cn('text-2xs font-medium truncate', isActive && 'text-foreground')}>
          {fileName}
        </span>
        <button
          onClick={(e) => {
            e.stopPropagation()
            if (!showStatusIndicator) {
              onClose()
            }
          }}
          disabled={showStatusIndicator}
          title={
            operationStatus === 'saving'
              ? t('tabs.savingFile')
              : operationStatus === 'reloading'
                ? t('tabs.reloadingFile')
                : operationStatus === 'saved'
                  ? t('tabs.saved', { name: fileName })
                  : t('tabs.closeTab')
          }
          className={cn(
            'ml-auto shrink-0 rounded-md p-0.5 transition-opacity duration-150 ease-[var(--ease-out)]',
            showStatusIndicator
              ? 'opacity-100'
              : 'hover:bg-secondary opacity-0 group-hover:opacity-100',
            isBusy && 'disabled:cursor-wait',
            showSuccess && 'text-success'
          )}
        >
          {isBusy ? (
            <Loader2 size={12} className="animate-spin" />
          ) : showSuccess ? (
            <Check size={12} className="text-success" />
          ) : (
            <X size={12} />
          )}
        </button>
      </div>
    </TabContextMenu>
  )
}
