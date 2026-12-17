import type { SkillLevel } from "./types";

// Plain module, not "use client": server pages (the game page and its
// manage page) read SKILL_LEVEL_LABEL too. Imported from the client
// SkillLevelPicker it came through as a client reference, so the label
// rendered empty on those pages.
export const SKILL_LEVEL_LABEL: Record<SkillLevel, string> = {
  any: "All levels",
  beginner: "Beginner friendly",
  intermediate: "Intermediate",
  advanced: "Advanced",
};
