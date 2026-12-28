import { useLayoutEffect, useRef } from 'react';
import { formatRoute, type Route } from '../routing';

export function workspaceSection(route: Route) {
  if (route.kind === 'ticket' || route.kind === 'team') return 'board';
  if (route.kind === 'agent') return 'agents';
  return route.kind;
}

// Animate the incoming view in place. Keying the shell by route would reset Root drafts.
export function useScene(route: Route, ready: boolean) {
  const sheet = useRef<HTMLElement>(null);
  const previous = useRef<Route | null>(null);
  useLayoutEffect(() => {
    const main = sheet.current;
    const last = previous.current;
    previous.current = ready && main ? route : null;
    if (!ready || !main || last === route) return;
    // A ticket, run or profile can replace the whole view without changing sidebar selection.
    const changed =
      !last ||
      last.kind !== route.kind ||
      (route.kind !== 'board' && formatRoute(last) !== formatRoute(route));
    const panel =
      last?.kind === 'settings' && route.kind === 'settings' && last.section !== route.section;
    if (!changed && !panel) return;
    const scroller = main.parentElement;
    // Reporting lines restores the selected link in a child layout effect on Back.
    if (scroller && !(route.kind === 'teams' && main.contains(document.activeElement)))
      scroller.scrollTop = 0;
    const preference = window.matchMedia('(prefers-reduced-motion: reduce)');
    if (preference.matches) return;
    const target = panel ? main.querySelector('.owner-panel:not([hidden])') : main;
    if (!target) return;
    const animation = target.animate(
      panel
        ? [
            { opacity: 0, transform: 'translateY(4px)' },
            { opacity: 1, transform: 'none' },
          ]
        : [{ opacity: 0.25 }, { opacity: 1 }],
      {
        id: panel ? 'settings-panel' : 'workspace-scene',
        duration: panel ? 160 : 180,
        easing: 'cubic-bezier(0.22,1,0.36,1)',
      },
    );
    const cancel = () => {
      animation.cancel();
    };
    preference.addEventListener('change', cancel, { once: true });
    return () => {
      preference.removeEventListener('change', cancel);
      cancel();
    };
  }, [route, ready]);
  return sheet;
}
