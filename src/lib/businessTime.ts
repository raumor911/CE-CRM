/** Calendario del negocio. Los meses financieros y de cobranza se cortan en esta zona, no en la del navegador. */
export const BUSINESS_TIME_ZONE = 'America/Mexico_City';

const formatter = new Intl.DateTimeFormat('en-US', {
  timeZone: BUSINESS_TIME_ZONE,
  hourCycle: 'h23',
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
});

const wallClock = (instant: Date) => {
  const parts = Object.fromEntries(formatter.formatToParts(instant).map(part => [part.type, part.value]));
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    asUtc: Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second),
  };
};

/** Fecha local del negocio (yyyy-MM-dd) de un instante. Una fecha sin hora se devuelve tal cual. */
export const businessDate = (value: Date | string): string =>
  typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : wallClock(new Date(value)).date;

/** Primer día del mes en curso según el calendario del negocio. */
export const businessPeriod = (now: Date = new Date()): string => `${businessDate(now).slice(0, 7)}-01`;

const addDays = (date: string, days: number) => {
  const next = new Date(`${date}T00:00:00Z`);
  next.setUTCDate(next.getUTCDate() + days);
  return next.toISOString().slice(0, 10);
};

/** Instante UTC de las 00:00 locales de una fecha. El desfase se calcula con la zona, nunca se fija. */
export const businessMidnightUtc = (date: string): string => {
  const target = Date.parse(`${date}T00:00:00Z`);
  let instant = target;
  for (let attempt = 0; attempt < 3; attempt++) {
    const difference = wallClock(new Date(instant)).asUtc - target;
    if (difference === 0) break;
    instant -= difference;
  }
  return new Date(instant).toISOString();
};

/** Intervalo semiabierto [inicio de startDate, inicio del día siguiente a endDate). */
export const businessRangeUtc = (startDate: string, endDate: string) => ({
  from: businessMidnightUtc(startDate),
  before: businessMidnightUtc(addDays(endDate, 1)),
});

export const monthEndDate = (period: string): string => {
  const [year, month] = period.split('-').map(Number);
  return new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
};
