import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import { getBrowserLanguages, resolveSystemLanguage, UI_LANGUAGES } from '@/i18n/language'
import { logFrontendError } from '@/lib/log-api'
import commonEn from '@/locales/en/common.json'
import pluginsEn from '@/locales/en/plugins.json'
import commonZhCn from '@/locales/zh-CN/common.json'
import pluginsZhCn from '@/locales/zh-CN/plugins.json'

/** Only the namespaces the plugin surface renders (the full set is ~460 KB). */
export const liteResources = {
  en: { common: commonEn, plugins: pluginsEn },
  'zh-CN': { common: commonZhCn, plugins: pluginsZhCn }
} as const

/**
 * Follow the phone's language. The full app's persisted `uiLanguage` lives in
 * the settings store, which the lite entry deliberately does not load.
 */
export async function initializeLiteI18n(
  languages: readonly string[] = getBrowserLanguages()
): Promise<void> {
  const language = resolveSystemLanguage(languages)
  try {
    await i18n.use(initReactI18next).init({
      resources: liteResources,
      lng: language,
      supportedLngs: [...UI_LANGUAGES],
      fallbackLng: 'en',
      defaultNS: 'common',
      ns: ['common', 'plugins'],
      load: 'currentOnly',
      returnNull: false,
      returnEmptyString: false,
      interpolation: { escapeValue: false },
      react: { useSuspense: false }
    })
    document.documentElement.lang = language
  } catch (error) {
    void logFrontendError({
      level: 'warn',
      source: 'plugins-lite.i18n',
      message: `i18n init failed: ${error instanceof Error ? error.message : String(error)}`
    })
  }
}
