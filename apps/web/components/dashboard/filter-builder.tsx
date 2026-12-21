"use client";

import { ArrowUpDownIcon, Cancel01Icon, FilterIcon } from "hugeicons-react";
import * as React from "react";
import { useAnalyticsFilters } from "@/components/dashboard/filter-context";
import { Button } from "@/components/ui/button";
import {
  Combobox,
  ComboboxCollection,
  ComboboxEmpty,
  ComboboxGroup,
  ComboboxGroupLabel,
  ComboboxItem,
  ComboboxLabel,
  ComboboxList,
  ComboboxPopup,
  ComboboxPrimitive,
  ComboboxTrigger,
} from "@/components/ui/combobox";
import { Input } from "@/components/ui/input";
import { Popover, PopoverPopup, PopoverTrigger } from "@/components/ui/popover";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectPrimitive,
  SelectTrigger,
  SelectValue,
  selectTriggerIconClassName,
  selectTriggerVariants,
} from "@/components/ui/select";
import {
  CHANNELS,
  DIMENSION_GROUPS,
  DIMENSION_LABEL,
  DATACENTER_VALUES,
  MAX_VALUES_PER_CLAUSE,
  MAX_VALUE_LENGTH,
  canAddClause,
  describeClause,
  filterValueLabel,
  isEventDimension,
  isFixedValueDimension,
  isNegative,
  isSubstring,
  isValueAllowed,
  operatorLabel,
  operatorsFor,
  type FilterClause,
  type FilterDimension,
  type FilterOperator,
} from "@/lib/analytics-filters";
import { VISITOR_TYPES } from "@/lib/new-vs-returning";
import { cn } from "@/lib/utils";

/** The names a fixed-value dimension is picked from, instead of typed. */
function fixedValues(dimension: FilterDimension): readonly string[] {
  if (dimension === "datacenter") return DATACENTER_VALUES;
  return dimension === "visitor_type" ? VISITOR_TYPES : CHANNELS;
}

/**
 * The filter builder: the header's Filter button and the form behind it.
 *
 * A row press is still the quick way to say "this one" — and, with Alt held,
 * "not this one". The builder is for what a row cannot say: a value that is
 * not on screen, a `contains`, a second page the same visit must have
 * viewed, an event with a property. It writes the same clauses into the same
 * chip row, so the two are one filter set with two doors.
 *
 * The two pickers are the app's own, like the menus around them: "Filter by"
 * is a searchable list, because nineteen dimensions are more than a glance,
 * and "Condition" the house select. Both portal their lists over this
 * popover, which Base UI treats as one nested set, so a pick inside them is
 * not a click outside it.
 */

const fieldClass =
  "h-9 w-full rounded-xl border border-input bg-background px-3 text-sm text-foreground shadow-xs/5 outline-none transition-[border-color] placeholder:text-muted-foreground/70 focus-visible:border-ring focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring disabled:opacity-60";

/** What the value field asks for, per dimension. */
const VALUE_PLACEHOLDER: Record<FilterDimension, string> = {
  referrer_domain: "google.com",
  channel: "",
  utm_source: "newsletter",
  utm_medium: "email",
  utm_campaign: "spring-launch",
  utm_term: "analytics",
  utm_content: "hero-button",
  country: "DE (two-letter code)",
  city: "Berlin",
  device_type: "desktop, mobile or tablet",
  browser: "chrome",
  os: "macos",
  visitor_type: "",
  datacenter: "",
  entry_page: "/pricing",
  exit_page: "/pricing",
  page: "/pricing",
  hostname: "app.example.com",
  event: "signup",
};

/**
 * The one sentence under the form that says what the clause will select.
 * It exists because of the negative case: "Page is not /pricing" reads as
 * "pages other than /pricing", and it means the visits that never saw it.
 */
function meaning(dimension: FilterDimension, operator: FilterOperator): string {
  const negative = isNegative(operator);
  if (dimension === "datacenter") {
    return negative
      ? "Exclude visits with any event from the selected hosting networks."
      : "Show visits with at least one event from the selected hosting networks.";
  }
  const fragment = isSubstring(operator)
    ? " Matching ignores case and looks anywhere in the value."
    : " The match is exact.";
  if (dimension === "page" || dimension === "hostname") {
    return (
      (negative
        ? "Keeps the visits that never viewed it, not the visits that also viewed something else."
        : "Keeps the visits that viewed it at least once. Every other page they viewed still shows.") +
      fragment
    );
  }
  if (dimension === "event") {
    return (
      (negative
        ? "Keeps the visits that never fired it."
        : "Keeps the visits that fired it at least once.") + fragment
    );
  }
  return (
    (negative
      ? "Keeps the visits whose value is none of these."
      : "Keeps the visits whose value is any of these.") + fragment
  );
}

const pickerLabelClass = "text-xs font-medium text-muted-foreground";
/** The pickers stand as tall as the value field beside them. */
const pickerTriggerClass = "min-h-9 sm:min-h-9 cursor-pointer";

type DimensionGroup = { value: string; items: FilterDimension[] };

/**
 * "Filter by": the house combobox as a searchable select. The trigger shows
 * the dimension; the list opens with a search field on top, and what is typed
 * narrows the nineteen to the ones whose name has it, under the heading each
 * belongs to.
 */
function DimensionPicker({
  groups,
  value,
  onChange,
}: {
  groups: DimensionGroup[];
  value: FilterDimension;
  onChange: (value: FilterDimension) => void;
}) {
  return (
    <Combobox<FilterDimension>
      autoHighlight
      itemToStringLabel={(entry) => DIMENSION_LABEL[entry]}
      items={groups}
      onValueChange={(next) => {
        if (next !== null) onChange(next);
      }}
      value={value}
    >
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        <ComboboxLabel className={pickerLabelClass}>Filter by</ComboboxLabel>
        <ComboboxTrigger
          className={cn(selectTriggerVariants(), "min-w-0", pickerTriggerClass)}
        >
          <span className="flex-1 truncate">{DIMENSION_LABEL[value]}</span>
          <ArrowUpDownIcon
            aria-hidden="true"
            className={selectTriggerIconClassName}
          />
        </ComboboxTrigger>
      </div>
      <ComboboxPopup aria-label="Filter by" className="w-60">
        <div className="border-b border-border p-1.5">
          <ComboboxPrimitive.Input
            aria-label="Search filters"
            placeholder="Search filters"
            render={<Input nativeInput size="sm" />}
          />
        </div>
        <ComboboxEmpty>No filter matches that.</ComboboxEmpty>
        <ComboboxList>
          {(group: DimensionGroup) => (
            <ComboboxGroup items={group.items} key={group.value}>
              <ComboboxGroupLabel>{group.value}</ComboboxGroupLabel>
              <ComboboxCollection>
                {(entry: FilterDimension) => (
                  <ComboboxItem key={entry} value={entry}>
                    {DIMENSION_LABEL[entry]}
                  </ComboboxItem>
                )}
              </ComboboxCollection>
            </ComboboxGroup>
          )}
        </ComboboxList>
      </ComboboxPopup>
    </Combobox>
  );
}

/** "Condition": the house select over the operators a dimension takes. */
function OperatorPicker({
  dimension,
  value,
  onChange,
}: {
  dimension: FilterDimension;
  value: FilterOperator;
  onChange: (value: FilterOperator) => void;
}) {
  const items = operatorsFor(dimension).map((entry) => ({
    value: entry,
    label: operatorLabel(dimension, entry),
  }));
  return (
    <Select<FilterOperator>
      items={items}
      onValueChange={(next) => {
        if (next !== null) onChange(next);
      }}
      value={value}
    >
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        <SelectPrimitive.Label className={pickerLabelClass}>
          Condition
        </SelectPrimitive.Label>
        <SelectTrigger className={cn("min-w-0", pickerTriggerClass)}>
          <SelectValue />
        </SelectTrigger>
      </div>
      <SelectPopup>
        {items.map((item) => (
          <SelectItem key={item.value} value={item.value}>
            {item.label}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}

function FilterForm({ onAdded }: { onAdded: () => void }) {
  const { clauses, dimensions, addClause } = useAnalyticsFilters();
  const groups = DIMENSION_GROUPS.map((group) => ({
    label: group.label,
    dimensions: group.dimensions.filter((dimension) =>
      dimensions.includes(dimension)
    ),
  })).filter((group) => group.dimensions.length > 0);
  const first = groups[0]?.dimensions[0] ?? "referrer_domain";

  const [dimension, setDimension] = React.useState<FilterDimension>(first);
  const [operator, setOperator] = React.useState<FilterOperator>("is");
  /** Values already confirmed with Enter; the field holds the next one. */
  const [values, setValues] = React.useState<string[]>([]);
  const [draft, setDraft] = React.useState("");
  const [propertyKey, setPropertyKey] = React.useState("");
  const [propertyValue, setPropertyValue] = React.useState("");
  // The one empty value worth asking for: no source at all, which the
  // report calls Direct. It has its own checkbox, because nobody types "".
  const [direct, setDirect] = React.useState(false);

  const pickDimension = (next: FilterDimension) => {
    setDimension(next);
    // A channel has no `contains`; fall back rather than hold an operator
    // the dimension does not take.
    if (!operatorsFor(next).includes(operator)) setOperator("is");
    setValues([]);
    setDraft("");
    setDirect(false);
    setPropertyKey("");
    setPropertyValue("");
  };

  const full = !canAddClause(clauses, dimension);
  const typed = draft.trim();
  /** Everything the clause would carry: the confirmed values and the draft. */
  const pending = [
    ...new Set([...values, ...(typed === "" ? [] : [typed])]),
  ].filter((value) => isValueAllowed(dimension, operator, value));
  const offersEmpty =
    !isSubstring(operator) &&
    !isEventDimension(dimension) &&
    !isFixedValueDimension(dimension);
  const clauseValues = [...(direct && offersEmpty ? [""] : []), ...pending].slice(
    0,
    MAX_VALUES_PER_CLAUSE
  );
  const propertyReady = propertyKey.trim() === "" || propertyValue !== "";
  const canSubmit = clauseValues.length > 0 && propertyReady && !full;

  const confirmDraft = () => {
    if (typed === "" || !isValueAllowed(dimension, operator, typed)) return;
    if (!values.includes(typed) && values.length < MAX_VALUES_PER_CLAUSE) {
      setValues([...values, typed]);
    }
    setDraft("");
  };

  const submit = () => {
    if (!canSubmit) return;
    const clause: FilterClause = {
      dimension,
      operator,
      values: clauseValues,
      ...(dimension === "event" && propertyKey.trim() !== ""
        ? { where: { key: propertyKey.trim(), value: propertyValue } }
        : {}),
    };
    addClause(clause);
    setValues([]);
    setDraft("");
    setDirect(false);
    setPropertyKey("");
    setPropertyValue("");
    onAdded();
  };

  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <div className="flex gap-2">
        <DimensionPicker
          groups={groups.map((group) => ({
            value: group.label,
            items: [...group.dimensions],
          }))}
          onChange={pickDimension}
          value={dimension}
        />
        <OperatorPicker
          dimension={dimension}
          onChange={setOperator}
          value={operator}
        />
      </div>

      {isFixedValueDimension(dimension) ? (
        <div className="flex flex-wrap gap-1.5">
          {fixedValues(dimension).map((channel) => {
            const on = values.includes(channel);
            return (
              <button
                aria-pressed={on}
                className={cn(
                  "h-7 cursor-pointer rounded-full border px-2.5 text-xs outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/50",
                  on
                    ? "border-foreground bg-foreground text-background"
                    : "border-border bg-card hover:bg-accent/40"
                )}
                key={channel}
                onClick={() =>
                  setValues(
                    on
                      ? values.filter((value) => value !== channel)
                      : [...values, channel]
                  )
                }
                type="button"
              >
                {filterValueLabel(dimension, channel)}
              </button>
            );
          })}
        </div>
      ) : (
        <label className="flex flex-col gap-1.5">
          <span className="text-xs font-medium text-muted-foreground">
            {isSubstring(operator) ? "Text" : "Value"}
          </span>
          <input
            autoComplete="off"
            className={fieldClass}
            maxLength={MAX_VALUE_LENGTH}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              // Enter with something typed confirms that value and leaves
              // the field ready for another: values of one filter are an OR.
              // Enter on an empty field submits the form as usual.
              if (event.key === "Enter" && typed !== "") {
                event.preventDefault();
                confirmDraft();
              }
            }}
            placeholder={VALUE_PLACEHOLDER[dimension]}
            spellCheck={false}
            value={draft}
          />
          {values.length > 0 ? (
            <span className="flex flex-wrap gap-1">
              {values.map((value) => (
                <span
                  className="flex h-6 items-center gap-1 rounded-full bg-secondary pl-2 pr-1 text-xs"
                  key={value}
                >
                  <span className="max-w-40 truncate">{value}</span>
                  <button
                    aria-label={`Remove ${value}`}
                    className="flex size-4 cursor-pointer items-center justify-center rounded-full text-muted-foreground outline-none hover:bg-black/10 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
                    onClick={() =>
                      setValues(values.filter((entry) => entry !== value))
                    }
                    type="button"
                  >
                    <Cancel01Icon className="size-3" />
                  </button>
                </span>
              ))}
            </span>
          ) : null}
          <span className="text-xs leading-5 text-muted-foreground">
            Press Enter to add another value. Any one of them matches.
          </span>
        </label>
      )}

      {offersEmpty ? (
        <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
          <input
            checked={direct}
            className="size-3.5 cursor-pointer accent-foreground"
            onChange={(event) => setDirect(event.target.checked)}
            type="checkbox"
          />
          {dimension === "referrer_domain"
            ? "Include Direct (no source)"
            : "Include visits with no value"}
        </label>
      ) : null}

      {dimension === "event" ? (
        <div className="flex flex-col gap-1.5">
          <span className="text-xs font-medium text-muted-foreground">
            With a property (optional)
          </span>
          <div className="flex gap-2">
            <input
              aria-label="Property name"
              autoComplete="off"
              className={fieldClass}
              maxLength={64}
              onChange={(event) => setPropertyKey(event.target.value)}
              placeholder="plan"
              spellCheck={false}
              value={propertyKey}
            />
            <input
              aria-label="Property value"
              autoComplete="off"
              className={fieldClass}
              maxLength={MAX_VALUE_LENGTH}
              onChange={(event) => setPropertyValue(event.target.value)}
              placeholder="pro"
              spellCheck={false}
              value={propertyValue}
            />
          </div>
        </div>
      ) : null}

      <p className="text-xs leading-5 text-muted-foreground">
        {full
          ? isEventDimension(dimension) && clauses.length < 10
            ? "Four filters on pages, hostnames and events is the most one view takes. Remove one to add another."
            : "Ten filters is the most one view takes. Remove one to add another."
          : meaning(dimension, operator)}
      </p>

      <Button disabled={!canSubmit} size="sm" type="submit">
        Add filter
      </Button>
    </form>
  );
}

/**
 * The header's Filter button. It wears the Compare toggle's shape and its
 * pressed state, because both say the same kind of thing about the screen:
 * the numbers below are not the plain ones.
 */
export function FilterButton() {
  const { enabled, active, clauses, removeClause, clearFilters } =
    useAnalyticsFilters();
  const [open, setOpen] = React.useState(false);
  if (!enabled) return null;

  return (
    <Popover onOpenChange={setOpen} open={open}>
      <PopoverTrigger
        className={cn(
          "flex h-8 cursor-pointer select-none items-center gap-1.5 rounded-full border px-3 text-sm shadow-xs outline-none transition-[background-color,color,border-color,scale] duration-150 focus-visible:ring-2 focus-visible:ring-ring/50 active:scale-[0.97]",
          active
            ? "border-foreground bg-foreground text-background hover:bg-foreground/90"
            : "border-border bg-card hover:bg-accent/40"
        )}
      >
        <FilterIcon aria-hidden="true" className="size-3.5" />
        Filter
        {active ? (
          <span className="tabular-nums opacity-80">{clauses.length}</span>
        ) : null}
      </PopoverTrigger>
      <PopoverPopup
        align="end"
        className="w-80 max-w-[calc(100vw-2rem)]"
        side="bottom"
      >
        {open ? (
          <div className="flex flex-col gap-4">
            {active ? (
              <div className="flex flex-col gap-1.5">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-medium text-muted-foreground">
                    Showing visits where
                  </span>
                  <button
                    className="cursor-pointer text-xs text-muted-foreground underline-offset-2 outline-none hover:text-foreground hover:underline focus-visible:underline"
                    onClick={clearFilters}
                    type="button"
                  >
                    Clear all
                  </button>
                </div>
                <ul className="flex flex-col gap-1">
                  {clauses.map((clause, index) => (
                    <li
                      className="flex items-start justify-between gap-2 rounded-xl bg-secondary/60 py-1.5 pl-3 pr-1.5 text-sm"
                      // The sentence is the clause; two identical ones cannot
                      // both be in the set.
                      key={describeClause(clause)}
                    >
                      <span className="min-w-0 break-words leading-5">
                        {index > 0 ? (
                          <span className="text-muted-foreground">and </span>
                        ) : null}
                        {describeClause(clause)}
                      </span>
                      <button
                        aria-label={`Remove filter: ${describeClause(clause)}`}
                        className="flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-full text-muted-foreground outline-none hover:bg-black/10 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
                        onClick={() => removeClause(index)}
                        type="button"
                      >
                        <Cancel01Icon className="size-3" />
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
            <FilterForm onAdded={() => {}} />
          </div>
        ) : null}
      </PopoverPopup>
    </Popover>
  );
}
