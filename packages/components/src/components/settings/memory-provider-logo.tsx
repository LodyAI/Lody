import { LODY_MEMORY_PROVIDER_ID } from '@lody/shared';
import { colors } from '@lody/ui/tokens/colors.stylex';
import * as stylex from '@stylexjs/stylex';
import { Brain } from 'lucide-react';
import evermeLogo from '@/assets/everme.png';
import nowledgeLogo from '@/assets/nowledge-mem.png';
import powercontextLogo from '@/assets/powercontext.png';

const styles = stylex.create({
  logo: {
    width: '20px',
    height: '20px',
    flexShrink: 0,
    objectFit: 'contain',
    filter: 'grayscale(1)',
  },
  logoSmall: {
    width: '16px',
    height: '16px',
  },
  logoBrandColor: { filter: 'none' },
  icon: {
    flexShrink: 0,
    color: colors.secondaryLabel,
  },
  iconBrandColor: {
    color: colors.accent,
  },
});

const PROVIDER_LOGOS: Record<string, { src: string; alt: string }> = {
  'nowledge-mem': { src: nowledgeLogo, alt: 'Nowledge Mem' },
  everme: { src: evermeLogo, alt: 'EverMe' },
  powercontext: { src: powercontextLogo, alt: 'PowerContext' },
};

export function MemoryProviderLogo({
  providerId,
  brandColor,
  decorative,
  size = 'medium',
}: {
  providerId: string;
  /** Keep the mark in brand colour when it identifies the provider directly. */
  brandColor?: boolean;
  /** Set when the provider's name is already beside the mark. */
  decorative?: boolean;
  size?: 'small' | 'medium';
}) {
  if (providerId === LODY_MEMORY_PROVIDER_ID) {
    return (
      <Brain
        size={size === 'small' ? 16 : 20}
        aria-hidden={decorative ? true : undefined}
        aria-label={decorative ? undefined : 'Lody Memory'}
        role={decorative ? undefined : 'img'}
        {...stylex.props(styles.icon, brandColor && styles.iconBrandColor)}
      />
    );
  }
  const logo = PROVIDER_LOGOS[providerId];
  return logo ? (
    <img
      src={logo.src}
      alt={decorative ? '' : logo.alt}
      {...stylex.props(
        styles.logo,
        size === 'small' && styles.logoSmall,
        brandColor && styles.logoBrandColor
      )}
    />
  ) : null;
}
