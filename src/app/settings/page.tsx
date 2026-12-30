import { getDb } from "@/db/client";
import { passwordConfigured } from "@/lib/auth";
import { backupAge, lastBackup } from "@/lib/backup";
import { SettingsForm } from "@/components/SettingsForm";
import { ThemeChoice } from "@/components/ThemeChoice";
import { TodaySections } from "@/components/TodaySections";
import { TwoStepSignIn } from "@/components/TwoStepSignIn";
import { YourData } from "@/components/YourData";
import { formatDate } from "@/lib/format";
import { audRate, getSettings } from "@/lib/settings";
import { currentTheme } from "@/lib/theme";
import { totpConfigured } from "@/lib/totp";
import { recentFailures } from "@/lib/unlock-limit";
import { SignOut } from "@/components/SignOut";
import { AddTabChoice } from "@/components/shell/AddTabChoice";

export const dynamic = "force-dynamic";

export default async function SettingsPage() {
  const db = await getDb();
  const locked = passwordConfigured();
  const [settings, rate, theme, last, wrongTries] = await Promise.all([
    getSettings(db),
    audRate(db),
    currentTheme(),
    lastBackup(db),
    locked ? recentFailures(db) : 0,
  ]);
  // The top bar says "Settings", so the page is just the form: prices, this device's theme, what Today shows, the Add button, then your data.
  return (
    <div className="max-w-xl space-y-3">
      <SettingsForm initial={settings} rate={{ audPerUsd: rate.rate, date: rate.date ? formatDate(rate.date) : null }} />
      <ThemeChoice initial={theme} />
      <TodaySections initial={settings.today} />
      <AddTabChoice />
      <YourData lastBackup={last ? backupAge(last.at) : null} />
      {locked && <TwoStepSignIn on={totpConfigured()} wrongTries={wrongTries} authSecret={!!process.env.AUTH_SECRET} />}
      {locked && <SignOut />}
    </div>
  );
}
