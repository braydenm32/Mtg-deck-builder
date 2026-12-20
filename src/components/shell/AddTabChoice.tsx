"use client";

import { useEffect, useState } from "react";
import { rememberAddOn, setRememberAdd } from "./add-tab";

/** Settings: one switch for "Add opens where you left off" on this device (src/components/shell/add-tab.ts). Off unless turned on. */
export function AddTabChoice() {
  const [on, setOn] = useState(false);
  useEffect(() => setOn(rememberAddOn()), []);
  return (
    <div className="overflow-hidden rounded-2xl border border-line bg-panel">
      <label className="flex min-h-16 cursor-pointer items-center justify-between gap-4 p-4">
        <span className="min-w-0">
          <span className="block font-medium">Add opens where you left off</span>
          <span className="block text-[13px] text-muted">Scan, Type a name or Import a file, whichever you used last on this device.</span>
        </span>
        <input
          type="checkbox"
          role="switch"
          checked={on}
          onChange={(e) => {
            setOn(e.target.checked);
            setRememberAdd(e.target.checked);
          }}
          className="relative h-7 w-12 shrink-0 cursor-pointer appearance-none rounded-full border border-line bg-(--panel-2) transition-colors before:absolute before:left-[3px] before:top-[3px] before:h-5 before:w-5 before:rounded-full before:bg-muted before:transition-transform checked:border-transparent checked:bg-accent checked:before:translate-x-5 checked:before:bg-white"
        />
      </label>
    </div>
  );
}
