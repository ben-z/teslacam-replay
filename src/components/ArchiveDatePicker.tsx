import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import { Icon } from "./Icon";
import "./ArchiveDatePicker.css";

const monthLabel = new Intl.DateTimeFormat("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
const shortDate = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
const fullDate = new Intl.DateTimeFormat("en-US", { dateStyle: "full", timeZone: "UTC" });

interface Props {
  dates: string[]; // unique, newest first
  value: string;
  onChange: (date: string) => void;
  emptyLabel?: string;
}

/** Archive folders use the car's calendar, independent of the viewer's timezone. */
export function ArchiveDatePicker({ dates, value, onChange, emptyLabel = "All dates" }: Props) {
  const [cursor, setCursor] = useState("");
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const targetDay = useRef<HTMLButtonElement>(null);
  const id = useId();
  const label = value ? shortDate.format(Date.parse(value)) : emptyLabel;
  const months = useMemo(() => [...new Set(dates.map((date) => date.slice(0, 7)))], [dates]);
  const available = useMemo(() => new Set(dates), [dates]);
  const date = cursor && (available.has(cursor) ? cursor : dates[0]);
  const month = date?.slice(0, 7);
  const monthIndex = months.indexOf(month);
  const first = new Date(`${month}-01T00:00:00Z`);
  const last = new Date(first);
  last.setUTCMonth(first.getUTCMonth() + 1, 0);

  useEffect(() => {
    if (!date) return;
    targetDay.current?.focus({ preventScroll: true });
    const outside = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setCursor("");
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [date]);

  function close() {
    setCursor("");
    trigger.current?.focus({ preventScroll: true });
  }

  function choose(next: string) {
    close();
    onChange(next);
  }

  function goToMonth(next: string) {
    if (!next) return;
    const days = dates.filter((day) => day.startsWith(next));
    if (days.length) setCursor(days.find((day) => day.slice(-2) <= date.slice(-2)) ?? days[days.length - 1]);
  }

  function navigate(event: KeyboardEvent) {
    if (event.key === "Escape") {
      event.preventDefault();
      close();
      return;
    }
    if (event.target !== targetDay.current) return;
    const delta: Record<string, number> = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 };
    if (event.key === "PageUp" || event.key === "PageDown") {
      event.preventDefault();
      goToMonth(months[monthIndex + (event.key === "PageUp" ? 1 : -1)]);
    } else if (delta[event.key]) {
      event.preventDefault();
      const step = delta[event.key];
      const target = new Date(Date.parse(date) + step * 86_400_000).toISOString().slice(0, 10);
      const next = step > 0 ? [...dates].reverse().find((d) => d >= target) : dates.find((d) => d <= target);
      if (next) setCursor(next);
    }
  }

  return (
    <div className="archive-picker" ref={root} onKeyDown={navigate}
      onBlur={(event) => {
        if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setCursor("");
      }}>
      <button type="button" ref={trigger} className="archive-picker-trigger" aria-expanded={Boolean(date)}
        aria-haspopup="dialog" aria-controls={date ? id : undefined} disabled={!dates.length}
        aria-label={`Archive date, ${label}`}
        onClick={() => setCursor(date ? "" : value || dates[0])}>
        <Icon name="calendar" size={17} />
        <span>{label}</span>
        <Icon name="down" size={14} />
      </button>
      {date && (
        <div id={id} role="dialog" aria-label="Choose an archive date" className="archive-picker-panel">
          <div className="archive-picker-heading">
            <button type="button" aria-label="Previous available month" disabled={monthIndex === months.length - 1}
              onClick={() => goToMonth(months[monthIndex + 1])}><Icon name="previous" /></button>
            <select aria-label="Archive month" value={month} onChange={(event) => goToMonth(event.target.value)}>
              {months.map((m) => <option key={m} value={m}>{monthLabel.format(Date.parse(`${m}-01`))}</option>)}
            </select>
            <button type="button" aria-label="Next available month" disabled={monthIndex === 0}
              onClick={() => goToMonth(months[monthIndex - 1])}><Icon name="next" /></button>
          </div>
          <div className="archive-picker-month">
            {["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"].map((label) => <span key={label} aria-hidden="true">{label}</span>)}
            {Array.from({ length: last.getUTCDate() }, (_, i) => {
              const day = `${month}-${String(i + 1).padStart(2, "0")}`;
              return (
                <button type="button" key={day} ref={date === day ? targetDay : undefined}
                  style={i ? undefined : { gridColumnStart: first.getUTCDay() + 1 }}
                  disabled={!available.has(day)} aria-pressed={day === value} tabIndex={date === day ? 0 : -1}
                  aria-label={fullDate.format(Date.parse(day))} onClick={() => choose(day)}>
                  {i + 1}
                </button>
              );
            })}
          </div>
          <button type="button" className="archive-picker-reset" onClick={() => choose("")}>{emptyLabel}</button>
        </div>
      )}
    </div>
  );
}
