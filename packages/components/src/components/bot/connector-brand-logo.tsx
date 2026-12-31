import type { ConnectorPluginId } from '@lody/shared';
import { CalendarClock, Plug } from 'lucide-react';

export function ConnectorBrandLogo({
  pluginId,
  size = 20,
}: {
  pluginId: ConnectorPluginId;
  size?: number;
}) {
  switch (pluginId) {
    case 'schedule':
      return <CalendarClock size={size} style={{ color: '#6366F1' }} />;
    case 'github':
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <path d="M12 2C6.477 2 2 6.484 2 12.017c0 4.425 2.865 8.18 6.839 9.504.5.092.682-.217.682-.483 0-.237-.008-.868-.013-1.703-2.782.605-3.369-1.343-3.369-1.343-.454-1.158-1.11-1.466-1.11-1.466-.908-.62.069-.608.069-.608 1.003.07 1.53 1.032 1.53 1.032.892 1.53 2.341 1.088 2.91.832.092-.647.35-1.088.636-1.338-2.22-.253-4.555-1.113-4.555-4.951 0-1.093.39-1.988 1.029-2.688-.103-.253-.446-1.272.098-2.65 0 0 .84-.27 2.75 1.026A9.564 9.564 0 0 1 12 6.844a9.59 9.59 0 0 1 2.504.337c1.909-1.296 2.747-1.027 2.747-1.027.546 1.379.202 2.398.1 2.651.64.7 1.028 1.595 1.028 2.688 0 3.848-2.339 4.695-4.566 4.943.359.309.678.92.678 1.855 0 1.338-.012 2.419-.012 2.747 0 .268.18.58.688.482A10.02 10.02 0 0 0 22 12.017C22 6.484 17.522 2 12 2Z" />
        </svg>
      );
    case 'linear':
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <circle cx="12" cy="12" r="9.5" stroke="#5E6AD2" strokeWidth="2" />
          <path
            d="M4.8 14.8 9.2 19.2M3.6 10.7 13.3 20.4M6.2 6.2 17.8 17.8"
            stroke="#5E6AD2"
            strokeWidth="1.9"
            strokeLinecap="round"
          />
        </svg>
      );
    case 'slack':
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <rect x="13" y="3" width="3.6" height="8.5" rx="1.8" fill="#2EB67D" />
          <circle cx="18.8" cy="9.7" r="1.8" fill="#2EB67D" />
          <rect x="12.5" y="13" width="8.5" height="3.6" rx="1.8" fill="#ECB22E" />
          <circle cx="14.3" cy="18.8" r="1.8" fill="#ECB22E" />
          <rect x="7.4" y="12.5" width="3.6" height="8.5" rx="1.8" fill="#E01E5A" />
          <circle cx="5.2" cy="14.3" r="1.8" fill="#E01E5A" />
          <rect x="3" y="7.4" width="8.5" height="3.6" rx="1.8" fill="#36C5F0" />
          <circle cx="9.7" cy="5.2" r="1.8" fill="#36C5F0" />
        </svg>
      );
    case 'gmail':
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path
            d="M3 7.2V18a1.8 1.8 0 0 0 1.8 1.8h2.2V10.6L12 14.3l5-3.7v9.2h2.2A1.8 1.8 0 0 0 21 18V7.2a2 2 0 0 0-3.2-1.6L12 9.9 6.2 5.6A2 2 0 0 0 3 7.2Z"
            fill="#EA4335"
          />
          <path d="M3 7.2V18a1.8 1.8 0 0 0 1.8 1.8H7V10.6L3 7.6V7.2Z" fill="#4285F4" />
          <path d="M21 7.2V18a1.8 1.8 0 0 1-1.8 1.8H17V10.6l4-3v-.4Z" fill="#34A853" />
        </svg>
      );
    case 'feishu':
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path
            d="M4.2 5.4c2.7 1.3 6.2 3.4 9.5 6.3l-4.2 3.2c-2.6-2.4-4.4-5.4-5.3-9.5Z"
            fill="#00D6B9"
          />
          <path
            d="M19.8 6.8c-2.8 1.5-5.9 3.6-8.7 6.4l3.5 3.6c2.6-2.8 4.4-6.1 5.2-10Z"
            fill="#3370FF"
          />
          <path
            d="M9.5 14.9 14.6 16.8c-1.8 1.5-4.3 2.5-7.4 2.8 1-1.6 1.8-3.1 2.3-4.7Z"
            fill="#1456F0"
          />
        </svg>
      );
    case 'discord':
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path
            d="M19.27 5.33A18.2 18.2 0 0 0 14.8 3.9a12.3 12.3 0 0 0-.56 1.15 16.8 16.8 0 0 0-4.48 0A12.3 12.3 0 0 0 9.2 3.9a18.3 18.3 0 0 0-4.47 1.43C1.9 9.57 1.13 13.7 1.52 17.77a18.4 18.4 0 0 0 5.5 2.79 13.5 13.5 0 0 0 1.18-1.92 11.9 11.9 0 0 1-1.85-.89c.16-.11.31-.23.46-.36a12.9 12.9 0 0 0 10.38 0c.15.13.3.25.46.36-.59.35-1.21.65-1.85.89.34.67.74 1.31 1.18 1.92a18.4 18.4 0 0 0 5.5-2.79c.46-4.72-.78-8.82-3.21-12.44ZM8.68 15.27c-1.08 0-1.97-.99-1.97-2.2 0-1.22.87-2.21 1.97-2.21 1.1 0 1.98 1 1.97 2.21 0 1.21-.87 2.2-1.97 2.2Zm6.64 0c-1.08 0-1.97-.99-1.97-2.2 0-1.22.87-2.21 1.97-2.21 1.1 0 1.98 1 1.97 2.21 0 1.21-.87 2.2-1.97 2.2Z"
            fill="#5865F2"
          />
        </svg>
      );
    case 'webhook':
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <circle cx="12" cy="6.5" r="2.8" stroke="#F59E0B" strokeWidth="2" />
          <circle cx="6.8" cy="16.5" r="2.8" stroke="#F59E0B" strokeWidth="2" />
          <circle cx="17.2" cy="16.5" r="2.8" stroke="#F59E0B" strokeWidth="2" />
          <path
            d="M10.5 8.9 7.9 13.9M13.5 8.9l2.6 5M9.6 16.5h4.8"
            stroke="#F59E0B"
            strokeWidth="2"
            strokeLinecap="round"
          />
        </svg>
      );
    default:
      return <Plug size={size} />;
  }
}
