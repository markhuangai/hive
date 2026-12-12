import type { ReactNode } from 'react';
import { formatRoute, type Route } from '../../routing';

interface WorkspaceLinkProps {
  to: Route;
  navigate: (route: Route) => void;
  children: ReactNode;
  className?: string;
  current?: boolean;
  title?: string;
}

export function WorkspaceLink({
  to,
  navigate,
  children,
  className,
  current,
  title,
}: WorkspaceLinkProps) {
  return (
    <a
      href={formatRoute(to)}
      title={title}
      className={className}
      aria-current={current ? 'page' : undefined}
      onClick={(event) => {
        if (
          event.button === 0 &&
          !event.metaKey &&
          !event.ctrlKey &&
          !event.altKey &&
          !event.shiftKey
        ) {
          event.preventDefault();
          navigate(to);
        }
      }}
    >
      {children}
    </a>
  );
}
