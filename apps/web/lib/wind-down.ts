import "server-only";

export function windingDown() {
  return process.env.TIDY_WIND_DOWN === "1";
}
