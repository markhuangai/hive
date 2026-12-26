import Markdown, { type Components } from 'react-markdown';
import { isValidEvidenceUrl } from './handoffs';

const components: Components = {
  // Both Overview sections already have an h2.
  h1: 'h3',
  h2: 'h4',
  h3: 'h5',
  h4: 'h6',
  h5: 'h6',
  strong({ node, children }) {
    // CSS :first-child also matches emphasis preceded by plain text.
    const opening = node?.position?.start.offset === 0;
    return <strong className={opening ? 'ticket-markdown-opening' : undefined}>{children}</strong>;
  },
  a({ href, children }) {
    if (!href || !isValidEvidenceUrl(href)) return children;
    return (
      <a href={href} target="_blank" rel="noopener noreferrer">
        {children}
      </a>
    );
  },
  img({ alt }) {
    return alt;
  },
};

export function TicketMarkdown({ children }: { children: string }) {
  return (
    <div className="ticket-markdown">
      <Markdown components={components}>{children}</Markdown>
    </div>
  );
}
