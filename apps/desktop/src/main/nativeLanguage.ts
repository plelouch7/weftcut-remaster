/** The languages main's native dialogs speak. They follow the OS locale, not
 *  the app's own language: some open before the settings are read. */
export type NativeLanguage = 'en' | 'zh' | 'fr'

/** The dialog language for an OS locale such as `fr-CA`; English for any other. */
export function nativeLanguage(locale: string): NativeLanguage {
  const primary = locale.toLowerCase().split('-')[0]
  return primary === 'zh' || primary === 'fr' ? primary : 'en'
}
