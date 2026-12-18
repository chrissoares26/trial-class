const timeZone = 'Europe/Berlin';
const weekdayClasses = [
  ['07:00', 'Gi'], ['08:30', 'NoGi'], ['18:00', 'NoGi'], ['19:30', 'Gi'],
];

// Weekly timetable published at https://www.vibesbjj.de/en.php.
const timetable = {
  1: weekdayClasses,
  3: [['07:00', 'NoGi'], ['08:30', 'Gi'], ['17:00', 'Gi', true], ['18:00', 'Gi'], ['19:30', 'NoGi']],
  5: weekdayClasses,
};
const localDate = new Intl.DateTimeFormat('sv-SE', { timeZone });
const localHour = new Intl.DateTimeFormat('en-GB', { timeZone, hour: 'numeric', hourCycle: 'h23' });

export function oberurselDate(now) {
  return localDate.format(now);
}

export function upcomingSessions(now) {
  const firstDay = new Date(`${oberurselDate(now)}T12:00:00Z`);
  const sessions = [];
  for (let day = 0; day < 14; day++) {
    const date = new Date(firstDay.getTime() + day * 86_400_000);
    const dateKey = date.toISOString().slice(0, 10);
    // All published sessions occur after the overnight daylight-saving transition.
    const offsetHours = Number(localHour.format(date)) - 12;
    for (const [time, style, children = false] of timetable[date.getUTCDay()] ?? []) {
      sessions.push({
        id: `${dateKey}-${time.replace(':', '')}`,
        start: Date.parse(`${dateKey}T${time}:00Z`) - offsetHours * 3_600_000,
        style,
        children,
      });
    }
  }
  return sessions;
}

export function sessionLabel(session, language) {
  const date = new Intl.DateTimeFormat(language === 'de' ? 'de-DE' : 'en-GB', {
    timeZone, weekday: 'short', day: 'numeric', month: 'short',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).format(session.start);
  const group = language === 'de'
    ? (session.children ? 'Kinder' : 'Erwachsene')
    : (session.children ? 'Children' : 'Adults');
  return `${date} · ${session.style} ${group}`;
}
