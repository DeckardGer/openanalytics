/** Title case, word by word: "samsung internet" → "Samsung Internet". */
export function titleCase(value: string): string {
  return value
    .split(" ")
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
}

/** Families whose house spelling beats naive title-casing. */
const FAMILY_LABEL: Record<string, string> = {
  ios: "iOS",
  macos: "macOS",
  chromeos: "ChromeOS",
};

/**
 * A browser, OS or device family as the dashboard shows it. Stored values are
 * lowercase ("chrome", "macos") so reports and filters join on them; casing is
 * display only, and every place that shows a family uses this one spelling.
 */
export function familyLabel(value: string): string {
  if (value === "unknown") return "Other";
  return FAMILY_LABEL[value] ?? titleCase(value);
}
