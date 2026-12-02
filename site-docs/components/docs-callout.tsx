import { CircleCheck, CircleX, Info, Lightbulb, TriangleAlert } from 'lucide-react';
import type { ComponentProps, ReactNode } from 'react';
import { cn } from './landing-replica/utils';

/* Docs callout in the shadcn/ui Alert shape: one hairline border, no shadow or
   side stripe, a stroked icon in the type colour, a medium-weight title and a
   muted description. Keeps the Fumadocs `Callout` props so MDX is unchanged. */

type CalloutType = 'info' | 'tip' | 'warn' | 'warning' | 'error' | 'success' | 'idea';

const TONE = {
  info: { icon: Info, color: 'text-fd-info' },
  warning: { icon: TriangleAlert, color: 'text-fd-warning' },
  error: { icon: CircleX, color: 'text-fd-error' },
  success: { icon: CircleCheck, color: 'text-fd-success' },
  idea: { icon: Lightbulb, color: 'text-fd-idea' },
} as const;

const resolve = (type: CalloutType): keyof typeof TONE =>
  type === 'warn' ? 'warning' : type === 'tip' ? 'info' : type;

export function Callout({
  type = 'info',
  title,
  icon,
  children,
  className,
  ...props
}: Omit<ComponentProps<'div'>, 'title'> & {
  type?: CalloutType;
  title?: ReactNode;
  icon?: ReactNode;
}) {
  const tone = TONE[resolve(type)];
  const Icon = tone.icon;
  return (
    <div
      role="note"
      className={cn(
        'not-prose my-5 grid grid-cols-[1rem_1fr] items-start gap-x-3 gap-y-1 rounded-lg border border-fd-border bg-fd-card px-4 py-3 text-sm text-fd-card-foreground',
        className
      )}
      {...props}
    >
      <span className={cn('mt-[3px] flex size-4', tone.color)} aria-hidden="true">
        {icon ?? <Icon className="size-4" strokeWidth={2} />}
      </span>
      {title ? (
        <p className="col-start-2 m-0 font-medium leading-6 tracking-tight">{title}</p>
      ) : null}
      <div
        className={cn(
          'col-start-2 min-w-0 leading-6 text-fd-muted-foreground [&_a]:text-fd-foreground [&_a]:underline [&_a]:underline-offset-4 [&_code]:text-[0.9em] [&_li]:mt-1 [&_li]:ps-1 [&_p]:m-0 [&_p+p]:mt-2 [&_ul]:m-0 [&_ul]:list-disc [&_ul]:ps-5',
          !title && 'text-fd-foreground/85'
        )}
      >
        {children}
      </div>
    </div>
  );
}
