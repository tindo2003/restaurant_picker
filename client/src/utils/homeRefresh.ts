export const ORIGINAL_HOME_PATH = '/';

export interface HomeClickLike {
  defaultPrevented: boolean;
  button: number;
  metaKey: boolean;
  altKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
}

export function isUnmodifiedPrimaryClick(event: HomeClickLike): boolean {
  return (
    !event.defaultPrevented &&
    event.button === 0 &&
    !event.metaKey &&
    !event.altKey &&
    !event.ctrlKey &&
    !event.shiftKey
  );
}

export function currentRelativeUrl(location: {
  pathname: string;
  search: string;
  hash: string;
}): string {
  return `${location.pathname}${location.search}${location.hash}`;
}

export function isOriginalHomeUrl(relativeUrl: string): boolean {
  return relativeUrl === ORIGINAL_HOME_PATH || relativeUrl === '';
}

export type HomeRefreshAction = 'reload' | 'assign' | 'ignore';

export function resolveHomeRefreshAction(
  event: HomeClickLike,
  relativeUrl: string,
): HomeRefreshAction {
  if (!isUnmodifiedPrimaryClick(event)) return 'ignore';
  return isOriginalHomeUrl(relativeUrl) ? 'reload' : 'assign';
}
