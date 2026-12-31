import type { ComponentProps } from 'react';
import { useTranslation } from 'react-i18next';
import { getDownloadPageUrl } from '@/lib/lody-urls';

/** Lody's download page in a new tab, for a `Button` to `render`. */
export function E2eeDownloadLink(props: ComponentProps<'a'>) {
  const { i18n } = useTranslation();
  return (
    <a
      href={getDownloadPageUrl(i18n?.resolvedLanguage)}
      target="_blank"
      rel="noopener noreferrer"
      {...props}
    />
  );
}
