// Return the meeting itself without the organizer's account-selection parameters.
export function canonicalCallMeetUrl(value?: string | null): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.origin !== "https://meet.google.com" || url.username || url.password
      || !/^\/[a-z]{3}-[a-z]{4}-[a-z]{3}\/?$/.test(url.pathname)) return null;
    return url.origin + url.pathname.replace(/\/$/, "");
  } catch { return null; }
}
