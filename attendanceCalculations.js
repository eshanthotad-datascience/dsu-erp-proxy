/**
 * Calendar & remaining-class math for DSU ERP Proxy.
 * Matches dsu-paper-hub/src/lib/attendanceCalculations.js.
 */

const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

export function parseLocalDate(input) {
  if (!input) return new Date();
  if (input instanceof Date) {
    const d = new Date(input.getTime());
    d.setHours(0, 0, 0, 0);
    return d;
  }
  if (typeof input === 'string') {
    const parts = input.trim().split('T')[0].split('-');
    if (parts.length === 3) {
      const year = parseInt(parts[0], 10);
      const month = parseInt(parts[1], 10) - 1;
      const day = parseInt(parts[2], 10);
      return new Date(year, month, day, 0, 0, 0, 0);
    }
  }
  const d = new Date(input);
  d.setHours(0, 0, 0, 0);
  return d;
}

export function computeRemainingClasses({
  timetableByDay = {},
  holidays = [],
  saturdayOffRule,
  saturdayRule,
  semesterEndDate,
  startDate,
} = {}) {
  if (!semesterEndDate) return 0;

  const effectiveSaturdayRule = saturdayOffRule || saturdayRule || 'OFF_2ND_4TH';
  const endDate = parseLocalDate(semesterEndDate);
  endDate.setHours(23, 59, 59, 999);

  const cur = parseLocalDate(startDate);
  if (cur > endDate) return 0;

  const holidaySet = new Set(holidays.map((h) => (typeof h === 'string' ? h : h.date)));

  let futureCount = 0;
  const runnerDate = new Date(cur);

  while (runnerDate <= endDate) {
    const y = runnerDate.getFullYear();
    const m = String(runnerDate.getMonth() + 1).padStart(2, '0');
    const d = String(runnerDate.getDate()).padStart(2, '0');
    const dateStr = `${y}-${m}-${d}`;
    const dayOfWeek = runnerDate.getDay();

    let isHoliday = holidaySet.has(dateStr);
    if (dayOfWeek === 0) {
      isHoliday = true;
    } else if (dayOfWeek === 6) {
      if (effectiveSaturdayRule === 'OFF_ALL') {
        isHoliday = true;
      } else if (effectiveSaturdayRule === 'OFF_2ND_4TH') {
        const satIdx = Math.ceil(runnerDate.getDate() / 7);
        if (satIdx === 2 || satIdx === 4) {
          isHoliday = true;
        }
      }
    }

    if (!isHoliday) {
      const dayClasses = timetableByDay[dayOfWeek] ?? timetableByDay[DAY_NAMES[dayOfWeek]];
      if (Array.isArray(dayClasses)) {
        for (const slot of dayClasses) {
          if (slot && typeof slot === 'object') {
            if (String(slot.slotType || '').toLowerCase() === 'activity') continue;
            futureCount += Number(slot.hours) > 0 ? Number(slot.hours) : 1;
          } else {
            futureCount += 1;
          }
        }
      } else if (typeof dayClasses === 'number') {
        futureCount += dayClasses;
      } else if (dayClasses !== undefined) {
        futureCount += 1;
      }
    }

    runnerDate.setDate(runnerDate.getDate() + 1);
  }

  return futureCount;
}
