export const LOCATION_CHARS = 300;

const BACKSLASH = String.fromCharCode(92);

// A repository address or folder path in one comparable form, without sign-in details. null when there is none or it is too long.
export function normalLocation(raw: string): string | null {
  let s = raw.trim();
  if (!s) return null;
  if (/^file:[/][/]/i.test(s)) s = s.slice(7);
  const scp = /^[A-Za-z0-9._-]+@([A-Za-z0-9.-]+):(?![/][/])(.+)$/.exec(s);
  const url = /^[A-Za-z][A-Za-z0-9+.-]*:[/][/](?:[^/?#]*@)?([^/?#]+)([^?#]*)/.exec(s);
  if (scp) s = `${scp[1]!.toLowerCase()}/${scp[2]}`;
  else if (url) s = `${url[1]!.toLowerCase()}${url[2]}`;
  s = s.replaceAll(BACKSLASH, "/").replace(/[/]+$/, "").replace(/[.]git$/i, "").replace(/[/]+$/, "");
  return s && s.length <= LOCATION_CHARS ? s : null;
}

// A display name made from free text, or null when nothing usable is left.
export function tidyName(value: string, max: number): string | null {
  const name = value.replace(/[^A-Za-z0-9 ._-]+/g, " ").replace(/ {2,}/g, " ").replace(/^[ ._-]+/, "").slice(0, max).trim();
  return name || null;
}

export const lastPart = (location: string): string => location.split("/").filter(Boolean).pop() ?? "";
