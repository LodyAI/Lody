import { BrowserPreviewToolbar } from '@lody/views/browser-preview';
import { SiteViewsPreviewScope } from '../views-preview-scope';
import type { ReplicaLocale } from './types';

/* Landing browser toolbar powered by `@lody/views/browser-preview`.
   Preserves the English `aria-label="Annotate page"` / `"Exit annotation mode"`
   selector that the landing ghost demo targets. */
export function ReplicaBrowserToolbar({
  address,
  loading,
  annotating,
  locale = 'en',
}: {
  address: string;
  loading: boolean;
  annotating: boolean;
  locale?: ReplicaLocale;
}) {
  return (
    <SiteViewsPreviewScope locale={locale}>
      <BrowserPreviewToolbar
        url={address}
        loading={loading}
        annotating={annotating}
        annotateAriaLabel={annotating ? 'Exit annotation mode' : 'Annotate page'}
        onReload={() => {}}
        onToggleAnnotate={() => {}}
        onShare={() => {}}
      />
    </SiteViewsPreviewScope>
  );
}
