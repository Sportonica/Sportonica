"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Search } from "lucide-react";
import { useCity } from "@/lib/city";

// Arc look only (hidden unless html.look-arc): the home search as a sentence,
// "I want to play futsal today near Maitidevi". Each green word is a real
// <select> laid invisibly over its own text, so tapping it opens the phone's
// own picker. The area word opens the header's area picker.
const SPORTS = ["Futsal", "Cricket", "Badminton", "Basketball", "Pickleball", "Swimming"];
const KTM = "Asia/Kathmandu";

function dayKey(offset: number) {
  return new Date(Date.now() + offset * 864e5).toLocaleDateString("en-CA", { timeZone: KTM });
}

export default function ArcSentence() {
  const router = useRouter();
  const { city, area } = useCity();
  const [sport, setSport] = useState("Futsal");
  const [when, setWhen] = useState<"0" | "1">("0");
  const place = area?.name ?? city?.name ?? "you";

  function openArea() {
    window.scrollTo({ top: 0, behavior: "smooth" });
    document.querySelector<HTMLButtonElement>(".ah-pick")?.click();
  }

  return (
    <div className="arc-only arc-sentence">
      <p className="arc-sentence-t">
        I want to play{" "}
        <span className="arc-word">
          {sport.toLowerCase()}
          <select aria-label="Sport" value={sport} onChange={(e) => setSport(e.target.value)}>
            {SPORTS.map((s) => <option key={s} value={s}>{s}</option>)}
          </select>
        </span>{" "}
        <span className="arc-word">
          {when === "0" ? "today" : "tomorrow"}
          <select aria-label="Day" value={when} onChange={(e) => setWhen(e.target.value as "0" | "1")}>
            <option value="0">Today</option>
            <option value="1">Tomorrow</option>
          </select>
        </span>{" "}
        near{" "}
        <button type="button" className="arc-word" onClick={openArea} aria-label={`Area: ${place}. Change area`}>{place}</button>
      </p>
      <div className="arc-sentence-f">
        <span>Tap a word to change it</span>
        <button
          type="button"
          className="arc-sentence-go"
          onClick={() => router.push(`/create?sport=${encodeURIComponent(sport)}&date=${dayKey(Number(when))}`)}
        >
          <Search size={16} strokeWidth={2.4} /> Show grounds
        </button>
      </div>
    </div>
  );
}
