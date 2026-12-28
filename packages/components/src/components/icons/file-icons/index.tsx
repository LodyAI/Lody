import { FileIconContext } from './context';
import { useContext, useMemo, type ComponentType } from 'react';
import * as stylex from '@stylexjs/stylex';
import { cn } from '@lody/views/lib/cn';
import { getFileIconUrl, getFolderIconUrl } from '@/components/icons/file-icons/asset-url';
import { ICON_GLYPH_BOX_CLASS, iconSurface } from '@/components/icons/surface';
import {
  compoundExtensionMap,
  extensionMap,
  fileNameMap,
  folderNameMap,
  defaultFileIcon,
  defaultFolderIcon,
} from './mappings';

// Get the file name from a path
const getFileName = (filePath: string): string => {
  const normalized = filePath.replace(/\\/g, '/');
  const parts = normalized.split('/').filter(Boolean);
  return parts[parts.length - 1] ?? filePath;
};

// Get icon name for a file
export const getFileIconName = (filePath: string): string => {
  const fileName = getFileName(filePath).toLowerCase();

  // Check exact file name match first
  if (fileNameMap[fileName]) {
    return fileNameMap[fileName];
  }

  // Also check with original case for case-sensitive names like LICENSE
  const originalFileName = getFileName(filePath);
  if (fileNameMap[originalFileName]) {
    return fileNameMap[originalFileName];
  }

  // Check compound extensions (e.g., .d.ts, .test.ts)
  for (const [ext, icon] of Object.entries(compoundExtensionMap)) {
    if (fileName.endsWith('.' + ext)) {
      return icon;
    }
  }

  // Check simple extension
  const lastDotIndex = fileName.lastIndexOf('.');
  if (lastDotIndex !== -1) {
    const ext = fileName.slice(lastDotIndex + 1);
    if (extensionMap[ext]) {
      return extensionMap[ext];
    }
  }

  return defaultFileIcon;
};

// Get icon name for a folder
export const getFolderIconName = (folderPath: string): string => {
  const folderName = getFileName(folderPath).toLowerCase();

  if (folderNameMap[folderName]) {
    return folderNameMap[folderName];
  }

  return defaultFolderIcon;
};

interface FileIconProps {
  filePath: string;
  className?: string;
}

interface FolderIconProps {
  folderPath: string;
  className?: string;
}

export const FileIcon = ({ filePath, className = ICON_GLYPH_BOX_CLASS }: FileIconProps) => {
  const resolve = useContext(FileIconContext);
  const iconUrl = useMemo(
    () => resolve?.(filePath) ?? getFileIconUrl(getFileIconName(filePath)),
    [resolve, filePath]
  );

  return <img src={iconUrl} alt="" className={className} />;
};

/**
 * The same glyphs, drawn in `currentColor` instead of their own palette.
 *
 * These are `<img>` elements pointing at SVG files, so their colours cannot be
 * overridden — an `<img>` has no inner DOM to style. Masking is the way round
 * that: the SVG becomes the alpha channel and the element paints a flat
 * `bg-current` through it. The shapes survive, the palette does not, which is
 * the point where a mention chip wants one colour with its label.
 */
const maskStyle = (url: string): React.CSSProperties => ({
  maskImage: `url("${url}")`,
  WebkitMaskImage: `url("${url}")`,
  maskRepeat: 'no-repeat',
  WebkitMaskRepeat: 'no-repeat',
  maskPosition: 'center',
  WebkitMaskPosition: 'center',
  maskSize: 'contain',
  WebkitMaskSize: 'contain',
});

export const MonochromeFileIcon = ({
  filePath,
  className = ICON_GLYPH_BOX_CLASS,
}: FileIconProps) => {
  const pluginIcon = useContext(FileIconContext)?.(filePath);
  const iconUrl = useMemo(() => getFileIconUrl(getFileIconName(filePath)), [filePath]);
  // A favicon with an opaque background would turn into a solid square as a mask.
  if (pluginIcon) return <img src={pluginIcon} alt="" aria-hidden="true" className={className} />;
  const glyph = stylex.props(iconSurface.maskedFileGlyph);
  return (
    <span
      aria-hidden="true"
      {...glyph}
      className={cn(glyph.className, className)}
      style={maskStyle(iconUrl)}
    />
  );
};

export const MonochromeFolderIcon = ({
  folderPath,
  className = ICON_GLYPH_BOX_CLASS,
}: FolderIconProps) => {
  const iconUrl = useMemo(() => getFolderIconUrl(getFolderIconName(folderPath)), [folderPath]);
  const glyph = stylex.props(iconSurface.maskedFolderGlyph);
  return (
    <span
      aria-hidden="true"
      {...glyph}
      className={cn(glyph.className, className)}
      style={maskStyle(iconUrl)}
    />
  );
};

export const FolderIcon = ({ folderPath, className = ICON_GLYPH_BOX_CLASS }: FolderIconProps) => {
  const iconUrl = useMemo(() => {
    const iconName = getFolderIconName(folderPath);
    return getFolderIconUrl(iconName);
  }, [folderPath]);

  return <img src={iconUrl} alt="" className={className} />;
};

// Factory functions to create icon components for tree rows.
//
// These are cached by RESOLVED ICON NAME rather than by path. Two things follow,
// and both matter for the file tree:
//
//  1. Component identity is stable across tree rebuilds. Returning a fresh
//     component type per call made React unmount and remount every icon
//     whenever the parent rebuilt its tree data with the same paths, which also
//     defeated row memoization.
//  2. The cache is bounded by the icon set shipped in this package (a few
//     hundred SVG names), not by the number of files in the repository.
const folderIconComponentCache = new Map<string, ComponentType<{ className?: string }>>();

// Scope the cache to this resolver so disabling an editor releases its object URLs.
export function useFileIconFactory() {
  const resolve = useContext(FileIconContext);
  return useMemo(() => {
    const cache = new Map<string, ComponentType<{ className?: string }>>();
    return (filePath: string) => {
      const pluginIcon = resolve?.(filePath);
      const key = pluginIcon ?? getFileIconName(filePath);
      const cached = cache.get(key);
      if (cached) return cached;
      const url = pluginIcon ?? getFileIconUrl(key);
      const FileIconComponent = ({ className = ICON_GLYPH_BOX_CLASS }: { className?: string }) => (
        <img src={url} alt="" className={className} />
      );
      cache.set(key, FileIconComponent);
      return FileIconComponent;
    };
  }, [resolve]);
}

export const createFolderIconComponent = (folderPath: string) => {
  const iconName = getFolderIconName(folderPath);
  const cached = folderIconComponentCache.get(iconName);
  if (cached) {
    return cached;
  }
  const iconUrl = getFolderIconUrl(iconName);
  const FolderIconComponent = ({ className = ICON_GLYPH_BOX_CLASS }: { className?: string }) => (
    <img src={iconUrl} alt="" className={className} />
  );
  FolderIconComponent.displayName = `FolderIconComponent(${iconName})`;
  folderIconComponentCache.set(iconName, FolderIconComponent);
  return FolderIconComponent;
};

// Default icon components for TreeView fallback
export const DefaultFileIcon = ({ className = ICON_GLYPH_BOX_CLASS }: { className?: string }) => {
  const iconUrl = getFileIconUrl(defaultFileIcon);
  return <img src={iconUrl} alt="" className={className} />;
};

export const DefaultFolderIcon = ({ className = ICON_GLYPH_BOX_CLASS }: { className?: string }) => {
  const iconUrl = getFolderIconUrl(defaultFolderIcon);
  return <img src={iconUrl} alt="" className={className} />;
};
