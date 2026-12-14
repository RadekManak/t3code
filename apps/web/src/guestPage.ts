/** The page a guest link opens. It shows one shared thread to a browser with no T3 session. */
export const GUEST_PAGE_PATH = "/guest";

export function isGuestPage(): boolean {
  // The read-only snapshot viewer (fork) has no session either.
  return (
    window.location.pathname === GUEST_PAGE_PATH ||
    document.getElementById("t3-snapshot-root") !== null
  );
}
