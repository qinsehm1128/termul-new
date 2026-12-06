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

const KIND_LABELS: Readonly<Record<OpenInAppKind, string>> = {
  'file-manager': 'File Manager',
  editor: 'Editor',
  terminal: 'Terminal',
  custom: 'Custom'
}

type PlainUrlSegment = 'actions' | 'open-url' | 'terminal'

function toPlainUrlSegment(action: TerminalLinkClickAction): PlainUrlSegment {
  if (action === 'popover') return 'actions'
  if (action === 'pass-to-terminal') return 'terminal'
  return 'open-url'
}

const PLAIN_URL_SEGMENTS: readonly { value: PlainUrlSegment; label: string }[] = [
  { value: 'actions', label: 'Actions' },
  { value: 'open-url', label: 'Open URL' },
  { value: 'terminal', label: 'Leave to terminal' }
]

const MIDDLE_CLICK_SEGMENTS: readonly { value: TerminalLinkMiddleClickAction; label: string }[] = [
  { value: 'none', label: 'Off' },
  { value: 'open-in-app-browser', label: 'Built-in' },
  { value: 'open-in-system-browser', label: 'System' },
  { value: 'copy', label: 'Copy' },
  { value: 'popover', label: 'Actions' }
]

const FILE_CLICK_OPTIONS: readonly { value: TerminalFileLinkClickAction; label: string }[] = [
  { value: 'open-in-editor', label: 'Built-in Editor' },
  { value: 'open-in-external', label: 'Default External App' },
  { value: 'reveal-in-finder', label: 'Reveal in Finder' },
  { value: 'popover', label: 'Actions Menu' },
  { value: 'pass-to-terminal', label: 'Leave to terminal' }
]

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
      <SettingsGroup title="Terminal Link Click Behavior" id="terminal-link-behavior">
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

        <SettingsRow label="Plain-click URL" hint="Cmd/Ctrl+Click always opens directly">
          <SegmentedControl
            ariaLabel="Plain-click URL behavior"
            value={plainUrlSegment}
            options={PLAIN_URL_SEGMENTS}
            onChange={handlePlainUrlSegmentChange}
          />
        </SettingsRow>

        {plainUrlSegment === 'open-url' ? (
          <SettingsRow label="Open URL target" hint="Browser used for plain-click URLs">
            <SegmentedControl
              ariaLabel="Open URL target"
              value={
                terminalLinkPrefs.leftClickUrl === 'open-in-system-browser'
                  ? 'open-in-system-browser'
                  : 'open-in-app-browser'
              }
              options={[
                { value: 'open-in-app-browser', label: 'Built-in Browser' },
                { value: 'open-in-system-browser', label: 'System Browser' }
              ]}
              onChange={(target) => updateTerminalLinkPrefs({ leftClickUrl: target })}
            />
          </SettingsRow>
        ) : null}

        <SettingsRow label="Middle-click URL">
          <SegmentedControl
            ariaLabel="Middle-click URL behavior"
            value={terminalLinkPrefs.middleClickUrl}
            options={MIDDLE_CLICK_SEGMENTS}
            onChange={(next) => updateTerminalLinkPrefs({ middleClickUrl: next })}
          />
        </SettingsRow>

        <SettingsRow label="Plain-click file path" htmlFor="terminal-file-link-action">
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
                {option.label}
              </option>
            ))}
          </select>
        </SettingsRow>

        <SettingsRow
          label="Mod+Shift+Click opens with OS default"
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
      <SettingsGroup title="Open In — Built-in Apps" id="open-in-builtin-apps">
        <SettingsRow label="Default external app" htmlFor="open-in-default-app">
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
              hint={`${KIND_LABELS[app.kind]} · ${app.command}`}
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
        title="Open In — Custom Apps"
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
              Add App
            </Button>
          </div>
        }
      >
        {customApps.length === 0 && !showAddForm ? (
          <div className="px-4 py-3 text-xs text-muted-foreground">
            No custom external apps configured. Add up to {MAX_CUSTOM_OPEN_IN_APPS} apps.
          </div>
        ) : null}

        {customApps.map((app) => (
          <SettingsRow
            key={app.id}
            label={app.name}
            hint={`${KIND_LABELS[app.kind]} · ${app.command}${app.argsTemplate?.length ? ` ${app.argsTemplate.join(' ')}` : ''}`}
          >
            <Switch
              aria-label={`Toggle ${app.name}`}
              checked={app.enabled}
              onCheckedChange={(checked) => updateCustomApp(app.id, { enabled: checked })}
            />
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-7 px-2 text-xs text-destructive hover:bg-destructive/10 hover:text-destructive"
              onClick={() => removeCustomApp(app.id)}
              aria-label={`Remove ${app.name}`}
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
                placeholder="App name (e.g. Neovide)"
                aria-label="Custom app name"
                disabled={atCustomLimit}
                className="h-8 rounded-md border border-input/80 bg-secondary/30 px-2.5 text-xs text-foreground placeholder:text-muted-foreground outline-none focus-visible:border-ring focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-50"
              />
              <input
                type="text"
                value={newCommand}
                onChange={(event) => setNewCommand(event.target.value)}
                placeholder="Command (e.g. neovide)"
                aria-label="Custom app command"
                disabled={atCustomLimit}
                className="h-8 rounded-md border border-input/80 bg-secondary/30 px-2.5 font-mono text-xs text-foreground placeholder:text-muted-foreground outline-none focus-visible:border-ring focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-50"
              />
              <input
                type="text"
                value={newArgs}
                onChange={(event) => setNewArgs(event.target.value)}
                placeholder="Args ({path})"
                aria-label="Custom app arguments"
                disabled={atCustomLimit}
                className="h-8 rounded-md border border-input/80 bg-secondary/30 px-2.5 font-mono text-xs text-foreground placeholder:text-muted-foreground outline-none focus-visible:border-ring focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-50"
              />
              <select
                value={newKind}
                onChange={(event) => setNewKind(event.target.value as OpenInAppKind)}
                aria-label="Custom app kind"
                disabled={atCustomLimit}
                className="h-8 rounded-md border border-input/80 bg-secondary/35 px-2 text-xs text-foreground outline-none focus-visible:border-ring focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-50"
              >
                <option value="editor">Editor</option>
                <option value="terminal">Terminal</option>
                <option value="file-manager">File Manager</option>
                <option value="custom">Custom</option>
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
                    ? `Limit reached (${MAX_CUSTOM_OPEN_IN_APPS} custom apps).`
                    : 'Use {path} in arguments for the target directory or file.'}
                </span>
              )}
              <div className="flex items-center gap-1.5">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => setShowAddForm(false)}
                >
                  Cancel
                </Button>
                <Button
                  type="submit"
                  variant="outline"
                  size="sm"
                  disabled={atCustomLimit || !newName.trim() || !newCommand.trim()}
                >
                  Save App
                </Button>
              </div>
            </div>
          </form>
        ) : null}
      </SettingsGroup>
    </div>
  )
}
