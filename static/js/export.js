// PDF export. Builds a real PDF (sharp text, exact paper size) instead of printing the web page,
// so the result is the same on every phone and computer. Loaded before app.js; uses its globals.

const PAPERS = { a4: [210, 297], letter: [215.9, 279.4], long: [215.9, 330.2], legal: [215.9, 355.6], a5: [148, 210] };
const HEADER_H = 29, FOOTER_H = 6;       // mm
const SIZE = { title: 6.5, head: 6, row: 5.6, total: 6.4, sig: 21, gap: 6 }; // mm at 100%
const MIN_SCALE_AUTO = 0.85, MIN_SCALE = 0.7; // smallest text: about 7.5pt, or 6.3pt when a count is chosen

let logoImage = null;    // { data, w, h } ready for the PDF, or null
let jsPdfLoading = null;

// --- LAYOUT ---
function planExport(selected, opts) {
    const [short, tall] = PAPERS[opts.paper_size];
    const [W, H] = opts.orientation === 'landscape' ? [tall, short] : [short, tall];
    const margin = short < 200 ? 9 : 12;
    const top = margin + HEADER_H;
    const contentW = W - margin * 2;
    const signEachWeek = opts.signatures === 'week';
    const avail = H - margin - FOOTER_H - top - (signEachWeek ? 0 : SIZE.sig);
    const cap = opts.weeks_per_page || Infinity;

    const height = (rows, isLast, s) =>
        (SIZE.title + SIZE.head + rows * SIZE.row + (isLast ? SIZE.total + (signEachWeek ? SIZE.sig : 0) : 0)) * s;

    // A week is kept whole. Only one too long for a page is split, repeating its table heading.
    function blocksFor(s) {
        const blocks = [];
        for (const week of selected) {
            let rest = week.logs, part = 0;
            while (height(rest.length, true, s) > avail && rest.length > 1) {
                const fit = Math.max(1, Math.floor((avail / s - SIZE.title - SIZE.head) / SIZE.row));
                const take = Math.min(fit, rest.length - 1);
                blocks.push({ week, rows: rest.slice(0, take), part: part++, isLast: false, h: height(take, false, s) });
                rest = rest.slice(take);
            }
            blocks.push({ week, rows: rest, part, isLast: true, h: height(rest.length, true, s) });
        }
        return blocks;
    }

    function pack(s, cols) {
        const blocks = blocksFor(s), gap = SIZE.gap * s, pages = [];
        let page = null, y = 0, count = 0;
        for (let i = 0; i < blocks.length;) {
            if (!page || count >= cap) { page = []; pages.push(page); y = 0; count = 0; }
            const row = blocks.slice(i, i + Math.min(cols, cap - count));
            const rowH = Math.max(...row.map(b => b.h));
            if (page.length && y + rowH > avail + 0.01) { page = null; continue; }
            row.forEach((block, col) => page.push({ block, col, y: top + y }));
            y += rowH + gap;
            count += row.length;
            i += row.length;
        }
        return { pages, scale: s, cols };
    }

    // Fewest pages wins, then the chosen number of weeks, then the largest text and fewest columns.
    const fullest = plan => (opts.weeks_per_page ? Math.max(...plan.pages.map(p => p.length)) : 0);
    const colGap = 6;
    const twoColumns = (contentW - colGap) / 2 >= 88 && (opts.orientation === 'landscape' || opts.weeks_per_page >= 4);
    let best = null;
    for (let s = 100; s >= (opts.weeks_per_page ? MIN_SCALE : MIN_SCALE_AUTO) * 100; s -= 2.5) {
        for (const cols of twoColumns ? [1, 2] : [1]) {
            const plan = pack(s / 100, cols);
            const fewer = best ? best.pages.length - plan.pages.length : 1;
            if (fewer > 0 || (fewer === 0 && fullest(plan) > fullest(best))) best = plan;
        }
    }
    const colW = (contentW - colGap * (best.cols - 1)) / best.cols;
    return { ...best, W, H, margin, top, contentW, colW, colGap, signEachWeek };
}

// --- DRAWING ---
/** The PDF's built-in font covers Western European text, so ñ and é work; strip accents beyond that. */
function pdfText(value) {
    return [...String(value ?? '')].map(c => {
        if (c.charCodeAt(0) < 256 || '–—‘’“”•…€™'.includes(c)) return c;
        const plain = c.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
        return plain.charCodeAt(0) < 256 ? plain : '?';
    }).join('');
}

function buildPdf(selected, opts) {
    const plan = planExport(selected, opts);
    const { W, H, margin, contentW, colW, scale: s } = plan;
    const doc = new jspdf.jsPDF({ unit: 'mm', format: [W, H], orientation: W > H ? 'landscape' : 'portrait', compress: true });
    doc.setProperties({ title: 'Daily Time Record', author: pdfText(profile.name) });
    doc.viewerPreferences({ PrintScaling: 'None', PickTrayByPDFSize: true });

    function text(value, x, y, { size = 9, bold = false, align = 'left', color = 30, maxW } = {}) {
        const str = pdfText(value);
        doc.setFont('helvetica', bold ? 'bold' : 'normal').setFontSize(size).setTextColor(color);
        const width = doc.getTextWidth(str);
        if (maxW && width > maxW) doc.setFontSize(size * maxW / width);
        doc.text(str, x, y, { align, baseline: 'middle' });
    }

    const dates = selected.flatMap(w => w.logs.map(l => l.iso)).sort();
    const short = iso => formatDate(iso).replace(/^\w+, /, '');
    const period = dates[0] === dates.at(-1) ? short(dates[0]) : `${short(dates[0])} – ${short(dates.at(-1))}`;
    const total = formatMinutes(selected.reduce((sum, w) => sum + w.total, 0));

    function drawHeader() {
        const centre = W / 2;
        let sideW = 0;
        if (logoImage) {
            const k = Math.min(32 / logoImage.w, 16 / logoImage.h);
            const w = logoImage.w * k, h = logoImage.h * k;
            doc.addImage(logoImage.data, 'PNG', margin, margin + (16 - h) / 2, w, h, 'logo', 'FAST');
            sideW = w + 4;
        }
        const maxW = contentW - sideW * 2;
        if (opts.company_name) text(opts.company_name.toUpperCase(), centre, margin + 5, { size: 14, bold: true, align: 'center', maxW });
        text('DAILY TIME RECORD', centre, margin + (opts.company_name ? 11.5 : 8), { size: opts.company_name ? 10 : 14, bold: true, align: 'center', color: opts.company_name ? 80 : 30, maxW });
        doc.setDrawColor(60).setLineWidth(0.4).line(margin, margin + 18, W - margin, margin + 18);
        text(`${profile.name}${profile.title ? `, ${profile.title}` : ''}`, margin, margin + 22.5, { bold: true, maxW: contentW * 0.42 });
        text(`${period}   |   Total: ${total}`, W - margin, margin + 22.5, { align: 'right', maxW: contentW * 0.55 });
    }

    function drawSignatures(x, y, w, k) {
        const lineW = w * 0.4;
        [[profile.name, profile.title], [opts.supervisor_name, opts.supervisor_title || 'Supervisor']].forEach(([name, title], i) => {
            const left = x + (i ? w * 0.95 - lineW : w * 0.05), mid = left + lineW / 2;
            // The name sits above the line, with room over it to sign.
            text((name || '').toUpperCase(), mid, y + 11.5 * k, { size: 9 * k, bold: true, align: 'center', maxW: lineW });
            doc.setDrawColor(30).setLineWidth(0.25).line(left, y + 14 * k, left + lineW, y + 14 * k);
            text(title, mid, y + 16.8 * k, { size: 8 * k, align: 'center', color: 80, maxW: lineW });
        });
    }

    const columns = [['Date', 0.31], ['Time In', 0.18], ['Time Out', 0.18], ['Lunch', 0.14], ['Net Hours', 0.19]];

    function drawBlock({ block, col, y }) {
        const { week, rows, part, isLast } = block;
        const x = margin + col * (colW + plan.colGap);
        const font = 9 * s, pad = 2.5 * s;
        doc.setDrawColor(150).setLineWidth(0.2);

        function row(h, cells, style = {}) {
            let cx = x;
            columns.forEach(([, share], i) => {
                const w = colW * share;
                if (style.fill) doc.setFillColor(style.fill);
                doc.rect(cx, y, w, h, style.fill ? 'FD' : 'S');
                text(cells[i], cx + w / 2, y + h / 2, { size: font, bold: style.bold || i === 4, align: 'center', color: style.color, maxW: w - 2 });
                cx += w;
            });
            y += h;
        }

        doc.setFillColor(226).rect(x, y, colW, SIZE.title * s, 'FD');
        text(part ? `${week.label} (continued)` : week.label, x + pad, y + SIZE.title * s / 2, { size: 10 * s, bold: true, maxW: colW - pad * 2 });
        y += SIZE.title * s;
        row(SIZE.head * s, columns.map(c => c[0]), { fill: 242, bold: true, color: 60 });
        rows.forEach(l => row(SIZE.row * s, [l.date, l.timeIn, l.timeOut, l.lunch, l.net]));
        if (!isLast) return;

        const h = SIZE.total * s, lastW = colW * columns[4][1];
        doc.setFillColor(242).rect(x, y, colW - lastW, h, 'FD').rect(x + colW - lastW, y, lastW, h, 'FD');
        text(`Total for ${week.label}`, x + colW - lastW - pad, y + h / 2, { size: font, bold: true, align: 'right', maxW: colW - lastW - pad * 2 });
        text(formatMinutes(week.total), x + colW - lastW / 2, y + h / 2, { size: font * 1.05, bold: true, align: 'center', maxW: lastW - 2 });
        if (plan.signEachWeek) drawSignatures(x, y + h, colW, s);
    }

    plan.pages.forEach((page, i) => {
        if (i) doc.addPage([W, H], W > H ? 'landscape' : 'portrait');
        drawHeader();
        page.forEach(drawBlock);
        if (!plan.signEachWeek) drawSignatures(margin, H - margin - FOOTER_H - SIZE.sig, contentW, 1);
        text(`Page ${i + 1} of ${plan.pages.length}`, W / 2, H - margin, { size: 8, align: 'center', color: 100 });
    });
    return doc;
}

// --- EXPORT DIALOG ---
function loadJsPdf() {
    jsPdfLoading ??= new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = '/static/vendor/jspdf.umd.min.js?v=3.0.4';
        script.onload = resolve;
        script.onerror = () => { jsPdfLoading = null; script.remove(); reject(new Error('PDF library failed to load')); };
        document.head.append(script);
    });
    return jsPdfLoading;
}

async function openExport() {
    if (!loaded) return toast('Still loading your logs.', true);
    openModal('exportModal');
    document.querySelectorAll('[data-setting]').forEach(el => { el.value = settings[el.dataset.setting]; });
    $('weekCheckboxes').innerHTML = weeks.filter(w => !w.archived).map(w => `
        <label class="flex items-center gap-3 px-2 py-2 rounded-lg cursor-pointer text-sm hover:bg-slate-100 dark:hover:bg-slate-700">
            <input type="checkbox" class="check" value="${esc(w.label)}" checked>
            <span class="font-semibold truncate">${esc(w.label)}</span><span class="ml-auto text-slate-500 dark:text-slate-400">${formatMinutes(w.total)}</span>
        </label>`).join('') || '<p class="hint p-2">No weeks to export. Archived weeks are left out.</p>';

    // Everything is loaded up front: phones only allow a download straight after a tap.
    setExportReady(false, 'Preparing…');
    try {
        const [logo] = await Promise.all([profile.has_logo ? api('/api/logo') : { logo_data: null }, loadJsPdf()]);
        logoImage = logo.logo_data ? await prepareLogo(logo.logo_data).catch(() => {
            toast("Your saved logo couldn't be read. Upload it again to include it.", true);
            return null;
        }) : null;
        showLogo();
        updateExportSummary();
    } catch (e) {
        console.error(e);
        setExportReady(false, "Couldn't prepare the export. Check your connection, then reopen this window.");
    }
}

function setExportReady(ready, message) {
    $('printBtn').disabled = $('downloadBtn').disabled = !ready;
    $('exportSummary').textContent = message;
}

function selectedWeeks() {
    const labels = new Set([...document.querySelectorAll('#weekCheckboxes input:checked')].map(cb => cb.value));
    return weeks.filter(w => !w.archived && labels.has(w.label));
}

function updateExportSummary() {
    const boxes = [...document.querySelectorAll('#weekCheckboxes input')];
    $('toggleWeeksBtn').textContent = boxes.some(b => b.checked) ? 'Clear all' : 'Select all';
    if (!window.jspdf) return;
    const selected = selectedWeeks();
    if (!selected.length) return setExportReady(false, 'Select at least one week.');
    const { pages } = planExport(selected, settings);
    const most = Math.max(...pages.map(p => p.length));
    const wanted = Math.min(settings.weeks_per_page, selected.length);
    setExportReady(true, `${pages.length} ${pages.length === 1 ? 'page' : 'pages'}, up to ${most} ${most === 1 ? 'week' : 'weeks'} on each.`
        + (most < wanted ? ` ${wanted} would be too small to read on this paper.` : ''));
}

function toggleAllWeeks() {
    const boxes = [...document.querySelectorAll('#weekCheckboxes input')];
    const check = !boxes.some(b => b.checked);
    boxes.forEach(b => { b.checked = check; });
    updateExportSummary();
}

document.addEventListener('DOMContentLoaded', () => {
    $('weekCheckboxes').addEventListener('change', updateExportSummary);
    document.querySelectorAll('[data-setting]').forEach(el => el.addEventListener('input', () => {
        const key = el.dataset.setting;
        saveSettings({ [key]: key === 'weeks_per_page' ? Number(el.value) : el.value });
        updateExportSummary();
    }));
});

function runExport(mode) {
    try {
        const selected = selectedWeeks();
        const doc = buildPdf(selected, settings);
        const range = selected.length > 1 ? `${selected[0].label} to ${selected.at(-1).label}` : selected[0].label;
        const filename = `DTR ${profile.name} ${range}.pdf`.replace(/[\\/:*?"<>|]+/g, '-');
        // Phones can't print a PDF from inside a page, so they get the file to print or share.
        const isPhone = matchMedia('(pointer: coarse)').matches && !matchMedia('(any-pointer: fine)').matches;
        if (mode === 'download' || isPhone || navigator.pdfViewerEnabled === false) {
            doc.save(filename);
            toast(mode === 'print' ? 'PDF downloaded. Open it to print.' : 'PDF downloaded');
        } else {
            printPdf(doc);
        }
    } catch (e) {
        console.error(e);
        toast("The PDF couldn't be created. Please try again.", true);
    }
}

let printFrame = null;
function printPdf(doc) {
    if (printFrame) { URL.revokeObjectURL(printFrame.src); printFrame.remove(); }
    const url = URL.createObjectURL(doc.output('blob'));
    printFrame = document.createElement('iframe');
    printFrame.style.cssText = 'position:fixed;right:0;bottom:0;width:1px;height:1px;border:0;opacity:0';
    printFrame.src = url;
    printFrame.onload = () => {
        try {
            printFrame.contentWindow.focus();
            printFrame.contentWindow.print();
        } catch {
            window.open(url, '_blank');
        }
    };
    document.body.append(printFrame);
}

// --- LOGO ---
/** Convert any image the browser can show into a PNG of a sensible size, keeping transparency. */
async function prepareLogo(src) {
    const img = new Image();
    img.src = src;
    await img.decode();
    const w = img.naturalWidth || 600, h = img.naturalHeight || 600;
    const k = Math.min(1, 800 / Math.max(w, h));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(w * k));
    canvas.height = Math.max(1, Math.round(h * k));
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    return { data: canvas.toDataURL('image/png'), w: canvas.width, h: canvas.height };
}

function showLogo() {
    $('logoPreview').classList.toggle('hidden', !logoImage);
    if (logoImage) $('logoPreview').src = logoImage.data;
    $('removeLogoBtn').classList.toggle('hidden', !logoImage);
    $('logoBtnText').textContent = logoImage ? 'Replace' : 'Upload logo';
}

async function uploadLogo(input) {
    const file = input.files[0];
    input.value = '';
    if (!file) return;
    const url = URL.createObjectURL(file);
    let image;
    try {
        image = await prepareLogo(url);
    } catch {
        return toast("That file couldn't be read as an image.", true);
    } finally {
        URL.revokeObjectURL(url);
    }
    try {
        await api('/api/profile', 'POST', { logo_data: image.data });
        changeCount++;
        profile.has_logo = true;
        logoImage = image;
        showLogo();
        toast('Logo saved');
    } catch {
        toast('Logo not saved. Check your connection and try again.', true);
    }
}

async function removeLogo() {
    await api('/api/profile', 'POST', { logo_data: null });
    changeCount++;
    profile.has_logo = false;
    logoImage = null;
    showLogo();
    toast('Logo removed');
}
