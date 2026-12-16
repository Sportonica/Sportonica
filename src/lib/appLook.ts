// The native app has two looks: "canopy" (the default) and "arc" (design
// canvas, Round 11). Arc is drawn entirely by `html.look-arc` rules in
// globals.css and a few `.arc-only` blocks, so switching is just a class on
// <html>. The choice lives on this device only.

export type AppLook = "canopy" | "arc";

const KEY = "app-look";

export function readAppLook(): AppLook {
  try {
    return localStorage.getItem(KEY) === "arc" ? "arc" : "canopy";
  } catch {
    return "canopy";
  }
}

export function applyAppLook(look: AppLook = readAppLook()) {
  document.documentElement.classList.toggle("look-arc", look === "arc");
}

export function setAppLook(look: AppLook) {
  try { localStorage.setItem(KEY, look); } catch { /* private mode: this visit only */ }
  applyAppLook(look);
}
