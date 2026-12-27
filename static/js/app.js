// DTRLog dashboard. Everything the user enters is stored in the cloud (see "CLOUD SAVING").
// The only thing kept in this browser is the theme, so the page can paint in the right colours.

const $ = id => document.getElementById(id);
const esc = s => String(s).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);

const DEFAULT_SETTINGS = {
    work_days: [1, 2, 3, 4, 5], custom_holidays: [], whole_hours: false, archived_weeks: [],
    week_overrides: {}, grace_period: 0, company_name: '', supervisor_name: '', supervisor_title: '',
    paper_size: 'a4', orientation: 'portrait', weeks_per_page: 0, signatures: 'week', sort_desc: false,
};

const PH_HOLIDAYS = [
    { date: '01-01', name: "New Year's Day" },
    { date: '04-09', name: 'Araw ng Kagitingan' },
    { date: '05-01', name: 'Labor Day' },
    { date: '06-12', name: 'Independence Day' },
    { date: '08-26', name: 'National Heroes Day' },
    { date: '11-30', name: 'Bonifacio Day' },
    { date: '12-25', name: 'Christmas Day' },
    { date: '12-30', name: 'Rizal Day' },
];

let user = {};
let profile = {};
let settings = { ...DEFAULT_SETTINGS };
let logs = [];
let weeks = [];              // derived from logs, see recompute()
let totalMinutes = 0;
let showingArchived = false;
let loaded = false;          // nothing may be saved before the cloud copy has arrived
let lastSync = 0;
let changeCount = 0;         // goes up on every local change, so a slow refresh can't undo one
let pendingDelete = null;
let holidayDraft = [];

// --- SMALL HELPERS ---
function debounce(fn, ms) {
    let timer;
    return (...args) => { clearTimeout(timer); timer = setTimeout(() => fn(...args), ms); };
}

let toastTimer;
function toast(message, isError = false) {
    const el = $('toast');
    el.textContent = message;
    el.classList.remove('hidden');
    el.classList.toggle('bg-red-600', isError);
    el.classList.toggle('bg-slate-700', !isError);
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), isError ? 6000 : 2500);
}

async function api(path, method = 'GET', body, keepalive = false) {
    const res = await fetch(path, {
        method, keepalive,
        headers: body ? { 'Content-Type': 'application/json' } : undefined,
        body: body ? JSON.stringify(body) : undefined,
    });
    if (res.status === 401) {
        location.href = '/';
        throw Object.assign(new Error('Signed out'), { status: 401 });
    }
    if (!res.ok) throw Object.assign(new Error(`Request failed (${res.status})`), { status: res.status });
    return res.json();
}

/** Disable a button while its action runs, so a slow connection can't cause double saves. */
async function busy(btn, action) {
    if (btn.disabled) return;
    btn.disabled = true;
    try {
        await action();
    } catch (e) {
        console.error(e);
        if (e.status !== 401) toast('Not saved. Check your connection and try again.', true);
    } finally {
        btn.disabled = false;
    }
}

function isoDate(d) {
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
const parseDate = iso => new Date(`${iso}T00:00:00`);

const dateFormat = new Intl.DateTimeFormat('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
const dateCache = new Map();
function formatDate(iso) {
    if (!dateCache.has(iso)) {
        const d = parseDate(iso);
        dateCache.set(iso, isNaN(d) ? String(iso) : dateFormat.format(d));
    }
    return dateCache.get(iso);
}

function formatMinutes(total) {
    const h = Math.floor(total / 60), m = Math.round(total % 60);
    if (!h && !m) return '0h';
    return [h && `${h}h`, m && `${m}m`].filter(Boolean).join(' ');
}

function cleanWeekLabel(str) {
    return (str.trim() || 'Week 1').replace(/\S+/g, w => w[0].toUpperCase() + w.slice(1).toLowerCase());
}

// --- CLOUD SAVING ---
// Settings are sent shortly after they change, and only the fields that changed, so a second
// device never overwrites something it didn't touch. Failed saves are retried until they work.
function makeSaver(path, method) {
    let pending = {}, timer, sending = false;
    const hasPending = () => Object.keys(pending).length > 0;

    async function flush() {
        clearTimeout(timer);
        if (sending || !hasPending()) return;
        const batch = pending;
        pending = {};
        sending = true;
        let retry = false;
        try {
            await api(path, method, batch, true);
        } catch (e) {
            console.error('Save failed', e);
            if (e.status >= 400 && e.status < 500) {
                if (e.status !== 401) toast('That change was not accepted, so it was not saved.', true);
            } else {
                pending = { ...batch, ...pending };
                retry = true;
                toast('Not saved yet. Retrying…', true);
            }
        }
        sending = false;
        if (retry) timer = setTimeout(flush, 5000);
        else if (hasPending()) flush();
        showSyncStatus(retry);
    }

    return {
        flush,
        isBusy: () => sending || hasPending(),
        save(patch, delay = 400) {
            if (!loaded) return toast('Still loading your data. Try again in a moment.', true);
            changeCount++;
            Object.assign(pending, patch);
            clearTimeout(timer);
            timer = setTimeout(flush, delay);
            showSyncStatus();
        },
    };
}
const settingsSaver = makeSaver('/api/settings', 'PUT');
const profileSaver = makeSaver('/api/profile', 'POST');
const isSaving = () => settingsSaver.isBusy() || profileSaver.isBusy();

function showSyncStatus(failed = false) {
    $('syncStatus').textContent = failed ? 'Not saved, retrying…' : isSaving() ? 'Saving…' : 'Saved to cloud';
}

function saveSettings(patch) {
    if (loaded) Object.assign(settings, patch);
    settingsSaver.save(patch);
}

function flushAll() { return Promise.all([settingsSaver.flush(), profileSaver.flush()]); }

// Older versions kept these only in the browser. Move them to the account once, then remove them.
const LEGACY_KEYS = {
    dtr_workdays: 'work_days', dtr_custom_holidays: 'custom_holidays', dtr_whole_hours: 'whole_hours',
    dtr_archived_weeks: 'archived_weeks', dtr_week_overrides: 'week_overrides', dtr_grace_period: 'grace_period',
    dtr_comp: 'company_name', dtr_sup: 'supervisor_name', dtr_title: 'supervisor_title',
};

async function migrateLegacy(cloud) {
    const found = Object.keys(LEGACY_KEYS).filter(k => localStorage.getItem(k) !== null);
    if (!found.length) return cloud;

    const patch = {};
    for (const legacyKey of found) {
        const key = LEGACY_KEYS[legacyKey];
        const raw = localStorage.getItem(legacyKey);
        let local = raw;
        if (!/^dtr_(comp|sup|title)$/.test(legacyKey)) {
            try { local = JSON.parse(raw); } catch { continue; }
        }
        const saved = cloud[key];
        if (key === 'archived_weeks' && Array.isArray(local)) {
            patch[key] = [...new Set([...(saved || []), ...local])];
        } else if (key === 'custom_holidays' && Array.isArray(local)) {
            const known = new Set((saved || []).map(h => h.date));
            patch[key] = [...(saved || []), ...local.filter(h => !known.has(h.date))];
        } else if (key === 'week_overrides' && local && typeof local === 'object') {
            patch[key] = { ...local, ...saved };
        } else if (saved === undefined && local !== null && local !== ''
            && !(Array.isArray(local) && !local.length)
            && !['Company Name', 'Supervisor Name', 'Supervisor Title'].includes(local)) {
            patch[key] = local;
        }
    }
    try {
        if (Object.keys(patch).length) await api('/api/settings', 'PUT', patch);
        found.forEach(k => localStorage.removeItem(k));
    } catch (e) {
        console.error('Could not move browser settings to the cloud; will retry on next load', e);
    }
    return { ...cloud, ...patch };
}

// --- LOADING ---
let lastPayload = '';

async function loadAll() {
    const startedAt = changeCount;
    const res = await fetch('/api/bootstrap');
    if (res.status === 401) { location.href = '/'; return; }
    if (!res.ok) throw new Error(`Loading failed (${res.status})`);
    const text = await res.text();
    lastSync = Date.now();
    if (loaded && (text === lastPayload || changeCount !== startedAt || isSaving())) return;
    lastPayload = text;

    const data = JSON.parse(text);
    const cloud = loaded ? data.settings : await migrateLegacy(data.settings);
    user = data.user;
    profile = data.profile;
    logs = data.logs;
    settings = { ...DEFAULT_SETTINGS, ...cloud };
    loaded = true;
    if (settings.theme) applyTheme(settings.theme);

    if (user.picture) $('userAvatar').src = user.picture;
    if (document.activeElement !== $('targetHoursInput')) $('targetHoursInput').value = profile.target_hours || '';
    renderAll();
    if (!isSaving()) showSyncStatus();
}

async function start() {
    try {
        await loadAll();
    } catch (e) {
        console.error(e);
        $('dashboard-views').innerHTML = `<div class="card p-8 text-center">
            <p class="font-semibold mb-4">Your logs couldn't be loaded. Check your connection.</p>
            <button class="btn btn-primary" onclick="busy(this, start)">Try again</button></div>`;
    }
}

// Coming back to the tab picks up changes made on another device.
document.addEventListener('visibilitychange', () => {
    if (document.hidden) { flushAll(); return; }
    const idle = !document.querySelector('.modal.active') && !isSaving();
    if (loaded && idle && Date.now() - lastSync > 15000) loadAll().catch(console.error);
});
window.addEventListener('pagehide', flushAll);
window.addEventListener('beforeunload', e => {
    if (isSaving()) { flushAll(); e.preventDefault(); }
});

async function logout() {
    await flushAll();
    location.href = '/logout';
}

// --- THEME ---
function applyTheme(theme) {
    localStorage.theme = theme;
    document.documentElement.classList.toggle('dark', theme === 'dark');
}

function toggleTheme() {
    const theme = document.documentElement.classList.contains('dark') ? 'light' : 'dark';
    applyTheme(theme);
    if (loaded) saveSettings({ theme });
}

matchMedia('(prefers-color-scheme: dark)').addEventListener('change', e => {
    if (!localStorage.theme) document.documentElement.classList.toggle('dark', e.matches);
});

// --- HOURS ---
/** "07:30 AM" -> minutes after midnight, or null for "N/A" and blanks. */
function parseTime(str) {
    const m = /^(\d{1,2}):(\d{2})\s*([AP]M)$/i.exec(str || '');
    return m ? (m[1] % 12) * 60 + +m[2] + (m[3].toUpperCase() === 'PM' ? 720 : 0) : null;
}

/** Older logs mix "7:30 AM" and "07:30 AM"; show them all the same way. */
const padTime = str => String(str || 'N/A').replace(/^(\d:)/, '0$1');

/** Net minutes for one day: trimmed to the shift, after grace period and lunch. */
function netMinutes(timeIn, timeOut, lunchMins, weekLabel) {
    const override = settings.week_overrides[weekLabel];
    let start = parseTime(timeIn), end = parseTime(timeOut);
    if (start === null || end === null) return 0;
    const shiftStart = parseTime(override?.start || profile.shift_start) ?? 450;
    let shiftEnd = parseTime(override?.end || profile.shift_end) ?? 1110;

    if (end < start) end += 1440;
    if (shiftEnd < shiftStart) shiftEnd += 1440;
    if (start <= shiftStart + settings.grace_period) start = shiftStart;
    end = Math.min(end, shiftEnd);
    if (end <= start) return 0;

    const net = Math.max(0, end - start - (override ? override.lunch : lunchMins));
    return settings.whole_hours ? Math.floor(net / 60) * 60 : net;
}

const collator = new Intl.Collator(undefined, { numeric: true });

/** Work out every total once, for the list, the progress card and the PDF to share. */
function recompute() {
    const byLabel = new Map();
    totalMinutes = 0;
    for (const log of logs) {
        const label = log.week_label || 'Uncategorized';
        if (!byLabel.has(label)) byLabel.set(label, { label, logs: [], total: 0 });
        const week = byLabel.get(label);
        const isNa = parseTime(log.time_in) === null || parseTime(log.time_out) === null;
        const ownLunch = Math.round((log.lunch_hours || 0) * 60);
        const net = netMinutes(log.time_in, log.time_out, ownLunch, label);
        week.logs.push({
            id: log.id, iso: log.date, date: formatDate(log.date), timeIn: padTime(log.time_in), timeOut: padTime(log.time_out),
            isNa, lunch: isNa ? '-' : `${settings.week_overrides[label]?.lunch ?? ownLunch}m`,
            net: isNa ? 'N/A' : formatMinutes(net),
        });
        week.total += net;
        totalMinutes += net;
    }
    weeks = [...byLabel.values()].sort((a, b) => collator.compare(a.label, b.label));
    for (const w of weeks) {
        w.archived = settings.archived_weeks.includes(w.label);
        w.search = [w.label, ...w.logs.map(l => `${l.iso} ${l.date}`)].join(' ').toLowerCase();
    }
}

// --- RENDERING ---
function renderAll() {
    recompute();
    $('userName').textContent = profile.name || user.name || 'Your name';
    $('userTitle').textContent = profile.title;
    $('wholeHoursToggle').checked = settings.whole_hours;
    $('sortBtnText').textContent = settings.sort_desc ? 'Latest first' : 'Oldest first';
    renderProgress();
    renderWeeks();
}

function renderProgress() {
    const target = Math.max(0, parseFloat($('targetHoursInput').value) || 0);
    const remaining = Math.max(0, target * 60 - totalMinutes);
    const ratio = target ? Math.min(1, totalMinutes / (target * 60)) : 0;

    $('progressHours').textContent = formatMinutes(totalMinutes);
    $('progressTarget').textContent = target ? `of ${target}h` : 'logged';
    // Rounded down so it only reads 100% when the requirement is really met.
    $('progressPercent').textContent = target ? `${Math.floor(ratio * 100)}%` : '';
    $('progressBar').style.transform = `scaleX(${ratio})`;
    $('progressRemaining').textContent = !target ? '' : remaining ? `${formatMinutes(remaining)} remaining` : 'Requirement completed';
    $('estimatedCompletionDate').textContent = !target ? 'Set a target first' : remaining ? predictCompletion(remaining) : 'Completed 🎉';
}

function predictCompletion(remaining) {
    const perDay = netMinutes(profile.shift_start, profile.shift_end, 60, '') || 480;
    const holidays = new Set([...PH_HOLIDAYS, ...settings.custom_holidays].map(h => h.date));
    let days = Math.ceil(remaining / perDay);
    const d = new Date();
    // The cap keeps the page responsive if the schedule leaves no day to work on.
    for (let i = 0; i < 7300; i++) {
        d.setDate(d.getDate() + 1);
        const iso = isoDate(d);
        if (settings.work_days.includes(d.getDay()) && !holidays.has(iso) && !holidays.has(iso.slice(5)) && --days <= 0) {
            return dateFormat.format(d);
        }
    }
    return 'More than 20 years away';
}

function renderWeeks() {
    const list = weeks.filter(w => w.archived === showingArchived);
    if (settings.sort_desc) list.reverse();
    $('dashboard-views').innerHTML = list.map(weekCard).join('') + `
        <div id="emptyMessage" class="card p-8 text-center text-slate-500 dark:text-slate-400 font-medium hidden"></div>`;
    applySearch();
}

function weekCard(week) {
    const cell = 'px-1.5 first:pl-3 sm:px-5 sm:first:pl-5 py-2.5';
    // "Mon, Sep 28, 2026" is too wide for a phone, so there it takes two lines without the year.
    const dateCell = date => {
        const [day, monthDay, year] = date.split(', ');
        return year ? `${esc(day)}<span class="hidden sm:inline">, </span><br class="sm:hidden">${esc(monthDay)}<span class="hidden sm:inline">, ${esc(year)}</span>` : esc(date);
    };
    const rows = week.logs.map(l => `
        <tr class="hover:bg-slate-50 dark:hover:bg-slate-700/40 ${l.isNa ? 'text-slate-400' : ''}">
            <td class="${cell} font-medium whitespace-nowrap">${dateCell(l.date)}</td>
            <td class="${cell} whitespace-nowrap">${esc(l.timeIn)}</td>
            <td class="${cell} whitespace-nowrap">${esc(l.timeOut)}</td>
            <td class="${cell} hidden sm:table-cell">${l.lunch}</td>
            <td class="${cell} whitespace-nowrap ${l.isNa ? '' : 'font-semibold text-slate-900 dark:text-white'}">${l.net}</td>
            <td class="py-1 pr-1 sm:pr-3 text-right whitespace-nowrap">
                <button data-act="edit" data-id="${l.id}" class="btn-icon !w-8 !h-10 sm:!w-9" title="Edit" aria-label="Edit ${esc(l.date)}"><svg class="icon"><use href="#i-edit"/></svg></button><button data-act="delete" data-id="${l.id}" class="btn-icon !w-8 !h-10 sm:!w-9 hover:text-red-600" title="Delete" aria-label="Delete ${esc(l.date)}"><svg class="icon"><use href="#i-trash"/></svg></button>
            </td>
        </tr>`).join('');

    return `<section class="week-card card overflow-hidden" data-week="${esc(week.label)}">
        <div class="px-3 sm:px-5 py-3 flex flex-wrap justify-between items-center gap-x-4 gap-y-1 border-b border-slate-200 dark:border-slate-700">
            <h2 class="font-bold text-slate-900 dark:text-white">${esc(week.label)}
                <span class="ml-2 font-semibold text-blue-600 dark:text-blue-400 tabular-nums">${formatMinutes(week.total)}</span></h2>
            <div class="flex -mx-2">
                <button data-act="shift" class="btn-week">${settings.week_overrides[week.label] ? 'Custom shift' : 'Edit shift'}</button>
                <button data-act="archive" class="btn-week">${week.archived ? 'Restore' : 'Archive'}</button>
                <button data-act="delete-week" class="btn-week hover:text-red-600">Delete</button>
            </div>
        </div>
        <div class="overflow-x-auto">
            <table class="w-full text-xs sm:text-sm text-left tabular-nums">
                <thead class="text-xs text-slate-500 dark:text-slate-400"><tr>
                    <th class="${cell}">Date</th><th class="${cell}">In</th><th class="${cell}">Out</th>
                    <th class="${cell} hidden sm:table-cell">Lunch</th><th class="${cell}">Net</th><th><span class="sr-only">Actions</span></th>
                </tr></thead>
                <tbody class="divide-y divide-slate-100 dark:divide-slate-700/60">${rows}</tbody>
            </table>
        </div>
    </section>`;
}

function applySearch() {
    const query = $('searchInput').value.trim().toLowerCase();
    const matches = new Set(weeks.filter(w => w.search.includes(query)).map(w => w.label));
    let shown = 0;
    document.querySelectorAll('.week-card').forEach(card => {
        const visible = matches.has(card.dataset.week);
        card.classList.toggle('hidden', !visible);
        if (visible) shown++;
    });
    const empty = $('emptyMessage');
    if (!empty) return;
    empty.classList.toggle('hidden', shown > 0);
    empty.textContent = query ? 'No weeks match your search.'
        : showingArchived ? 'No archived weeks.'
        : 'No logs yet. Add a daily log or a batch entry to get started.';
}
const onSearch = debounce(applySearch, 120);

function toggleSortOrder() {
    saveSettings({ sort_desc: !settings.sort_desc });
    renderAll();
}

function toggleArchiveView() {
    showingArchived = !showingArchived;
    $('archiveBtnText').textContent = showingArchived ? 'Back to logs' : 'View archive';
    renderWeeks();
}

function toggleWholeHours(checked) {
    saveSettings({ whole_hours: checked });
    renderAll();
}

function onTargetInput() {
    renderProgress();
    const target = Math.max(0, parseFloat($('targetHoursInput').value) || 0);
    if (!loaded || target === profile.target_hours) return;
    profile.target_hours = target;
    profileSaver.save({ target_hours: target }, 700);
}

$('dashboard-views').addEventListener('click', e => {
    const btn = e.target.closest('[data-act]');
    if (!btn) return;
    const label = btn.closest('[data-week]').dataset.week;
    const id = Number(btn.dataset.id);
    ({
        edit: () => openEditLog(id),
        delete: () => confirmDelete([id], `Delete ${formatDate(logs.find(l => l.id === id).date)}?`),
        shift: () => openWeekShift(label),
        archive: () => toggleWeekArchive(label),
        'delete-week': () => confirmDelete(weeks.find(w => w.label === label).logs.map(l => l.id), `Delete all of ${label}?`, label),
    })[btn.dataset.act]();
});

function toggleWeekArchive(label) {
    const archived = settings.archived_weeks;
    saveSettings({ archived_weeks: archived.includes(label) ? archived.filter(w => w !== label) : [...archived, label] });
    renderAll();
}

// --- DIALOGS ---
let returnFocus = null;

function openModal(id) {
    const modal = $(id);
    returnFocus = document.activeElement;
    setupPickers(modal);
    modal.classList.add('active');
    document.body.style.overflow = 'hidden';
}

function closeModal(id) {
    $(id).classList.remove('active');
    document.body.style.overflow = '';
    returnFocus?.focus?.({ preventScroll: true });
}

document.addEventListener('click', e => {
    if (e.target.closest('[data-close]')) closeModal(e.target.closest('.modal').id);
});
document.addEventListener('keydown', e => {
    const open = document.querySelector('.modal.active');
    if (e.key === 'Escape' && open && !document.querySelector('.flatpickr-calendar.open')) closeModal(open.id);
});

// Date and time pickers are only built when their dialog is first opened.
function setupPickers(modal) {
    const date = { altInput: true, altFormat: 'F j, Y', dateFormat: 'Y-m-d' };
    const time = { enableTime: true, noCalendar: true, dateFormat: 'h:i K' };
    for (const [selector, options] of [['.pick-date', date], ['.pick-range', { ...date, mode: 'range' }], ['.pick-time', time]]) {
        modal.querySelectorAll(`input${selector}`).forEach(el => {
            // flatpickr copies the class to the inputs it adds, so only touch originals (they have an id).
            if (el.id && !el._flatpickr) flatpickr(el, options);
        });
    }
}

function setPicker(id, value) {
    const picker = $(id)._flatpickr;
    if (value && value !== 'N/A') picker.setDate(value);
    else picker.clear();
}

// --- PROFILE ---
function openEditProfile() {
    openModal('onboardingModal');
    $('onboardName').value = profile.name || user.name || '';
    $('onboardTitle').value = profile.title || '';
    setPicker('onboardShiftStart', profile.shift_start);
    setPicker('onboardShiftEnd', profile.shift_end);
}

async function saveProfile() {
    const patch = {
        name: $('onboardName').value.trim() || user.name || '',
        title: $('onboardTitle').value.trim() || 'Intern',
        shift_start: $('onboardShiftStart').value || '07:30 AM',
        shift_end: $('onboardShiftEnd').value || '06:30 PM',
    };
    await api('/api/profile', 'POST', patch);
    changeCount++;
    Object.assign(profile, patch);
    renderAll();
    closeModal('onboardingModal');
    toast('Profile saved');
}

// --- WEEK SHIFT ---
let shiftWeek = '';

function openWeekShift(label) {
    shiftWeek = label;
    openModal('editWeekModal');
    const current = settings.week_overrides[label];
    $('targetWeekName').textContent = label;
    setPicker('weekShiftStart', current?.start || profile.shift_start);
    setPicker('weekShiftEnd', current?.end || profile.shift_end);
    $('weekLunchMins').value = current?.lunch ?? 60;
    $('resetWeekShiftBtn').classList.toggle('hidden', !current);
}

function saveWeekShift() {
    const lunch = parseFloat($('weekLunchMins').value);
    saveSettings({
        week_overrides: {
            ...settings.week_overrides,
            [shiftWeek]: {
                start: $('weekShiftStart').value || profile.shift_start,
                end: $('weekShiftEnd').value || profile.shift_end,
                lunch: lunch >= 0 ? lunch : 60,
            },
        },
    });
    renderAll();
    closeModal('editWeekModal');
}

function resetWeekShift() {
    const { [shiftWeek]: _, ...rest } = settings.week_overrides;
    saveSettings({ week_overrides: rest });
    renderAll();
    closeModal('editWeekModal');
}

// --- SCHEDULE & HOLIDAYS ---
function openCalendarModal() {
    openModal('calendarModal');
    holidayDraft = [...settings.custom_holidays];
    $('gracePeriodInput').value = settings.grace_period;
    $('workDaysCheckboxes').innerHTML = [[1, 'Mon'], [2, 'Tue'], [3, 'Wed'], [4, 'Thu'], [5, 'Fri'], [6, 'Sat'], [0, 'Sun']].map(([value, name]) => `
        <label class="flex items-center gap-2 py-2 px-3 bg-slate-100 dark:bg-slate-700 rounded-lg cursor-pointer text-sm font-semibold">
            <input type="checkbox" class="check" value="${value}" ${settings.work_days.includes(value) ? 'checked' : ''}>${name}
        </label>`).join('');
    renderHolidays();
}

function renderHolidays() {
    const row = 'flex justify-between items-center gap-3 px-3 py-2';
    $('holidayList').innerHTML = holidayDraft.map((h, i) => `
        <li class="${row} font-semibold"><span>${esc(h.name)}</span><span class="flex items-center gap-1 whitespace-nowrap">${esc(formatDate(h.date))}
            <button onclick="removeCustomHoliday(${i})" class="btn-icon !w-8 !h-8" aria-label="Remove ${esc(h.name)}"><svg class="icon"><use href="#i-x"/></svg></button></span></li>`).join('')
        + PH_HOLIDAYS.map(h => `<li class="${row} text-slate-500 dark:text-slate-400"><span>${esc(h.name)}</span><span class="whitespace-nowrap">${esc(formatDate(`2024-${h.date}`).split(', ')[1])}, yearly</span></li>`).join('');
}

function addCustomHolidays() {
    const range = $('customHolDates').value;
    if (!range) return toast('Select a date or date range first.', true);
    const [first, last = first] = range.split(' to ');
    const name = $('customHolName').value.trim() || 'Day off';
    for (const d = parseDate(first), end = parseDate(last); d <= end; d.setDate(d.getDate() + 1)) {
        const date = isoDate(d);
        if (!holidayDraft.some(h => h.date === date)) holidayDraft.push({ date, name });
    }
    holidayDraft.sort((a, b) => a.date.localeCompare(b.date));
    setPicker('customHolDates', '');
    $('customHolName').value = '';
    renderHolidays();
}

function removeCustomHoliday(index) {
    holidayDraft.splice(index, 1);
    renderHolidays();
}

function saveCalendarSettings() {
    const work_days = [...document.querySelectorAll('#workDaysCheckboxes input:checked')].map(cb => Number(cb.value));
    if (!work_days.length) return toast('Pick at least one working day.', true);
    if ($('customHolDates').value) addCustomHolidays(); // picked, but "Add" was never pressed
    saveSettings({
        work_days,
        custom_holidays: holidayDraft,
        grace_period: Math.min(240, Math.max(0, parseInt($('gracePeriodInput').value) || 0)),
    });
    renderAll();
    closeModal('calendarModal');
}

// --- ADD, EDIT, DELETE LOGS ---
$('batchRows').innerHTML = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'].map((day, i) => `
    <div class="grid grid-cols-[2.5rem_1fr_1fr_4rem] sm:grid-cols-[6rem_1fr_1fr_6rem] gap-2 items-center">
        <span class="text-sm font-semibold"><span class="sm:hidden">${day.slice(0, 3)}</span><span class="hidden sm:inline">${day}</span></span>
        <input type="text" id="bIn_${i}" class="pick-time input !px-2" aria-label="${day} time in">
        <input type="text" id="bOut_${i}" class="pick-time input !px-2" aria-label="${day} time out">
        <input type="number" id="bLunch_${i}" value="60" min="0" inputmode="numeric" class="input !px-2" aria-label="${day} lunch minutes">
    </div>`).join('');

function toggleSingleNA() {
    const isNa = $('sNa').checked;
    ['sTimeIn', 'sTimeOut'].forEach(id => {
        if (isNa) setPicker(id, '');
        // Phones show a second, native input in place of the original.
        [$(id), $(id)._flatpickr.mobileInput].forEach(el => { if (el) el.disabled = isNa; });
    });
    $('sLunch').disabled = isNa;
    $('sLunch').value = isNa ? 0 : 60;
}

function logPayload(week, date, timeIn, timeOut, lunch) {
    const isNa = !timeIn && !timeOut;
    if (isNa) { timeIn = timeOut = 'N/A'; lunch = 0; }
    return {
        week_label: week, date, time_in: timeIn, time_out: timeOut, lunch_hours: lunch / 60,
        hours: Math.round(netMinutes(timeIn, timeOut, lunch, week) / 60 * 100) / 100,
    };
}

const lunchValue = id => Math.max(0, parseFloat($(id).value) || 0);

/** Put rows the server has just saved into the list, without downloading everything again. */
function mergeLogs(saved) {
    changeCount++;
    const ids = new Set(saved.map(l => l.id));
    logs = [...logs.filter(l => !ids.has(l.id)), ...saved]
        .sort((a, b) => a.date.localeCompare(b.date) || a.id - b.id);
    renderAll();
    showSyncStatus();
}

async function submitSingleLog() {
    const date = $('sDate').value, timeIn = $('sTimeIn').value, timeOut = $('sTimeOut').value;
    if (!date) return toast('Select a date.', true);
    if (!$('sNa').checked && (!timeIn || !timeOut)) return toast('Fill in both times, or mark the day as N/A.', true);
    const log = logPayload(cleanWeekLabel($('sWeek').value), date, timeIn, timeOut, lunchValue('sLunch'));
    mergeLogs([await api('/api/logs', 'POST', log)]);
    closeModal('singleLogModal');
    toast('Log saved');
}

async function submitBatchLogs() {
    const start = $('wStartDate').value;
    if (!start) return toast('Select a start date.', true);
    const week = cleanWeekLabel($('bWeek').value);
    const batch = [];
    for (let i = 0; i < 5; i++) {
        const timeIn = $(`bIn_${i}`).value, timeOut = $(`bOut_${i}`).value;
        if (!timeIn !== !timeOut) return toast(`Day ${i + 1} has only one time filled in.`, true);
        const d = parseDate(start);
        d.setDate(d.getDate() + i);
        batch.push(logPayload(week, isoDate(d), timeIn, timeOut, lunchValue(`bLunch_${i}`)));
    }
    mergeLogs(await api('/api/logs/batch', 'POST', { logs: batch }));
    closeModal('weeklyLogModal');
    toast(`${week} saved`);
}

let editingId = null;

function openEditLog(id) {
    const log = logs.find(l => l.id === id);
    editingId = id;
    openModal('editLogModal');
    $('eWeek').value = log.week_label || '';
    setPicker('eDate', log.date);
    setPicker('eTimeIn', log.time_in);
    setPicker('eTimeOut', log.time_out);
    $('eLunch').value = Math.round((log.lunch_hours || 0) * 60);
}

async function submitEditLog() {
    const date = $('eDate').value, timeIn = $('eTimeIn').value, timeOut = $('eTimeOut').value;
    if (!date) return toast('Select a date.', true);
    if (!timeIn !== !timeOut) return toast('Fill in both times, or clear both for N/A.', true);
    const log = logPayload(cleanWeekLabel($('eWeek').value), date, timeIn, timeOut, lunchValue('eLunch'));
    mergeLogs([await api(`/api/logs/${editingId}`, 'PUT', log)]);
    closeModal('editLogModal');
    toast('Log updated');
}

function confirmDelete(ids, title, week = null) {
    pendingDelete = { ids, week };
    $('deleteTitle').textContent = title;
    openModal('deleteConfirmModal');
}

async function executeDelete() {
    const { ids, week } = pendingDelete;
    await api('/api/logs/bulk-delete', 'POST', { ids });
    changeCount++;
    logs = logs.filter(l => !ids.includes(l.id));
    // Otherwise a new week with the same name would start out archived or with the old shift.
    if (week && (settings.archived_weeks.includes(week) || settings.week_overrides[week])) {
        const { [week]: _, ...week_overrides } = settings.week_overrides;
        saveSettings({ week_overrides, archived_weeks: settings.archived_weeks.filter(w => w !== week) });
    }
    renderAll();
    closeModal('deleteConfirmModal');
    toast('Deleted');
}

start();
