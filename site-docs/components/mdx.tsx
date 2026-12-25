import * as AccordionComponents from 'fumadocs-ui/components/accordion';
import { Callout } from 'fumadocs-ui/components/callout';
import * as FilesComponents from 'fumadocs-ui/components/files';
import * as InlineTocComponents from 'fumadocs-ui/components/inline-toc';
import * as StepsComponents from 'fumadocs-ui/components/steps';
import * as TabsComponents from 'fumadocs-ui/components/tabs';
import * as TypeTableComponents from 'fumadocs-ui/components/type-table';
import defaultMdxComponents from 'fumadocs-ui/mdx';
import type { MDXComponents } from 'mdx/types';
import type { ComponentProps } from 'react';
import { CookiePreferences } from './cookie-consent-banner';

type StaticImageLike = {
  src: string;
  width?: number;
  height?: number;
};

function isStaticImageLike(value: unknown): value is StaticImageLike {
  return (
    typeof value === 'object' &&
    value !== null &&
    'src' in value &&
    typeof (value as { src?: unknown }).src === 'string'
  );
}

function normalizeImageProps(
  src: ComponentProps<'img'>['src'] | StaticImageLike | undefined,
  props: Omit<ComponentProps<'img'>, 'src'>
) {
  if (!isStaticImageLike(src)) {
    return { src, props };
  }

  return {
    src: src.src,
    props: {
      ...props,
      width: props.width ?? src.width,
      height: props.height ?? src.height,
    },
  };
}

export function getMDXComponents(components?: MDXComponents) {
  return {
    ...defaultMdxComponents,
    ...AccordionComponents,
    Callout: (props: ComponentProps<typeof Callout>) => <Callout {...props} data-callout="" />,
    CookiePreferences,
    ...FilesComponents,
    ...InlineTocComponents,
    ...StepsComponents,
    ...TabsComponents,
    ...TypeTableComponents,
    // Page shells already render the document title as H1.
    h1: () => null,
    img: ({ ref: _ref, src, ...props }) => {
      const normalized = normalizeImageProps(src, props);
      // Prefer natural aspect ratio. Explicit width/height attrs are fine for
      // layout, but never force a mismatched CSS height that squashes the image.
      const { style, ...rest } = normalized.props;
      const safeStyle =
        style && typeof style === 'object' ? { ...style, height: style.height ?? 'auto' } : style;

      return (
        <img loading="lazy" decoding="async" src={normalized.src} {...rest} style={safeStyle} />
      );
    },
    ...components,
  } satisfies MDXComponents;
}

export const useMDXComponents = getMDXComponents;

declare global {
  type MDXProvidedComponents = ReturnType<typeof getMDXComponents> &
    typeof import('./docs-previews');
}
