const paths = {
  flow: "M5 8V3h14v5M5 16v5h14v-5M4 12h3m10 0h3m-11 1 3 3 3-3m-3 3V8",
  study: "M12 6c-3-2-6-2-10-1v14c4-1 7-1 10 1 3-2 6-2 10-1V5c-4-1-7-1-10 1Zm0 0v14",
  preview: "M3 5h18v14H3zM12 5v14M6 9h3m-3 3h3m-3 3h2m7-6h3m-3 3h3m-3 3h2",
  sidebar: "M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2ZM9 4v16M5.8 8h.5m-.5 4h.5",
  outline: "M4 5h1m4 0h11M4 12h1m4 0h11M4 19h1m4 0h11",
  search: "M17.5 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0Zm-2 5 5.5 5.5",
  marker: "m10 15-4-4 9-9 7 7-9 9-3-3ZM7 12l-4 4 5 5 4-4M5 18l-3 3h6",
  languages: "M3 5h12M9 3v2m4 0c-1 6-5 10-10 12m2-9c1 3 3.5 5.5 6 7m1 6 5-12 5 12m-8-4h6",
  chat: "M4 17a2 2 0 0 1-1-2V6a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-8l-6 4v-4ZM8 10.5h.2m3.7 0h.2m3.7 0h.2",
  note: "M12 4H5a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h13a2 2 0 0 0 2-2v-7m-11 3 1-4 8-8a2.1 2.1 0 0 1 3 3l-8 8-4 1ZM16 5l3 3",
  copy: "M10 8h9a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-9a2 2 0 0 1-2-2v-9a2 2 0 0 1 2-2ZM15 5V4a1 1 0 0 0-1-1H5a2 2 0 0 0-2 2v9a1 1 0 0 0 1 1h1",
  check: "m4 12 5 5L20 6",
  close: "m6 6 12 12M6 18 18 6",
  trash: "M3 6h18M9 6V3h6v3M6 6l1 13a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-13m-8 4v7m4-7v7",
  download: "M12 3v12m-5-5 5 5 5-5M4 16v3a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-3",
  filter: "M3 6h4m4 0h10M3 18h10m4 0h4M7 4h4v4H7zM13 16h4v4h-4z",
  page: "M14 3H6a1 1 0 0 0-1 1v16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8ZM14 3v5h5M9 13h6m-6 4h4",
  down: "m6 9 6 6 6-6",
  right: "m9 6 6 6-6 6",
  up: "m6 15 6-6 6 6",
  enter: "M20 5v9H4m5-5-5 5 5 5",
  sun: "M17 12a5 5 0 1 1-10 0 5 5 0 1 1 10 0ZM12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5",
  moon: "M20.5 14A9 9 0 0 1 10 3.5 9 9 0 1 0 20.5 14Z",
} as const;

export default function ReaderIcon({name, size = 17}: {name: keyof typeof paths; size?: number}) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="shrink-0">
    <path d={paths[name]} />
  </svg>;
}
