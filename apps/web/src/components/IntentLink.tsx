"use client";

import Link from "next/link";
import { useEffect, useRef, useState, type ComponentProps } from "react";

type IntentLinkProps = Pick<ComponentProps<typeof Link>, "href" | "className" | "children" | "aria-label" | "aria-current"> & {
  eager?: boolean;
};

/** Prepare the full route on deliberate input. Crossing a row of links should cost no requests. */
export function IntentLink({ eager = false, ...props }: IntentLinkProps) {
  const [wanted, setWanted] = useState(false);
  const dwell = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(dwell.current), []);
  if (eager) return <Link {...props} prefetch />;
  return (
    <Link {...props} prefetch={wanted}
      onPointerEnter={() => { dwell.current = setTimeout(() => setWanted(true), 90); }}
      onPointerLeave={() => { clearTimeout(dwell.current); setWanted(false); }}
      onPointerDown={() => setWanted(true)} onFocus={() => setWanted(true)} onBlur={() => setWanted(false)} />
  );
}
