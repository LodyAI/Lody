import { useCallback, useState } from 'react';
import { useTranslation } from 'react-i18next';
import * as stylex from '@stylexjs/stylex';
import { Button } from '@lody/ui/button';
import {
  NOTE_MAX_LENGTH,
  readYearNotes,
  writeYearNote,
  type JellyfishId,
} from '@/lib/annual-review';
import { exportPngBlob } from '@/lib/share-image-export';
import { after } from './after-film-styles';
import { paperLight, POSTCARDS } from './art';
import { ExportButton, type RunExport } from './export-button';
import { Phrase } from './phrase';
import { drawPostcard } from './postcard-image';
import { Reveal } from './reveal';
import type { StoryCopy } from './story-copy';
import type { StoryFormat } from './story-format';

export function PostcardSection({
  copy,
  jellyfish,
  hidden,
  onHiddenChange,
  now,
  noteOwner,
  format,
  runExport,
  onCopyText,
}: {
  readonly copy: StoryCopy['postcard'];
  readonly jellyfish: JellyfishId;
  readonly hidden: boolean;
  readonly onHiddenChange: (hidden: boolean) => void;
  readonly now: number;
  readonly noteOwner: string;
  readonly format: StoryFormat;
  readonly runExport: RunExport;
  readonly onCopyText: () => Promise<boolean>;
}) {
  const { t } = useTranslation();
  const art = POSTCARDS[jellyfish];
  const [side, setSide] = useState<'front' | 'back'>('front');
  const [{ sealed, arrived }] = useState(() => readYearNotes(noteOwner, now));
  const [note, setNote] = useState(sealed?.text ?? '');
  const [kept, setKept] = useState(true);
  const back = side === 'back';

  const nextYear = new Date(now);
  nextYear.setFullYear(nextYear.getFullYear() + 1);
  const address = [
    t('annualReview.postcard.to', 'To you, a year from now'),
    format.dayWithYear(nextYear),
    ...(copy.from ? [copy.from] : []),
    kept
      ? t('annualReview.postcard.kept', 'Kept on this device only')
      : t('annualReview.postcard.notKept', 'This device could not keep it'),
  ];

  const save = useCallback(async () => {
    const result = await runExport(async (assertCurrent, admitOutput) => {
      const blob = await drawPostcard(side, art, { ...copy, note, address });
      assertCurrent();
      return exportPngBlob(blob, copy.name, 'lody-postcard', assertCurrent, admitOutput);
    });
    return result?.saved ?? false;
  }, [address, art, copy, note, runExport, side]);

  const noteLabel = t('annualReview.postcard.note', 'A line to yourself, a year from now');
  return (
    <section data-text-selectable {...stylex.props(after.section, after.postcard)}>
      <div {...stylex.props(after.columns, after.cardHead)}>
        <Reveal>
          <h2 {...stylex.props(after.title)}>
            <Phrase text={copy.title} />
          </h2>
        </Reveal>
        <Reveal delayed>
          <p {...stylex.props(after.body, after.soft)}>{hidden ? copy.line : copy.why}</p>
          {arrived ? (
            <p {...stylex.props(after.body, after.arrived)}>
              {t('annualReview.postcard.arrived', 'On {{date}} you wrote: “{{note}}”', {
                date: format.dayWithYear(arrived.writtenAt),
                note: arrived.text,
              })}
            </p>
          ) : null}
        </Reveal>
      </div>
      <Reveal focus>
        <div {...stylex.props(after.cardStage)}>
          <div {...stylex.props(after.card, back && after.turned)}>
            <div inert={back} {...stylex.props(after.face, after.front)}>
              <img src={art.image} alt="" draggable={false} {...stylex.props(after.art)} />
              <div {...stylex.props(after.name, art.pale && after.nameOnSky)}>
                <h3 {...stylex.props(after.nameTitle)}>{copy.name}</h3>
                <p {...stylex.props(after.nameLine)}>{copy.line}</p>
              </div>
            </div>
            <div
              inert={!back}
              {...stylex.props(
                after.face,
                after.back,
                after.backImage(`url(${JSON.stringify(paperLight)})`)
              )}
            >
              <div {...stylex.props(after.half, after.writing)}>
                <p {...stylex.props(after.summary)}>{copy.summary}</p>
                <textarea
                  aria-label={noteLabel}
                  placeholder={noteLabel}
                  maxLength={NOTE_MAX_LENGTH}
                  value={note}
                  onChange={(event) => {
                    setNote(event.target.value);
                    setKept(writeYearNote(noteOwner, event.target.value, now));
                  }}
                  {...stylex.props(after.note)}
                />
              </div>
              <div {...stylex.props(after.half, after.addressing)}>
                <div aria-hidden="true" {...stylex.props(after.stamp)}>
                  <img
                    src={art.image}
                    alt=""
                    draggable={false}
                    {...stylex.props(after.stampImage(`${art.stamp * 100}% 50%`))}
                  />
                </div>
                {address.map((line, index) => (
                  <p key={index} {...stylex.props(after.address)}>
                    {line}
                  </p>
                ))}
              </div>
            </div>
          </div>
        </div>
      </Reveal>
      <div {...stylex.props(after.actions, after.cardActions)}>
        <Button variant="primary" size="large" onClick={() => setSide(back ? 'front' : 'back')}>
          {back
            ? t('annualReview.postcard.turnBack', 'Turn it back')
            : t('annualReview.postcard.turn', 'Turn it over and write a line')}
        </Button>
        <ExportButton
          label={t('annualReview.postcard.save', 'Save as a picture')}
          doneLabel={t('annualReview.export.saved', 'Saved')}
          onExport={save}
        />
        <ExportButton
          label={t('annualReview.postcard.copyText', 'Copy as text')}
          doneLabel={t('annualReview.export.copied', 'Copied')}
          onExport={onCopyText}
        />
        <Button
          variant="secondary"
          size="large"
          aria-pressed={hidden}
          onClick={() => onHiddenChange(!hidden)}
        >
          {hidden
            ? t('annualReview.privacy.show', 'Show names and line counts')
            : t('annualReview.privacy.hide', 'Hide names and line counts')}
        </Button>
      </div>
    </section>
  );
}
