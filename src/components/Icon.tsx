const paths = {
  grid: "M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z",
  timeline: "M3 5h12m3 0h3M3 12h3m3 0h12M3 19h9m3 0h6M9 3v4m6 3v4m-9 3v4",
  calendar: "M5 5h14q2 0 2 2v13q0 1-2 1H5q-2 0-2-2V7q0-2 2-2ZM7 3v4m10-4v4M3 10h18m-13 5h2m4 0h2",
  search: "M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 0 1 15 0Zm-2 5.5 5 5",
  refresh: "M20.5 10A8.7 8.7 0 1 0 19 17M21 4v6h-6",
  close: "m6 6 12 12M18 6 6 18",
  previous: "m15 6-6 6 6 6",
  next: "m9 6 6 6-6 6",
  down: "m6 9 6 6 6-6",
  pin: "M20 10c0 6-8 12-8 12S4 16 4 10a8 8 0 1 1 16 0Zm-5 0a3 3 0 1 1-6 0 3 3 0 1 1 6 0Z",
  film: "M5 3h14q2 0 2 2v14q0 2-2 2H5q-2 0-2-2V5q0-2 2-2ZM7 3v18M17 3v18M3 8h4m10 0h4M3 16h4m10 0h4M3 12h18",
  video: "M4 6h10q2 0 2 2v8q0 2-2 2H4q-2 0-2-2V8q0-2 2-2Zm12 4 6-3v10l-6-3",
  play: "M7 4.6a1 1 0 0 1 1.5-.8l12 7.4a1 1 0 0 1 0 1.6l-12 7.4A1 1 0 0 1 7 19.4Z",
  back: "M20 12H4m7 7-7-7 7-7",
  clock: "M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0ZM12 6v6l4 2",
  focus: "M5 4h14q2 0 2 2v12q0 2-2 2H5q-2 0-2-2V6q0-2 2-2Z",
  expand: "M3 9V3h6m6 0h6v6m0 6v6h-6m-6 0H3v-6",
  collapse: "M9 3v6H3m18 0h-6V3m0 18v-6h6M3 15h6v6",
  stats: "M3 18h18M5 14V9m7 5V4m7 10v-3",
  target: "M20 12a8 8 0 1 1-16 0 8 8 0 1 1 16 0ZM12 2v4m0 12v4M2 12h4m12 0h4m-8 0a2 2 0 1 0 4 0 2 2 0 1 0-4 0Z",
  help: "M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0ZM9 9a3 3 0 1 1 5.1 2.1C13 12 12 12.3 12 14m0 3h.01",
  external: "M10 6H5q-2 0-2 2v11q0 2 2 2h11q2 0 2-2v-5M14 3h7v7M10 14 21 3",
  check: "m4 12 5 5L20 6",
} as const;

export function Icon({ name, size = 18 }: { name: keyof typeof paths; size?: number }) {
  return (
    <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24"
      fill={name === "play" ? "currentColor" : "none"} stroke="currentColor"
      strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d={paths[name]} />
    </svg>
  );
}
