import type { SVGProps } from 'react';

/**
 * Monochrome line-art icon traced from the official tilted Lody jellyfish logo,
 * styled to sit cleanly alongside Lucide `strokeWidth={1.5}` navigation icons.
 */
export function LodyBotIcon({
  size = 16,
  strokeWidth = 1.5,
  ...props
}: SVGProps<SVGSVGElement> & { size?: number; strokeWidth?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...props}
    >
      <path d="M8.5 8.8C7.1 7.2 8.2 4.3 11.1 3.3C14.7 2.1 19 4.2 20.5 7.9C21.5 10.4 20.8 12.7 18.8 13.1C17.4 13.4 16.5 12.1 15 10.9C13.1 9.5 10.1 10.2 8.5 8.8Z" />
      <path d="M10.8 9.6C9.5 12.2 6.8 11.4 4.6 13.4C3.7 14.2 3.5 15.2 4.1 15.8" />
      <path d="M12.6 10.2C11.5 13.2 8.8 14.3 6.8 16.9C6 18 5.9 19 6.6 19.6" />
      <path d="M14.5 10.8C13.6 14.4 11.7 16.8 8.9 19.6C8.1 20.4 8.2 21.1 8.8 21.4" />
      <path d="M16.5 11.8C15.9 15.1 15.4 17.6 13.6 20.2C12.9 21.1 13.7 21.8 14.6 21.3" />
    </svg>
  );
}
