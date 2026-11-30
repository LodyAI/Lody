import type { OfficialMcpTemplateId } from '@lody/shared';

const MARKS: Record<OfficialMcpTemplateId, { fill: string; ink: string; glyph: string }> = {
  context7: { fill: '#00C98D', ink: '#04281C', glyph: 'C7' },
  deepwiki: { fill: '#3B5BDB', ink: '#FFFFFF', glyph: 'DW' },
  'microsoft-learn': { fill: '#0078D4', ink: '#FFFFFF', glyph: 'ML' },
  'cloudflare-docs': { fill: '#F38020', ink: '#2B1200', glyph: 'CF' },
  linear: { fill: '#5E6AD2', ink: '#FFFFFF', glyph: 'Li' },
  sentry: { fill: '#362D59', ink: '#FFFFFF', glyph: 'Se' },
  notion: { fill: '#191919', ink: '#FFFFFF', glyph: 'N' },
  supabase: { fill: '#3ECF8E', ink: '#0B2A1C', glyph: 'Sb' },
  github: { fill: '#24292F', ink: '#FFFFFF', glyph: 'GH' },
  playwright: { fill: '#2EAD33', ink: '#FFFFFF', glyph: 'Pw' },
};

export function OfficialMcpIcon({
  templateId,
  size = 32,
}: {
  templateId: OfficialMcpTemplateId;
  size?: number;
}) {
  const mark = MARKS[templateId];
  const fontSize = mark.glyph.length > 1 ? 12.5 : 16;
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden="true" focusable="false">
      <rect width="32" height="32" rx="8" fill={mark.fill} />
      <text
        x="16"
        y="16"
        dy="0.36em"
        textAnchor="middle"
        fill={mark.ink}
        fontSize={fontSize}
        fontWeight={650}
        fontFamily="ui-sans-serif, system-ui, -apple-system, 'Segoe UI', sans-serif"
        letterSpacing="-0.3"
      >
        {mark.glyph}
      </text>
    </svg>
  );
}
