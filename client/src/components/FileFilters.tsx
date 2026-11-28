import { TIME_CHIPS, TYPE_CHIPS } from "../lib/fileFilters";
import type { TimeFilter, TypeFilter } from "../lib/fileFilters";

function FilterChips<T extends string>({
  label,
  options,
  value,
  onChange,
}: {
  label: string;
  options: { value: T; label: string }[];
  value: T;
  onChange: (v: T) => void;
}) {
  return (
    <div role="group" aria-label={label} className="segmented max-w-full flex-wrap">
      {options.map((o) => {
        const active = value === o.value;
        return (
          <button
            key={o.value}
            type="button"
            aria-pressed={active}
            className="whitespace-nowrap"
            onClick={() => onChange(value === o.value && !options.some((x) => x.value === "all") ? ("all" as T) : o.value)}
          >
            {o.label}
          </button>
        );
      })}
    </div>
  );
}

export function TypeFilterChips({ value, onChange }: { value: TypeFilter; onChange: (v: TypeFilter) => void }) {
  return <FilterChips label="类型过滤" options={TYPE_CHIPS} value={value} onChange={onChange} />;
}

export function TimeFilterChips({ value, onChange }: { value: TimeFilter; onChange: (v: TimeFilter) => void }) {
  return <FilterChips label="时间过滤" options={TIME_CHIPS} value={value} onChange={onChange} />;
}
