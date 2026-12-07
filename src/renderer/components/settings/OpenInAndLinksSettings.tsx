import { Plus, Trash2 } from 'lucide-react'
import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { SettingsGroup, SettingsRow } from '@/components/settings/SettingsGroup'
import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'
import { useUpdateAppSetting } from '@/hooks/use-app-settings'
import { cn } from '@/lib/utils'
import { useTerminalUrlOpenMode } from '@/stores/app-settings-store'
import {
  BUILTIN_OPEN_IN_APPS,
  type BuiltinOpenInAppId,
  MAX_CUSTOM_OPEN_IN_APPS,
  type OpenInAppKind,
  resolveOpenInApps,
  type TerminalFileLinkClickAction,
  type TerminalLinkClickAction,
  type TerminalLinkMiddleClickAction,
  useOpenInAppsStore
} from '@/stores/open-in-apps-store'
import {
  normalizeTerminalUrlOpenMode,
  TERMINAL_URL_OPEN_MODE_OPTIONS,
  type TerminalUrlOpenMode
} from '@/types/settings'

const KIND_LABEL_KEYS = {
  'file-manager': 'openInLinks.kinds.fileManager',
  editor: 'openInLinks.kinds.editor',
  terminal: 'openInLinks.kinds.terminal',
  custom: 'openInLinks.kinds.custom'
} as const satisfies Record<OpenInAppKind, string>

type PlainUrlSegment = 'actions' | 'open-url' | 'terminal'

function toPlainUrlSegment(action: TerminalLinkClickAction): PlainUrlSegment {
  if (action === 'popover') return 'actions'
  if (action === 'pass-to-terminal') return 'terminal'
  return 'open-url'
}

const PLAIN_URL_SEGMENTS = [
  { value: 'actions', labelKey: 'openInLinks.plainUrlActions' },
  { value: 'open-url', labelKey: 'openInLinks.plainUrlOpen' },
  { value: 'terminal', labelKey: 'openInLinks.plainUrlTerminal' }
] as const satisfies readonly { value: PlainUrlSegment; labelKey: string }[]

const MIDDLE_CLICK_SEGMENTS = [
  { value: 'none', labelKey: 'openInLinks.middleClickOff' },
  { value: 'open-in-app-browser', labelKey: 'openInLinks.middleClickBuiltIn' },
  { value: 'open-in-system-browser', labelKey: 'openInLinks.middleClickSystem' },
  { value: 'copy', labelKey: 'openInLinks.middleClickCopy' },
  { value: 'popover', labelKey: 'openInLinks.middleClickActions' }
] as const satisfies readonly { value: TerminalLinkMiddleClickAction; labelKey: string }[]

const FILE_CLICK_OPTIONS = [
  { value: 'open-in-editor', labelKey: 'openInLinks.fileClickBuiltInEditor' },
  { value: 'open-in-external', labelKey: 'openInLinks.fileClickExternal' },
  { value: 'reveal-in-finder', labelKey: 'openInLinks.fileClickReveal' },
  { value: 'popover', labelKey: 'openInLinks.fileClickActions' },
  { value: 'pass-to-terminal', labelKey: 'openInLinks.fileClickTerminal' }
] as const satisfies readonly { value: TerminalFileLinkClickAction; labelKey: string }[]

function SegmentedControl<T extends string>({
  ariaLabel,
  value,
  options,
  onChange
}: {
  ariaLabel: string
  value: T
  options: readonly { value: T; label: string }[]
  onChange: (next: T) => void
}): React.JSX.Element {
  return (
    <fieldset
      aria-label={ariaLabel}
      className="inline-flex rounded-md border border-border/70 bg-secondary/35 p-0.5"
    >
      {options.map((option) => {
        const active = option.value === value
        return (
          <button
            key={option.value}
            type="button"
            aria-pressed={active}
            onClick={() => onChange(option.value)}
            className={cn(
              'rounded px-2.5 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring',
              active
                ? 'bg-background text-foreground shadow-sm'
                : 'text-muted-foreground hover:text-foreground'
            )}
          >
            {option.label}
          </button>
        )
      })}
    </fieldset>
  )
}

/**
 * Open In external apps & Terminal link click behavior settings (P0-2).
 * Built on `<SettingsGroup>` / `<SettingsRow>` and `useOpenInAppsStore`.
 */
export function OpenInAndLinksSettings(): React.JSX.Element {
  const { t: tSettings } = useTranslation('settings')
  const terminalUrlOpenMode = useTerminalUrlOpenMode()
  const updateSetting = useUpdateAppSetting()
  const disabledBuiltinIds = useOpenInAppsStore((state) => state.disabledBuiltinIds)
  const customApps = useOpenInAppsStore((state) => state.customApps)
  const defaultAppId = useOpenInAppsStore((state) => state.defaultAppId)
  const terminalLinkPrefs = useOpenInAppsStore((state) => state.terminalLinkPrefs)
  const toggleBuiltinApp = useOpenInAppsStore((state) => state.toggleBuiltinApp)
  const addCustomApp = useOpenInAppsStore((state) => state.addCustomApp)
  const updateCustomApp = useOpenInAppsStore((state) => state.updateCustomApp)
  const removeCustomApp = useOpenInAppsStore((state) => state.removeCustomApp)
  const setDefaultApp = useOpenInAppsStore((state) => state.setDefaultApp)
  const updateTerminalLinkPrefs = useOpenInAppsStore((state) => state.updateTerminalLinkPrefs)

  const [showAddForm, setShowAddForm] = useState(false)
  const [newName, setNewName] = useState('')
  const [newCommand, setNewCommand] = useState('')
  const [newKind, setNewKind] = useState<OpenInAppKind>('editor')
  const [newArgs, setNewArgs] = useState('{path}')
  const [formError, setFormError] = useState<string | null>(null)

  const allApps = useMemo(
    () => resolveOpenInApps(disabledBuiltinIds, customApps),
    [disabledBuiltinIds, customApps]
  )
  const enabledApps = useMemo(() => allApps.filter((app) => app.enabled), [allApps])
  const atCustomLimit = customApps.length >= MAX_CUSTOM_OPEN_IN_APPS

  const plainUrlSegment = toPlainUrlSegment(terminalLinkPrefs.leftClickUrl)

  const handleTerminalUrlOpenModeChange = (value: string): void => {
    if (!TERMINAL_URL_OPEN_MODE_OPTIONS.some((option) => option.value === value)) return
    void updateSetting('terminalUrlOpenMode', value as TerminalUrlOpenMode)
  }

  const handlePlainUrlSegmentChange = (segment: PlainUrlSegment): void => {
    if (segment === 'actions') {
      updateTerminalLinkPrefs({ leftClickUrl: 'popover' })
      return
    }
    if (segment === 'terminal') {
      updateTerminalLinkPrefs({ leftClickUrl: 'pass-to-terminal' })
      return
    }
    const nextUrlTarget: TerminalLinkClickAction =
      terminalLinkPrefs.leftClickUrl === 'open-in-system-browser'
        ? 'open-in-system-browser'
        : 'open-in-app-browser'
    updateTerminalLinkPrefs({ leftClickUrl: nextUrlTarget })
  }

  const handleAddCustomApp = (event: React.FormEvent): void => {
    event.preventDefault()
    setFormError(null)
    const argsTemplate = newArgs
      .split(/\s+/)
      .map((part) => part.trim())
      .filter(Boolean)
    const result = addCustomApp({
      name: newName,
      command: newCommand,
      kind: newKind,
      argsTemplate: argsTemplate.length > 0 ? argsTemplate : ['{path}']
    })
    if (!result.ok) {
      setFormError(result.error)
      return
    }
    setNewName('')
    setNewCommand('')
    setNewArgs('{path}')
    setShowAddForm(false)
  }

  return (
    <div className="space-y-6">
      {/* Terminal URL & File Link Click Behavior */}
      <SettingsGroup
        title={tSettings('openInLinks.terminalLinkBehavior')}
        id="terminal-link-behavior"
      >
        <SettingsRow
          label={tSettings('behavior.openLinks')}
          hint={tSettings('behavior.openLinksHint')}
          htmlFor="terminal-url-open-mode"
        >
          <select
            id="terminal-url-open-mode"
            // Normalized, not raw: a mode persisted before the rename matches no
            // <option>, so display normalization keeps the dropdown aligned with
            // `openTerminalUrl` without scheduling a write of its own.
            value={normalizeTerminalUrlOpenMode(terminalUrlOpenMode)}
            onChange={(event) => handleTerminalUrlOpenModeChange(event.target.value)}
            className="h-8 rounded-md border border-input/80 bg-secondary/35 px-2.5 text-xs text-foreground outline-none focus-visible:border-ring focus-visible:ring-1 focus-visible:ring-ring"
          >
            {TERMINAL_URL_OPEN_MODE_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {tSettings(`options.urlMode.${option.value}`)}
              </option>
            ))}
          </select>
        </SettingsRow>

        <SettingsRow
          label={tSettings('openInLinks.plainClickUrl')}
          hint={tSettings('openInLinks.plainClickUrlHint')}
        >
          <SegmentedControl
            ariaLabel={tSettings('openInLinks.plainClickUrlAria')}
            value={plainUrlSegment}
            options={PLAIN_URL_SEGMENTS.map((option) => ({
              value: option.value,
              label: tSettings(option.labelKey)
            }))}
            onChange={handlePlainUrlSegmentChange}
          />
        </SettingsRow>

        {plainUrlSegment === 'open-url' ? (
          <SettingsRow
            label={tSettings('openInLinks.openUrlTarget')}
            hint={tSettings('openInLinks.openUrlTargetHint')}
          >
            <SegmentedControl
              ariaLabel={tSettings('openInLinks.openUrlTarget')}
              value={
                terminalLinkPrefs.leftClickUrl === 'open-in-system-browser'
                  ? 'open-in-system-browser'
                  : 'open-in-app-browser'
              }
              options={[
                { value: 'open-in-app-browser', label: tSettings('openInLinks.builtInBrowser') },
                { value: 'open-in-system-browser', label: tSettings('openInLinks.systemBrowser') }
              ]}
              onChange={(target) => updateTerminalLinkPrefs({ leftClickUrl: target })}
            />
          </SettingsRow>
        ) : null}

        <SettingsRow label={tSettings('openInLinks.middleClickUrl')}>
          <SegmentedControl
            ariaLabel={tSettings('openInLinks.middleClickUrlAria')}
            value={terminalLinkPrefs.middleClickUrl}
            options={MIDDLE_CLICK_SEGMENTS.map((option) => ({
              value: option.value,
              label: tSettings(option.labelKey)
            }))}
            onChange={(next) => updateTerminalLinkPrefs({ middleClickUrl: next })}
          />
        </SettingsRow>

        <SettingsRow
          label={tSettings('openInLinks.plainClickFile')}
          htmlFor="terminal-file-link-action"
        >
          <select
            id="terminal-file-link-action"
            value={terminalLinkPrefs.leftClickFile}
            onChange={(event) =>
              updateTerminalLinkPrefs({
                leftClickFile: event.target.value as TerminalFileLinkClickAction
              })
            }
            className="h-8 rounded-md border border-input/80 bg-secondary/35 px-2.5 text-xs text-foreground outline-none focus-visible:border-ring focus-visible:ring-1 focus-visible:ring-ring"
          >
            {FILE_CLICK_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {tSettings(option.labelKey)}
              </option>
            ))}
          </select>
        </SettingsRow>

        <SettingsRow
          label={tSettings('openInLinks.modShiftClickOsDefault')}
          htmlFor="cmd-shift-click-os-default"
        >
          <Switch
            id="cmd-shift-click-os-default"
            checked={terminalLinkPrefs.cmdShiftClickOpensSystem}
            onCheckedChange={(checked) =>
              updateTerminalLinkPrefs({ cmdShiftClickOpensSystem: checked })
            }
          />
        </SettingsRow>
      </SettingsGroup>

      {/* Open In Built-in Applications */}
      <SettingsGroup title={tSettings('openInLinks.builtinAppsTitle')} id="open-in-builtin-apps">
        <SettingsRow
          label={tSettings('openInLinks.defaultExternalApp')}
          htmlFor="open-in-default-app"
        >
          <select
            id="open-in-default-app"
            value={defaultAppId}
            onChange={(event) => setDefaultApp(event.target.value)}
            className="h-8 rounded-md border border-input/80 bg-secondary/35 px-2.5 text-xs text-foreground outline-none focus-visible:border-ring focus-visible:ring-1 focus-visible:ring-ring"
          >
            {(enabledApps.length > 0 ? enabledApps : allApps).map((app) => (
              <option key={app.id} value={app.id}>
                {app.name}
              </option>
            ))}
          </select>
        </SettingsRow>

        {BUILTIN_OPEN_IN_APPS.map((app) => {
          const enabled = !disabledBuiltinIds.includes(app.id)
          const switchId = `open-in-builtin-${app.id}`
          return (
            <SettingsRow
              key={app.id}
              label={app.name}
              hint={`${tSettings(KIND_LABEL_KEYS[app.kind])} · ${app.command}`}
              htmlFor={switchId}
            >
              <Switch
                id={switchId}
                checked={enabled}
                onCheckedChange={(checked) =>
                  toggleBuiltinApp(app.id as BuiltinOpenInAppId, checked)
                }
              />
            </SettingsRow>
          )
        })}
      </SettingsGroup>

      {/* Custom External Applications (up to 8) */}
      <SettingsGroup
        title={tSettings('openInLinks.customAppsTitle')}
        id="open-in-custom-apps"
        action={
          <div className="flex items-center gap-2">
            <span className="font-mono tabular-nums text-2xs text-muted-foreground">
              {customApps.length} / {MAX_CUSTOM_OPEN_IN_APPS}
            </span>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={atCustomLimit}
              onClick={() => setShowAddForm((prev) => !prev)}
            >
              <Plus className="size-3.5" aria-hidden="true" />
              {tSettings('openInLinks.addApp')}
            </Button>
          </div>
        }
      >
        {customApps.length === 0 && !showAddForm ? (
          <div className="px-4 py-3 text-xs text-muted-foreground">
            {tSettings('openInLinks.noCustomApps', { max: MAX_CUSTOM_OPEN_IN_APPS })}
          </div>
        ) : null}

        {customApps.map((app) => (
          <SettingsRow
            key={app.id}
            label={app.name}
            hint={`${tSettings(KIND_LABEL_KEYS[app.kind])} · ${app.command}${app.argsTemplate?.length ? ` ${app.argsTemplate.join(' ')}` : ''}`}
          >
            <Switch
              aria-label={tSettings('openInLinks.toggleAppAria', { name: app.name })}
              checked={app.enabled}
              onCheckedChange={(checked) => updateCustomApp(app.id, { enabled: checked })}
            />
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-7 px-2 text-xs text-destructive hover:bg-destructive/10 hover:text-destructive"
              onClick={() => removeCustomApp(app.id)}
              aria-label={tSettings('openInLinks.removeAppAria', { name: app.name })}
            >
              <Trash2 className="size-3.5" aria-hidden="true" />
            </Button>
          </SettingsRow>
        ))}

        {showAddForm ? (
          <form onSubmit={handleAddCustomApp} className="space-y-2.5 px-4 py-3">
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-4">
              <input
                type="text"
                value={newName}
                onChange={(event) => setNewName(event.target.value)}
                placeholder={tSettings('openInLinks.appNamePlaceholder')}
                aria-label={tSettings('openInLinks.appNameAria')}
                disabled={atCustomLimit}
                className="h-8 rounded-md border border-input/80 bg-secondary/30 px-2.5 text-xs text-foreground placeholder:text-muted-foreground outline-none focus-visible:border-ring focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-50"
              />
              <input
                type="text"
                value={newCommand}
                onChange={(event) => setNewCommand(event.target.value)}
                placeholder={tSettings('openInLinks.appCommandPlaceholder')}
                aria-label={tSettings('openInLinks.appCommandAria')}
                disabled={atCustomLimit}
                className="h-8 rounded-md border border-input/80 bg-secondary/30 px-2.5 font-mono text-xs text-foreground placeholder:text-muted-foreground outline-none focus-visible:border-ring focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-50"
              />
              <input
                type="text"
                value={newArgs}
                onChange={(event) => setNewArgs(event.target.value)}
                placeholder={tSettings('openInLinks.appArgsPlaceholder')}
                aria-label={tSettings('openInLinks.appArgsAria')}
                disabled={atCustomLimit}
                className="h-8 rounded-md border border-input/80 bg-secondary/30 px-2.5 font-mono text-xs text-foreground placeholder:text-muted-foreground outline-none focus-visible:border-ring focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-50"
              />
              <select
                value={newKind}
                onChange={(event) => setNewKind(event.target.value as OpenInAppKind)}
                aria-label={tSettings('openInLinks.appKindAria')}
                disabled={atCustomLimit}
                className="h-8 rounded-md border border-input/80 bg-secondary/35 px-2 text-xs text-foreground outline-none focus-visible:border-ring focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-50"
              >
                <option value="editor">{tSettings('openInLinks.kinds.editor')}</option>
                <option value="terminal">{tSettings('openInLinks.kinds.terminal')}</option>
                <option value="file-manager">{tSettings('openInLinks.kinds.fileManager')}</option>
                <option value="custom">{tSettings('openInLinks.kinds.custom')}</option>
              </select>
            </div>
            <div className="flex items-center justify-between gap-2">
              {formError ? (
                <p role="alert" className="text-xs text-destructive">
                  {formError}
                </p>
              ) : (
                <span className="text-2xs text-muted-foreground">
                  {atCustomLimit
                    ? tSettings('openInLinks.limitReached', { max: MAX_CUSTOM_OPEN_IN_APPS })
                    : tSettings('openInLinks.argsHint')}
                </span>
              )}
              <div className="flex items-center gap-1.5">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => setShowAddForm(false)}
                >
                  {tSettings('openInLinks.cancel')}
                </Button>
                <Button
                  type="submit"
                  variant="outline"
                  size="sm"
                  disabled={atCustomLimit || !newName.trim() || !newCommand.trim()}
                >
                  {tSettings('openInLinks.saveApp')}
                </Button>
              </div>
            </div>
          </form>
        ) : null}
      </SettingsGroup>
    </div>
  )
}
