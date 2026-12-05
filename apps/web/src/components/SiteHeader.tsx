"use client";

import { usePathname } from "next/navigation";
import { useEffect, useSyncExternalStore, type ReactNode } from "react";

// Error pages that are on screen. One at the home path (a failed home load) keeps the
// header, so the visitor still has the site navigation.
let mountedErrorPages = 0;
const listeners = new Set<() => void>();
const notify = () => listeners.forEach(listener => listener());
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Keeps the site header visible while the calling error page is mounted. */
export function useKeepSiteHeader() {
  useEffect(() => {
    mountedErrorPages++;
    notify();
    return () => { mountedErrorPages--; notify(); };
  }, []);
}

export function SiteHeader({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  // The server and hydration render read false, so the home header is hidden without script.
  const errorPage = useSyncExternalStore(subscribe, () => mountedErrorPages > 0, () => false);
  // Keep the author and background controls mounted as the header changes visibility.
  return <header className="site-header" role="banner" hidden={pathname === "/" && !errorPage}>{children}</header>;
}
