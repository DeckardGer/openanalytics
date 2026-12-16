"use client";

import {
  Select,
  SelectGroup,
  SelectGroupLabel,
  SelectItem,
  SelectPopup,
  SelectPrimitive,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  ADDITIONAL_REPORTING_CURRENCIES,
  currencyName,
  ECB_REFERENCE_CURRENCIES,
} from "@/lib/currencies";

/**
 * Settings → General's reporting currency: the house select over the ISO
 * codes a site can report in, as "EUR - Euro".
 *
 * Two groups because they mean different things, not because fifty options
 * want dividing: the first is converted at the ECB's daily rate, the second
 * is accepted as a settlement currency with nothing converted into it. Type
 * a letter with the list open and it jumps to the first code that starts
 * with it, as the native select did.
 */

const label = (code: string) => `${code} - ${currencyName(code)}`;

const GROUPS = [
  { heading: "Converted daily", codes: ECB_REFERENCE_CURRENCIES },
  {
    heading: "Settlement only (no conversion)",
    codes: ADDITIONAL_REPORTING_CURRENCIES,
  },
];

const ITEMS = GROUPS.flatMap((group) =>
  group.codes.map((code) => ({ value: code, label: label(code) }))
);

export function ReportingCurrencySelect({
  value,
  onChange,
  disabled,
}: {
  value: string;
  onChange: (code: string) => void;
  disabled: boolean;
}) {
  // A stored code this build does not list still shows as itself.
  const items = ITEMS.some((item) => item.value === value)
    ? ITEMS
    : [{ value, label: value }, ...ITEMS];
  return (
    <Select<string>
      disabled={disabled}
      items={items}
      onValueChange={(next) => {
        if (next !== null) onChange(next);
      }}
      value={value}
    >
      <div className="flex flex-col gap-1.5">
        <SelectPrimitive.Label className="text-sm font-medium">
          Reporting currency
        </SelectPrimitive.Label>
        <SelectTrigger className="min-h-9 cursor-pointer bg-white sm:min-h-9">
          <SelectValue />
        </SelectTrigger>
      </div>
      {/* Fifty-odd codes: a dropdown of its own height under the trigger,
          not a list over the whole screen. */}
      <SelectPopup
        alignItemWithTrigger={false}
        className="max-h-[min(20rem,var(--available-height))]"
      >
        {GROUPS.map((group) => (
          <SelectGroup key={group.heading}>
            <SelectGroupLabel>{group.heading}</SelectGroupLabel>
            {group.codes.map((code) => (
              <SelectItem key={code} value={code}>
                {label(code)}
              </SelectItem>
            ))}
          </SelectGroup>
        ))}
      </SelectPopup>
    </Select>
  );
}
