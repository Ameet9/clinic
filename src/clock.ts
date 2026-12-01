// A tiny clock abstraction so tests can freeze time.
let override: Date | null = null;

export function now(): Date {
  return override ? new Date(override) : new Date();
}

export function setNow(date: Date | null): void {
  override = date;
}
