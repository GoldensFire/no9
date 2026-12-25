// Конвейер логотипов достижений (Этап 4):
//   - читает манифест data/achievement-icons-prompts.json (158 статических достижений в 3 волнах);
//   - --status: показывает готовность исходников (assets/achievement-icons-src/*.png)
//     и собранных 128×128 AVIF (web/achievement-icons/*.avif) по волнам;
//   - --build: конвертирует PNG из assets/achievement-icons-src/ в 128×128 AVIF
//     в web/achievement-icons/ через ImageMagick (Lanczos + unsharp + q=65 + проверка ftypavif);
//   - --import-map=<file.json>: копирует сгенерированные PNG ({ id: path }) в assets/achievement-icons-src/
//     и сразу собирает их AVIF;
//   - --generate: опциональная генерация/перегенерация отдельных иконок через Gemini API
//     (data/gemini-key.txt), поддерживает --wave=1|2|3, --only=id1,id2, --force;
//   - --preview [--preview-out=<file>]: собирает стенд визуальной приёмки HTML
//     (64×64, 48×48 в рамках тиров I–IV, 48×48 grayscale и 56×56 внутри макета Steam-плашки
//     на тёмной и светлой теме).
//
// Запуск:
//   node scripts/generate-achievement-icons.js --status
//   node scripts/generate-achievement-icons.js --build [--force] [--only=p_veteran,p_hardcore]
//   node scripts/generate-achievement-icons.js --preview [--preview-out=...]
//   node scripts/generate-achievement-icons.js --generate --wave=1 [--only=...] [--force]

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { PLAYER_DEF_BY_ID, AUTHOR_DEF_BY_ID } from '../src/achievements-data.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MANIFEST_PATH = path.join(root, 'data', 'achievement-icons-prompts.json');
const SRC_DIR = path.join(root, 'assets', 'achievement-icons-src');
const OUT_DIR = path.join(root, 'web', 'achievement-icons');
const READY_MODULE_PATH = path.join(root, 'src', 'achievement-icons-ready.js');
const DEFAULT_PREVIEW_PATH = path.join(root, 'assets', 'achievement-icons-preview.html');
const GEMINI_KEY_PATH = path.join(root, 'data', 'gemini-key.txt');

const TARGET_SIZE = 128;
const AVIF_QUALITY = 65;

const args = process.argv.slice(2);
const hasFlag = name => args.includes(`--${name}`);
const argValue = name => {
	const prefix = `--${name}=`;
	const hit = args.find(a => a.startsWith(prefix));
	return hit ? hit.slice(prefix.length) : '';
};

let cachedIm;

function imTool() {
	if (cachedIm !== undefined) return cachedIm;

	const candidates = process.platform === 'win32' ? ['magick'] : ['magick', 'convert'];

	for (const cmd of candidates) {
		try {
			execFileSync(cmd, ['-version'], { stdio: 'ignore', timeout: 8000 });
			cachedIm = cmd;
			return cachedIm;
		} catch {
			// next
		}
	}

	cachedIm = null;
	return null;
}

function isAvif(file) {
	try {
		const fd = fs.openSync(file, 'r');
		const buf = Buffer.alloc(32);
		const n = fs.readSync(fd, buf, 0, 32, 0);
		fs.closeSync(fd);
		const head = buf.subarray(0, n).toString('latin1');
		return head.includes('ftypavif') || head.includes('ftypavis');
	} catch {
		return false;
	}
}

function loadManifest() {
	const raw = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
	return {
		styleTemplate: String(raw.styleTemplate || ''),
		icons: raw.icons && typeof raw.icons === 'object' ? raw.icons : {},
	};
}

function buildPrompt(styleTemplate, entry) {
	return styleTemplate
		.replace('{subject}', entry.subject)
		.replace('{palette}', entry.palette);
}

function selectIds(icons) {
	const onlyRaw = argValue('only');
	const waveRaw = argValue('wave');
	const onlySet = onlyRaw
		? new Set(onlyRaw.split(',').map(s => s.trim()).filter(Boolean))
		: null;
	const waveNum = waveRaw ? Number(waveRaw) : 0;

	return Object.keys(icons).filter(id => {
		if (onlySet && !onlySet.has(id)) return false;
		if (waveNum > 0 && Number(icons[id].wave) !== waveNum) return false;
		return true;
	});
}

function convertToAvif(srcFile, outFile) {
	const cmd = imTool();
	if (!cmd) {
		throw new Error('ImageMagick (magick) не найден в PATH');
	}

	fs.mkdirSync(path.dirname(outFile), { recursive: true });
	const tmpFile = `${outFile}.tmp.avif`;

	try {
		execFileSync(cmd, [
			srcFile,
			'-auto-orient',
			'-filter', 'Lanczos',
			'-resize', `${TARGET_SIZE}x${TARGET_SIZE}^`,
			'-gravity', 'center',
			'-extent', `${TARGET_SIZE}x${TARGET_SIZE}`,
			'-unsharp', '0x0.6+0.5+0',
			'-strip',
			'-quality', String(AVIF_QUALITY),
			`avif:${tmpFile}`,
		], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000 });

		if (!isAvif(tmpFile)) {
			throw new Error(`Выходной файл не похож на AVIF: ${tmpFile}`);
		}

		fs.renameSync(tmpFile, outFile);
	} finally {
		if (fs.existsSync(tmpFile)) {
			fs.rmSync(tmpFile, { force: true });
		}
	}
}

function findSrcFile(id) {
	for (const ext of ['.png', '.jpg', '.jpeg', '.webp']) {
		const p = path.join(SRC_DIR, `${id}${ext}`);
		if (fs.existsSync(p)) return p;
	}
	return null;
}

function runStatus(icons) {
	const waves = new Map();

	for (const [id, meta] of Object.entries(icons)) {
		const w = Number(meta.wave) || 0;
		if (!waves.has(w)) {
			waves.set(w, { total: 0, src: 0, avif: 0, avifBytes: 0, missing: [] });
		}
		const st = waves.get(w);
		st.total++;

		const srcPath = findSrcFile(id);
		const outPath = path.join(OUT_DIR, `${id}.avif`);

		if (srcPath) st.src++;
		if (fs.existsSync(outPath)) {
			st.avif++;
			st.avifBytes += fs.statSync(outPath).size;
		} else {
			st.missing.push(id);
		}
	}

	let totalAll = 0;
	let srcAll = 0;
	let avifAll = 0;
	let bytesAll = 0;

	for (const w of [...waves.keys()].sort((a, b) => a - b)) {
		const st = waves.get(w);
		totalAll += st.total;
		srcAll += st.src;
		avifAll += st.avif;
		bytesAll += st.avifBytes;
		const kb = (st.avifBytes / 1024).toFixed(1);
		console.log(`Волна ${w}: исходники ${st.src}/${st.total}, AVIF ${st.avif}/${st.total} (${kb} КБ)`);
		if (st.missing.length > 0 && st.missing.length <= 12) {
			console.log(`  не хватает: ${st.missing.join(', ')}`);
		}
	}

	const avg = avifAll > 0 ? (bytesAll / avifAll / 1024).toFixed(2) : '0.00';
	console.log(`Итого: исходники ${srcAll}/${totalAll}, AVIF ${avifAll}/${totalAll} (${(bytesAll / 1024).toFixed(1)} КБ, ср. ${avg} КБ/шт.)`);
}

function syncReadyRegistry() {
	const ready = fs.existsSync(OUT_DIR)
		? fs.readdirSync(OUT_DIR)
			.filter(f => f.endsWith('.avif') && !f.endsWith('.tmp.avif') && isAvif(path.join(OUT_DIR, f)))
			.map(f => f.slice(0, -5))
			.sort()
		: [];

	const lines = [
		'// Автоматически генерируемый реестр готовых 128×128 AVIF-эмблем достижений',
		'// из папки web/achievement-icons/. Обновляется скриптом scripts/generate-achievement-icons.js.',
		'//',
		'// Общий модуль для Cloudflare Worker, VPS и Node: ничего Node-специфичного здесь нет.',
		'',
		`export const READY_ACHIEVEMENT_ICONS = new Set(${JSON.stringify(ready)});`,
		'',
	];

	fs.writeFileSync(READY_MODULE_PATH, lines.join('\n'), 'utf8');
	console.log(`Реестр готовых эмблем обновлён: ${ready.length} шт. → src/achievement-icons-ready.js`);
}

function runSliceGrid(gridFile, gridSpec, idsRaw, icons, { force = false } = {}) {
	const cmd = imTool();
	if (!cmd) throw new Error('ImageMagick (magick) не найден в PATH');
	if (!fs.existsSync(gridFile)) throw new Error(`Файл сетки не найден: ${gridFile}`);

	const match = /^(\d+)x(\d+)$/i.exec(String(gridSpec || '4x4').trim());
	if (!match) throw new Error(`Некорректный формат --grid=${gridSpec}, ожидается например 4x4 или 2x2`);

	const cols = Number(match[1]);
	const rows = Number(match[2]);
	const idList = String(idsRaw || '').split(',').map(s => s.trim()).filter(Boolean);

	if (idList.length === 0 || idList.length > cols * rows) {
		throw new Error(`Ожидается от 1 до ${cols * rows} id в --ids=..., передано ${idList.length}`);
	}

	const dims = execFileSync(cmd, ['identify', '-format', '%w %h', gridFile], { encoding: 'utf8', timeout: 10000 }).trim().split(/\s+/).map(Number);
	const [imgW, imgH] = dims;
	if (!(imgW > 0 && imgH > 0)) throw new Error(`Не удалось определить размер ${gridFile}`);

	const insetRatio = Math.max(0, Math.min(0.12, Number(argValue('inset')) || 0.02));
	const cellW = imgW / cols;
	const cellH = imgH / rows;
	const padX = Math.round(cellW * insetRatio);
	const padY = Math.round(cellH * insetRatio);
	const cropW = Math.max(16, Math.floor(cellW - padX * 2));
	const cropH = Math.max(16, Math.floor(cellH - padY * 2));

	fs.mkdirSync(SRC_DIR, { recursive: true });
	const sliced = [];

	for (let i = 0; i < idList.length; i++) {
		const id = idList[i];
		if (!icons[id]) {
			console.warn(`Пропуск неизвестного id: ${id}`);
			continue;
		}
		const col = i % cols;
		const row = Math.floor(i / cols);
		const x = Math.round(col * cellW + padX);
		const y = Math.round(row * cellH + padY);
		const dest = path.join(SRC_DIR, `${id}.png`);

		execFileSync(cmd, [
			gridFile,
			'-crop', `${cropW}x${cropH}+${x}+${y}`,
			'+repage',
			dest,
		], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 20000 });

		sliced.push(id);
	}

	console.log(`Нарезано из сетки ${cols}×${rows}: ${sliced.length} иконок`);
	if (sliced.length > 0) {
		runBuild(icons, sliced, { force: true });
	}
}

function runBuild(icons, ids, { force = false } = {}) {
	fs.mkdirSync(OUT_DIR, { recursive: true });
	let built = 0;
	let skipped = 0;
	let missing = 0;
	let bytes = 0;

	for (const id of ids) {
		const srcFile = findSrcFile(id);
		const outFile = path.join(OUT_DIR, `${id}.avif`);

		if (!srcFile) {
			missing++;
			continue;
		}

		if (!force && fs.existsSync(outFile)) {
			const srcMtime = fs.statSync(srcFile).mtimeMs;
			const outMtime = fs.statSync(outFile).mtimeMs;
			if (outMtime >= srcMtime && isAvif(outFile)) {
				skipped++;
				bytes += fs.statSync(outFile).size;
				continue;
			}
		}

		convertToAvif(srcFile, outFile);
		built++;
		bytes += fs.statSync(outFile).size;
	}

	console.log(`Сборка AVIF 128×128: собрано ${built}, без изменений ${skipped}, нет исходника ${missing}, объём ${(bytes / 1024).toFixed(1)} КБ`);
	syncReadyRegistry();
}

function runImportDir(dirPath, icons, { force = false } = {}) {
	if (!fs.existsSync(dirPath)) {
		throw new Error(`Папка не найдена: ${dirPath}`);
	}
	fs.mkdirSync(SRC_DIR, { recursive: true });
	const files = fs.readdirSync(dirPath)
		.filter(f => /\.(png|jpe?g|webp)$/i.test(f))
		.map(f => ({ name: f, full: path.join(dirPath, f), mtime: fs.statSync(path.join(dirPath, f)).mtimeMs }))
		.sort((a, b) => b.mtime - a.mtime);

	const imported = [];
	const iconIds = Object.keys(icons).sort((a, b) => b.length - a.length);

	for (const id of iconIds) {
		if (!force && findSrcFile(id)) continue;
		const hit = files.find(f => f.name.startsWith(`${id}_`) || f.name.replace(/\.[^.]+$/, '') === id);
		if (!hit) continue;
		const ext = path.extname(hit.name).toLowerCase();
		fs.copyFileSync(hit.full, path.join(SRC_DIR, `${id}${ext}`));
		imported.push(id);
	}

	console.log(`Импортировано из ${dirPath}: ${imported.length}`);
	if (imported.length > 0) {
		runBuild(icons, imported, { force });
	}
}

function runImportMap(mapPath, icons, { force = false } = {}) {
	const mapping = JSON.parse(fs.readFileSync(mapPath, 'utf8'));
	fs.mkdirSync(SRC_DIR, { recursive: true });
	const imported = [];

	for (const [id, fromPath] of Object.entries(mapping)) {
		if (!icons[id]) {
			console.warn(`Пропуск неизвестного id в import-map: ${id}`);
			continue;
		}
		if (!fromPath || !fs.existsSync(fromPath)) {
			console.warn(`Не найден исходник для ${id}: ${fromPath}`);
			continue;
		}
		const dest = path.join(SRC_DIR, `${id}.png`);
		fs.copyFileSync(fromPath, dest);
		imported.push(id);
	}

	console.log(`Импортировано исходников PNG: ${imported.length}`);
	if (imported.length > 0) {
		runBuild(icons, imported, { force: true });
	}
}

async function runGenerateGemini(styleTemplate, icons, ids, { force = false } = {}) {
	const key = process.env.GEMINI_API_KEY
		|| (fs.existsSync(GEMINI_KEY_PATH) ? fs.readFileSync(GEMINI_KEY_PATH, 'utf8').trim() : '');

	if (!key) {
		throw new Error('Не найден ключ Gemini (data/gemini-key.txt или GEMINI_API_KEY)');
	}

	const model = argValue('model') || 'gemini-2.5-flash-image';
	fs.mkdirSync(SRC_DIR, { recursive: true });
	let ok = 0;
	let failed = 0;

	for (const id of ids) {
		const dest = path.join(SRC_DIR, `${id}.png`);
		if (!force && fs.existsSync(dest)) continue;

		const prompt = buildPrompt(styleTemplate, icons[id]);
		const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(key)}`;

		try {
			const res = await fetch(url, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					contents: [{ parts: [{ text: prompt }] }],
					generationConfig: { responseModalities: ['IMAGE'] },
				}),
			});

			if (!res.ok) {
				throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
			}

			const json = await res.json();
			const parts = json?.candidates?.[0]?.content?.parts ?? [];
			const imgPart = parts.find(p => p.inlineData?.data);

			if (!imgPart) {
				throw new Error('В ответе модели нет изображения');
			}

			fs.writeFileSync(dest, Buffer.from(imgPart.inlineData.data, 'base64'));
			convertToAvif(dest, path.join(OUT_DIR, `${id}.avif`));
			ok++;
			console.log(`  [+] ${id}`);
		} catch (err) {
			failed++;
			console.error(`  [!] ${id}: ${err.message}`);
		}
	}

	console.log(`Генерация завершена: успешно ${ok}, ошибок ${failed}`);
}

function escapeHtml(s) {
	return String(s ?? '')
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;');
}

function runPreview(icons, outPath) {
	const rows = [];
	let ready = 0;
	let totalBytes = 0;

	for (const [id, meta] of Object.entries(icons)) {
		const def = PLAYER_DEF_BY_ID.get(id) || AUTHOR_DEF_BY_ID.get(id);
		const avifFile = path.join(OUT_DIR, `${id}.avif`);
		const exists = fs.existsSync(avifFile);
		let dataUrl = '';
		let sizeKb = '—';

		if (exists) {
			const buf = fs.readFileSync(avifFile);
			ready++;
			totalBytes += buf.length;
			sizeKb = `${(buf.length / 1024).toFixed(1)} КБ`;
			dataUrl = `data:image/avif;base64,${buf.toString('base64')}`;
		}

		const title = def?.title || id;
		const imgTag = exists
			? `<img src="${dataUrl}" alt="${escapeHtml(id)}">`
			: '<span class="miss">—</span>';

		rows.push(`
			<tr data-wave="${meta.wave}">
				<td class="meta"><b>${escapeHtml(id)}</b><div>${escapeHtml(title)}</div><small>W${meta.wave} · ${escapeHtml(meta.role)} · ${escapeHtml(meta.category)} · ${sizeKb}</small></td>
				<td><div class="box s64">${imgTag}</div></td>
				<td><div class="tiers"><div class="box s48 t1">${imgTag}</div><div class="box s48 t3">${imgTag}</div><div class="box s48 t4">${imgTag}</div></div></td>
				<td><div class="box s48 gray">${imgTag}</div></td>
				<td><div class="toast"><div class="box s56 t3">${imgTag}</div><div><div class="tk">ДОСТИЖЕНИЕ ОТКРЫТО · УР. III</div><div class="tt">${escapeHtml(title)}</div></div></div></td>
			</tr>`);
	}

	const html = `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<title>Стенд приёмки логотипов достижений (${ready}/${Object.keys(icons).length})</title>
<style>
	:root{--bg:#0e1015;--panel:#161922;--panel2:#1d212d;--border:#262b38;--text:#e6e8ef;--muted:#8e96a8}
	body.light{--bg:#f4f6fb;--panel:#ffffff;--panel2:#eef2f9;--border:#d4dbe8;--text:#182032;--muted:#5b657a}
	*{box-sizing:border-box}
	body{margin:0;padding:24px;background:var(--bg);color:var(--text);font:14px/1.4 system-ui,-apple-system,sans-serif}
	header{display:flex;flex-wrap:wrap;gap:12px;align-items:center;justify-content:space-between;margin-bottom:18px;padding:14px 18px;background:var(--panel);border:1px solid var(--border);border-radius:12px}
	button{padding:7px 14px;border-radius:8px;border:1px solid var(--border);background:var(--panel2);color:var(--text);cursor:pointer;font:inherit;font-weight:600}
	table{width:100%;border-collapse:collapse;background:var(--panel);border-radius:12px;overflow:hidden}
	th,td{padding:10px 12px;border-bottom:1px solid var(--border);text-align:left;vertical-align:middle}
	th{font-size:12px;text-transform:uppercase;letter-spacing:.05em;color:var(--muted);background:var(--panel2)}
	.meta small{color:var(--muted)}
	.tiers{display:flex;gap:8px}
	.box{border-radius:12px;overflow:hidden;display:flex;align-items:center;justify-content:center;background:#0b0f1a;border:2px solid var(--border);flex:none}
	.box img{width:100%;height:100%;object-fit:cover;display:block}
	.s64{width:64px;height:64px}
	.s56{width:56px;height:56px}
	.s48{width:48px;height:48px}
	.t1{border-color:#cd7f32}
	.t3{border-color:#eab308;box-shadow:0 0 10px rgba(234,179,8,.3)}
	.t4{border-color:#a855f7;box-shadow:0 0 12px rgba(168,85,247,.42)}
	.gray img{filter:grayscale(1) brightness(.65);opacity:.65}
	.toast{display:flex;align-items:center;gap:10px;padding:8px 12px;border-radius:12px;background:var(--panel2);border:1px solid var(--border);max-width:300px}
	.tk{font-size:10px;font-weight:800;letter-spacing:.06em;color:#eab308}
	.tt{font-weight:700;font-size:13px}
	.miss{color:var(--muted)}
</style>
</head>
<body>
<header>
	<div>
		<strong>FirePacks — стенд приёмки логотипов достижений</strong>
		<div style="color:var(--muted);font-size:13px">Готово: ${ready} / ${Object.keys(icons).length} · Суммарно: ${(totalBytes / 1024).toFixed(1)} КБ (ср. ${ready ? (totalBytes / ready / 1024).toFixed(2) : '0.00'} КБ/шт.)</div>
	</div>
	<div style="display:flex;gap:8px">
		<button type="button" onclick="document.body.classList.toggle('light')">Переключить тему</button>
		<button type="button" onclick="filterWave(0)">Все</button>
		<button type="button" onclick="filterWave(1)">Волна 1</button>
		<button type="button" onclick="filterWave(2)">Волна 2</button>
		<button type="button" onclick="filterWave(3)">Волна 3</button>
	</div>
</header>
<table>
	<thead><tr><th>ID / Название</th><th>64×64</th><th>48×48 (I / III / IV)</th><th>Закрыто</th><th>Steam-плашка 56×56</th></tr></thead>
	<tbody>${rows.join('\n')}</tbody>
</table>
<script>
function filterWave(w){document.querySelectorAll('tbody tr').forEach(tr=>{tr.style.display=!w||Number(tr.dataset.wave)===w?'':'none';});}
</script>
</body>
</html>`;

	fs.mkdirSync(path.dirname(outPath), { recursive: true });
	fs.writeFileSync(outPath, html, 'utf8');
	console.log(`Стенд приёмки записан: ${outPath} (${ready}/${Object.keys(icons).length})`);
}

async function main() {
	const { styleTemplate, icons } = loadManifest();
	const ids = selectIds(icons);
	const force = hasFlag('force');
	const importMap = argValue('import-map');
	const importDir = argValue('import-dir');
	const sliceGrid = argValue('slice-grid');

	if (importMap) {
		runImportMap(importMap, icons, { force });
	}

	if (importDir) {
		runImportDir(importDir, icons, { force });
	}

	if (sliceGrid) {
		runSliceGrid(sliceGrid, argValue('grid') || '4x4', argValue('ids'), icons, { force });
	}

	if (hasFlag('generate')) {
		await runGenerateGemini(styleTemplate, icons, ids, { force });
		syncReadyRegistry();
	}

	if (hasFlag('build') || hasFlag('convert')) {
		runBuild(icons, ids, { force });
	}

	if (hasFlag('preview')) {
		const outPath = argValue('preview-out') || DEFAULT_PREVIEW_PATH;
		runPreview(icons, outPath);
	}

	if (hasFlag('status') || (!importMap && !importDir && !sliceGrid && !hasFlag('generate') && !hasFlag('build') && !hasFlag('convert') && !hasFlag('preview'))) {
		runStatus(icons);
	}
}

await main();
