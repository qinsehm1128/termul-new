import { Monitor } from 'lucide-react'
import { useState } from 'react'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { useSshTranslation } from '@/hooks/use-ssh-translation'
import { remoteAccessHref } from '@/lib/remote-access-navigation'
import { isTauriContext } from '@/lib/tauri-runtime'
import { cn } from '@/lib/utils'
import { useRemoteAccessModel } from '@/stores/remote-access-model'

export function RemoteAccessPopover(): React.JSX.Element {
  const t = useSshTranslation()
  const status = useRemoteAccessModel((s) => s.status)
  const restoreError = useRemoteAccessModel((s) => s.restoreError)
  const [open, setOpen] = useState(false)

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className="flex h-5 items-center rounded-sm px-1.5 text-muted-foreground hover:bg-secondary hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring"
          aria-label={t('remote.aria')}
        >
          <Monitor size={14} className={cn(status?.running && 'text-connection')} />
        </button>
      </PopoverTrigger>
      <PopoverContent side="top" align="end" className="w-52 space-y-2 p-3">
        <div role="status" className="text-xs text-muted-foreground">
          {!isTauriContext()
            ? '请在桌面客户端管理远程访问'
            : restoreError
              ? '远程服务恢复失败'
              : !status
                ? '远程服务状态未知'
                : status.running
                  ? '远程服务运行中'
                  : '远程服务未开启'}
        </div>
        <div className="grid grid-cols-2 gap-1">
          {(['connection', 'devices'] as const).map((section) => (
            <a
              key={section}
              href={`#${remoteAccessHref(section)}`}
              onClick={() => setOpen(false)}
              className="rounded-md border border-border px-2 py-1.5 text-center text-xs hover:bg-secondary focus-visible:ring-1 focus-visible:ring-ring"
            >
              {section === 'connection' ? '连接' : '设备'}
            </a>
          ))}
        </div>
      </PopoverContent>
    </Popover>
  )
}
