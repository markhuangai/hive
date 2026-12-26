const paths = {
  chat: 'M20 11.5a8 8 0 0 1-8 8H9l-5.5 2 1.4-5.3A8.5 8.5 0 1 1 20 11.5ZM8.5 10h7M8.5 13.5h4',
  calendar:
    'M5 5h14q2 0 2 2v12q0 2-2 2H5q-2 0-2-2V7q0-2 2-2ZM7 3v4m10-4v4M3 10h18M7 14h3m4 0h3M7 17h3',
  ticket: 'M3 5h18v5a2.5 2.5 0 0 0 0 5v4H3v-4a2.5 2.5 0 0 0 0-5ZM15 5v2m0 4v2m0 4v2',
  reviews: 'M8 5H5q-1 0-1 1v14q0 1 1 1h14q1 0 1-1V6q0-1-1-1h-3M8 3h8v4H8zm0 11 3 3 5-6',
  teams: 'M10 4h4v4h-4zM3 16h6v5H3zm12 0h6v5h-6zM12 8v4m-6 4v-4h12v4',
  agents:
    'M14 8a3.5 3.5 0 1 1-7 0 3.5 3.5 0 0 1 7 0ZM3 20a7.5 6 0 0 1 15 0M17 5a3.5 3.5 0 0 1 0 6m1 3a6 6 0 0 1 3 5',
  settings: 'M3 7h4m4 0h10M3 17h10m4 0h4M7 5h4v4H7zm6 10h4v4h-4z',
  moon: 'M20.6 13.6A9 9 0 0 1 10.4 3.4a9 9 0 1 0 10.2 10.2Z',
  sun: 'M17 12a5 5 0 1 1-10 0 5 5 0 1 1 10 0ZM12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5',
  menu: 'M4 6h16M4 12h16M4 18h16',
  info: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0ZM12 8v.3m0 3V16',
  send: 'M12 20V4m-7 7 7-7 7 7',
  insert: 'M18 18 6 6m0 10V6h10',
  next: 'm10 6 6 6-6 6',
  close: 'M6 6l12 12M6 18 18 6',
  pause: 'M8 5v14m8-14v14',
  play: 'M6 4v16l13-8Z',
  check: 'm5 12 4 4L19 6',
  history: 'M4 5v5h5M4 10a8 8 0 1 1 1.4 7M12 8v4l3 2',
  loop: 'M4 10a8 8 0 0 1 14-4l2 3m0-5v5h-5M20 14a8 8 0 0 1-14 4l-2-3m0 5v-5h5',
};

export function Icon({ name, size = 18 }: { name: keyof typeof paths; size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      aria-hidden="true"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={paths[name]} />
    </svg>
  );
}

export function RootMark({ small = false }: { small?: boolean }) {
  const count = small ? 12 : 30;
  return (
    <svg
      className="rc-mark"
      width={small ? 30 : 96}
      height={small ? 30 : 96}
      viewBox="0 0 100 100"
      aria-hidden="true"
      fill="none"
      strokeWidth={small ? 3.9 : 1.55}
    >
      {Array.from({ length: count }, (_, i) => (
        <path
          key={i}
          transform={'rotate(' + String((i * 360) / count) + ' 50 50)'}
          stroke={i % (count / 6) === 0 ? 'var(--accent)' : 'currentColor'}
          d="M50 33C73 33 82 20 70 10C58 0 31 10 31 34C31 48 40 33 50 33Z"
        />
      ))}
    </svg>
  );
}
