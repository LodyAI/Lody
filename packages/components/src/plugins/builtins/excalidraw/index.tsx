import { Suspense } from 'react';
import { useTranslation } from 'react-i18next';
import { defineClientPlugin, useLody, type FileEditorProps } from '@lody/plugin-sdk/client';
import { Button } from '@lody/ui/button';
import { Spinner } from '@lody/ui/spinner';
import { useResolvedTheme } from '../../../theme-provider';
import { Drawing } from './drawing';

function ExcalidrawFileEditor({ session, path, text, active, onChange }: FileEditorProps) {
  const lody = useLody();
  const theme = useResolvedTheme();
  const { t, i18n } = useTranslation();
  const language = i18n.language;
  return (
    <Suspense fallback={<Spinner size="small" />}>
      <Drawing
        key={path}
        text={text}
        theme={theme}
        langCode={language === 'zh_CN' ? 'zh-CN' : language === 'zh_Hant' ? 'zh-TW' : language}
        onChange={active ? onChange : undefined}
        renderTopRightUI={(_mobile, state) => (
          <Button
            size="mini"
            variant="secondary"
            onClick={() => {
              const ids = Object.keys(state.selectedElementIds);
              lody.drafts.append(session, {
                kind: 'text',
                text: `${path}${ids.length ? ` ${JSON.stringify({ selectedElementIds: ids })}` : ''}\n`,
              });
            }}
          >
            {t('sessions.fileViewer.selection.add', 'Add to chat')}
          </Button>
        )}
      />
    </Suspense>
  );
}

export default defineClientPlugin((lody) => {
  lody.files.registerEditor({ extensions: ['.excalidraw'], Component: ExcalidrawFileEditor });
});
