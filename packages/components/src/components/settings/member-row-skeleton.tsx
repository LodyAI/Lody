import * as stylex from '@stylexjs/stylex';
import { Skeleton } from '@lody/ui/skeleton';
import { settingsSurface as surface } from './surface';

const styles = stylex.create({
  pill: { verticalAlign: 'middle' },
});

/** A member who has not arrived, in the line boxes of the real row so nothing moves. */
export function MemberRowSkeleton() {
  return (
    <div aria-hidden="true" {...stylex.props(surface.row)}>
      <div {...stylex.props(surface.rowIdentity)}>
        <Skeleton shape="circle" width={32} height={32} />
        <div {...stylex.props(surface.rowText)}>
          <div {...stylex.props(surface.rowLabel)}>
            <Skeleton inline width={112} height="0.75em" xstyle={styles.pill} />
          </div>
          <div {...stylex.props(surface.rowHelper)}>
            <Skeleton inline width={168} height="0.75em" xstyle={styles.pill} />
          </div>
        </div>
      </div>
    </div>
  );
}
