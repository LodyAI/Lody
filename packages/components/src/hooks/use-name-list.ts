import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { toIntlLocaleOrEn } from '@/lib/intl-locale';

/** Puts names in one sentence, the way the app's language does: "Acme and Studio". */
export function useNameList() {
  const { i18n } = useTranslation();
  const locale = toIntlLocaleOrEn(i18n?.language);
  return useMemo(() => {
    const formatter = new Intl.ListFormat(locale, {
      style: 'long',
      type: 'conjunction',
    });
    return (items: readonly { name: string }[]) => formatter.format(items.map(({ name }) => name));
  }, [locale]);
}
