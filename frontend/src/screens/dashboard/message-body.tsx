import { Fragment, type ReactNode, useMemo } from 'react'
import { PLATFORM_URL } from '@/api/platform'
import { LINK } from '@/ui/kit'

function safeHref(raw: string | null): string | null {
  try {
    const url = new URL(raw ?? '', PLATFORM_URL)
    return raw && ['https:', 'http:', 'mailto:'].includes(url.protocol) ? url.href : null
  } catch {
    return null
  }
}

/** Rebuilds BRAIN's HTML from a few known tags, so nothing else in it reaches the page. */
function render(node: Node, key: number): ReactNode {
  if (node.nodeType === Node.TEXT_NODE) return node.textContent
  if (!(node instanceof Element)) return null
  const children = Array.from(node.childNodes).map(render)
  switch (node.tagName) {
    case 'SCRIPT':
    case 'STYLE':
      return null
    case 'BR':
      return <br key={key} />
    case 'B':
    case 'STRONG':
      return (
        <strong key={key} className="font-medium text-ink">
          {children}
        </strong>
      )
    case 'I':
    case 'EM':
      return <em key={key}>{children}</em>
    case 'UL':
    case 'OL':
      return (
        <ul key={key} className="list-disc pl-5">
          {children}
        </ul>
      )
    case 'LI':
      return <li key={key}>{children}</li>
    case 'P':
    case 'DIV':
    case 'TR':
    case 'H1':
    case 'H2':
    case 'H3':
    case 'H4':
      return <div key={key}>{children}</div>
    case 'TD':
    case 'TH':
      return <Fragment key={key}>{children} </Fragment>
    case 'A': {
      const href = safeHref(node.getAttribute('href'))
      return href ? (
        <a key={key} href={href} target="_blank" rel="noopener noreferrer" className={LINK}>
          {children}
        </a>
      ) : (
        <Fragment key={key}>{children}</Fragment>
      )
    }
    default:
      return <Fragment key={key}>{children}</Fragment>
  }
}

export function MessageBody({ html }: { html: string }) {
  const content = useMemo(
    () =>
      Array.from(new DOMParser().parseFromString(html, 'text/html').body.childNodes).map(render),
    [html],
  )
  return (
    <div className="max-h-80 space-y-2 overflow-y-auto break-words text-body text-ink-muted">
      {content}
    </div>
  )
}
