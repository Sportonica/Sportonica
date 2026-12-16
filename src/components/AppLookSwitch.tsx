"use client";

import { useEffect, useState } from "react";
import { Palette } from "lucide-react";
import { readAppLook, setAppLook, type AppLook } from "@/lib/appLook";

// App only (rendered inside Profile's .app-only list): pick between the two
// app looks. Takes effect at once, on this device.
export default function AppLookSwitch() {
  const [look, setLook] = useState<AppLook>("canopy");
  useEffect(() => {
    const id = setTimeout(() => setLook(readAppLook()), 0);
    return () => clearTimeout(id);
  }, []);

  function pick(next: AppLook) {
    setLook(next);
    setAppLook(next);
  }

  return (
    <div className="pf-hub-row app-look">
      <span className="pf-hub-row-icon"><Palette size={16} /></span>
      <span className="pf-hub-row-label">App look</span>
      <span className="app-look-seg" role="radiogroup" aria-label="App look">
        <button type="button" role="radio" aria-checked={look === "canopy"} className={look === "canopy" ? "on" : ""} onClick={() => pick("canopy")}>Canopy</button>
        <button type="button" role="radio" aria-checked={look === "arc"} className={look === "arc" ? "on" : ""} onClick={() => pick("arc")}>Arc</button>
      </span>
    </div>
  );
}
