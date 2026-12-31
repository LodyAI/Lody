import { Component, lazy, memo, Suspense, type ReactNode } from 'react'
import type { NextMarkdownLabels } from '@lody/components/ui/next-markdown'
import './message-text.css'

export const MAX_MARKDOWN_CHARS = 64 * 1024
export const MAX_MARKDOWN_LINES = 1000
export const MAX_MARKDOWN_TABLE_PIPES = 500

const MARKDOWN_HINT =
  /(?:^|\n)(?:#{1,6}\s|```|~~~|>|[-*+]\s|\d+\.\s|(?:-{3,}|\*{3,}|_{3,})\s*(?:\n|$)|\|.+\|)|[`*_~[]/

const LazyNextMarkdown = lazy(() => import('@lody/components/ui/next-markdown'))

export interface MessageTextProps {
  text: string
  labels: NextMarkdownLabels
  className?: string
  maxChars?: number
}

export function shouldRenderMarkdown(text: string, maxChars = MAX_MARKDOWN_CHARS): boolean {
  if (!text || text.length > maxChars || !MARKDOWN_HINT.test(text)) return false
  let lines = 1
  let pipes = 0
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code === 10) {
      lines += 1
      if (lines > MAX_MARKDOWN_LINES) return false
    } else if (code === 124) {
      pipes += 1
      if (pipes > MAX_MARKDOWN_TABLE_PIPES) return false
    }
  }
  return true
}

interface BoundaryProps {
  resetKey: string
  fallback: ReactNode
  children: ReactNode
}

class MarkdownBoundary extends Component<BoundaryProps, { failed: boolean }> {
  state = { failed: false }

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true }
  }

  componentDidUpdate(prevProps: BoundaryProps): void {
    if (this.state.failed && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ failed: false })
    }
  }

  render(): ReactNode {
    return this.state.failed ? this.props.fallback : this.props.children
  }
}

/**
 * Displays message text verbatim unless bounded, obvious Markdown syntax is
 * present, in which case `@lody/components/ui/next-markdown` is lazy-loaded
 * behind a `Suspense` and error boundary fallback.
 */
export const MessageText = memo(function MessageText({
  text,
  labels,
  className,
  maxChars = MAX_MARKDOWN_CHARS
}: MessageTextProps) {
  const plain = (
    <span className={className ? `nx-md-plain ${className}` : 'nx-md-plain'}>{text}</span>
  )
  if (!shouldRenderMarkdown(text, maxChars)) return plain
  return (
    <MarkdownBoundary resetKey={text} fallback={plain}>
      <Suspense fallback={plain}>
        <div className={className}>
          <LazyNextMarkdown text={text} labels={labels} maxChars={maxChars} />
        </div>
      </Suspense>
    </MarkdownBoundary>
  )
})
