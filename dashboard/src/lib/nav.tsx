import { forwardRef, useCallback, type CSSProperties } from "react";
import {
  Link as RouterLink,
  NavLink as RouterNavLink,
  useNavigate as useRouterNavigate,
  type LinkProps,
  type NavLinkProps,
  type NavigateOptions,
  type To,
} from "react-router-dom";
import { trpc } from "@/trpc";

/*
 * Router links and navigation that animate the page change with the View Transitions API.
 * Browsers without it, and readers who ask for reduced motion, get the plain change.
 */

export const Link = forwardRef<HTMLAnchorElement, LinkProps>(function Link(props, ref) {
  return <RouterLink ref={ref} viewTransition {...props} />;
});

export const NavLink = forwardRef<HTMLAnchorElement, NavLinkProps>(function NavLink(props, ref) {
  return <RouterNavLink ref={ref} viewTransition {...props} />;
});

export function useNavigate(): (to: To, options?: NavigateOptions) => void {
  const navigate = useRouterNavigate();
  return useCallback((to: To, options?: NavigateOptions) => navigate(to, { viewTransition: true, ...options }), [navigate]);
}

/** The view-transition-name that lets a run's or thesis's title morph between the list and its page. */
export const morph = (kind: "run" | "thesis", id: number): CSSProperties => ({ viewTransitionName: `${kind}-${id}` });

/**
 * Loads a run or thesis while the pointer is on its link, so the page is ready when the click lands
 * and the title can morph instead of the page first showing "Loading…".
 */
export function usePrefetch() {
  const utils = trpc.useUtils();
  return {
    run: (id: number) => () => void utils.runs.get.prefetch({ id }, { staleTime: 10_000 }),
    thesis: (id: number) => () => void utils.theses.get.prefetch({ id }, { staleTime: 10_000 }),
  };
}
