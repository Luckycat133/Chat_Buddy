// CheckInPanel and its entry points share this read-only decision. Never infer
// permission to write from just one historical field.
function isDateKey(value) {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const date = new Date(value + 'T00:00:00.000Z');
    return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export function getCheckInStatus(data, today = new Date().toISOString().slice(0, 10)) {
    if (!data) return 'unavailable';
    const { achievements, checkIns, points, streakDays, lastCheckIn, dailyTasks } = data;
    if (!Number.isFinite(points) || !Number.isSafeInteger(streakDays) || streakDays < 0
        || !Array.isArray(achievements)
        || !achievements.every(entry => entry && (!entry.unlockedAt || typeof entry.unlockedAt === 'string'))
        || !Array.isArray(checkIns)
        || (lastCheckIn === null ? streakDays !== 0
            : !isDateKey(lastCheckIn) || lastCheckIn > today || streakDays === 0)) {
        return 'unavailable';
    }

    const days = new Set();
    let latest = null;
    for (const row of checkIns) {
        const date = row?.date;
        if (!isDateKey(date) || date > today || days.has(date)) return 'unavailable';
        days.add(date);
        if (latest === null || date > latest) latest = date;
    }
    if (latest !== lastCheckIn) return 'unavailable';

    if (dailyTasks != null) {
        const { date, completed, progress } = dailyTasks;
        if (date !== '' && (!isDateKey(date) || date > today)) return 'unavailable';
        // Tasks from earlier days will be reset by the existing check-in flow.
        if (date === today) {
            if (!Array.isArray(completed) || !progress
                || typeof progress !== 'object' || Array.isArray(progress)) {
                return 'unavailable';
            }
            const taskLevel = progress.task_checkin;
            if (taskLevel !== undefined && taskLevel !== 0 && taskLevel !== 1) return 'unavailable';
            // A completed task is evidence, not permission to repeat a check-in.
            if ((completed.includes('task_checkin') || taskLevel === 1) && !days.has(today)) {
                return 'unavailable';
            }
        }
    }
    return lastCheckIn === today ? 'complete' : 'pending';
}
