'use client';

import type { VisualAnnotationReferencePayload } from '@lody/shared';
import type * as stylex from '@stylexjs/stylex';
import { VisualAnnotationReferenceCard as BaseVisualAnnotationReferenceCard } from '@lody/views/conversation/reference-cards';

type VisualAnnotationReferenceCardProps = {
  reference: VisualAnnotationReferencePayload;
  onClick?: () => void;
  className?: string;
  xstyle?: stylex.StyleXStyles;
};

export function VisualAnnotationReferenceCard(props: VisualAnnotationReferenceCardProps) {
  return <BaseVisualAnnotationReferenceCard {...props} />;
}
