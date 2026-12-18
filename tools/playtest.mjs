// Playtest Brass Bandits di Chrome headless, tanpa dependensi apa pun.
//
//   node tools/playtest.mjs
//
// Alurnya: sajikan game/ di port acak lokal, buka tiap adegan dari shots.json
// (?shot=cover, ?shot=campaign, ...) pada viewport 1280x720, tunggu halaman
// tenang, lalu jepret JPEG ke screenshots/. Kualitas JPEG diturunkan bertahap
// sampai tiap berkas di bawah 262144 byte. Galat halaman (exception, console
// error, log error) dikumpulkan per adegan; 1 saja muncul = exit code 1.
//
// Chrome dicari dari CHROME_BIN/CHROME_PATH, cache Playwright, lalu PATH.

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir, homedir } from 'node:os';
import { dirname, extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const AKAR = join(dirname(fileURLToPath(import.meta.url)), '..');
const LEBAR = 1280;
const TINGGI = 720;
const BATAS_BYTE = 262144;
const TANGGA_KUALITAS = [88, 80, 72, 64, 55, 45];

const tidur = (ms) => new Promise((selesai) => setTimeout(selesai, ms));

// ---------------------------------------------------------------- cari Chrome

function calonDariCachePlaywright() {
  const induk = join(homedir(), '.cache', 'ms-playwright');
  if (!existsSync(induk)) return [];
  const calon = [];
  for (const nama of readdirSync(induk).sort().reverse()) {
    calon.push(join(induk, nama, 'chrome-headless-shell-linux64', 'chrome-headless-shell'));
    calon.push(join(induk, nama, 'chrome-linux', 'chrome'));
    calon.push(join(induk, nama, 'chrome-linux64', 'chrome'));
  }
  return calon;
}

function cariChrome() {
  const calon = [
    process.env.CHROME_BIN,
    process.env.CHROME_PATH,
    ...calonDariCachePlaywright(),
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);
  const ketemu = calon.find((jalur) => existsSync(jalur));
  if (!ketemu) throw new Error('Chrome tidak ketemu; set CHROME_BIN ke jalur binernya');
  return ketemu;
}

// ------------------------------------------------------- server statis sesaat

const TIPE = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
};

function sajikanGame() {
  const akarGame = join(AKAR, 'game');
  const server = createServer((req, res) => {
    const pathUrl = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    if (pathUrl === '/favicon.ico') {
      res.writeHead(204);
      res.end();
      return;
    }
    let relatif;
    try {
      relatif = normalize(decodeURIComponent(pathUrl).replace(/^\/+/, ''));
    } catch {
      res.writeHead(400);
      res.end();
      return;
    }
    const berkas = join(akarGame, relatif === '.' ? 'index.html' : relatif);
    if (berkas !== akarGame && !berkas.startsWith(akarGame + sep)) {
      res.writeHead(403);
      res.end();
      return;
    }
    try {
      const isi = readFileSync(berkas);
      res.writeHead(200, {
        'content-type': TIPE[extname(berkas).toLowerCase()] ?? 'application/octet-stream',
        'cache-control': 'no-store',
      });
      res.end(isi);
    } catch {
      res.writeHead(404);
      res.end('tidak ada');
    }
  });
  return new Promise((selesai) => {
    server.listen(0, '127.0.0.1', () => selesai({ server, port: server.address().port }));
  });
}

// ---------------------------------------------------------------- klien CDP

class KlienCdp {
  constructor(ws) {
    this.ws = ws;
    this.nomorBerikut = 0;
    this.menunggu = new Map();
    this.pendengar = new Map();
    ws.addEventListener('message', (kejadian) => {
      const pesan = JSON.parse(kejadian.data);
      if (pesan.id !== undefined) {
        const janji = this.menunggu.get(pesan.id);
        if (!janji) return;
        this.menunggu.delete(pesan.id);
        if (pesan.error) janji.tolak(new Error(`${janji.metode}: ${pesan.error.message}`));
        else janji.selesai(pesan.result ?? {});
        return;
      }
      for (const dengar of this.pendengar.get(pesan.method) ?? []) dengar(pesan.params ?? {});
    });
  }

  kirim(metode, params = {}, sessionId = undefined) {
    const id = ++this.nomorBerikut;
    const muatan = { id, method: metode, params };
    if (sessionId) muatan.sessionId = sessionId;
    return new Promise((selesai, tolak) => {
      this.menunggu.set(id, { selesai, tolak, metode });
      this.ws.send(JSON.stringify(muatan));
    });
  }

  pada(metode, dengar) {
    const daftar = this.pendengar.get(metode) ?? [];
    daftar.push(dengar);
    this.pendengar.set(metode, daftar);
  }

  tungguKejadian(metode, batasMs) {
    return new Promise((selesai, tolak) => {
      const jam = setTimeout(() => tolak(new Error(`menunggu ${metode} lewat ${batasMs} ms`)), batasMs);
      const dengar = (params) => {
        clearTimeout(jam);
        const daftar = this.pendengar.get(metode) ?? [];
        this.pendengar.set(metode, daftar.filter((d) => d !== dengar));
        selesai(params);
      };
      this.pada(metode, dengar);
    });
  }
}

function luncurkanChrome(biner) {
  const profil = mkdtempSync(join(tmpdir(), 'dawnbanner-playtest-'));
  const argumen = [
    '--disable-gpu',
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--hide-scrollbars',
    '--force-device-scale-factor=1',
    `--window-size=${LEBAR},${TINGGI}`,
    '--remote-debugging-port=0',
    `--user-data-dir=${profil}`,
    'about:blank',
  ];
  // Biner headless-shell sudah headless dari lahir; Chrome biasa perlu flag.
  if (!biner.includes('headless-shell')) argumen.unshift('--headless=new');
  const proses = spawn(biner, argumen, { stdio: ['ignore', 'ignore', 'pipe'] });

  const alamatWs = new Promise((selesai, tolak) => {
    let sisa = '';
    const jam = setTimeout(() => tolak(new Error('Chrome tidak mengumumkan alamat DevTools dalam 15000 ms')), 15000);
    proses.stderr.on('data', (potong) => {
      sisa += potong.toString();
      const cocok = sisa.match(/DevTools listening on (ws:\/\/\S+)/);
      if (cocok) {
        clearTimeout(jam);
        selesai(cocok[1]);
      }
    });
    proses.on('exit', (kode) => {
      clearTimeout(jam);
      tolak(new Error(`Chrome berhenti duluan (kode ${kode}): ${sisa.slice(-400)}`));
    });
  });
  return { proses, profil, alamatWs };
}

async function sambungkan(alamatWs) {
  const ws = new WebSocket(alamatWs);
  await new Promise((selesai, tolak) => {
    ws.addEventListener('open', selesai, { once: true });
    ws.addEventListener('error', () => tolak(new Error('gagal menyambung ke DevTools Chrome')), { once: true });
  });
  return new KlienCdp(ws);
}

// ------------------------------------------------------------------- adegan

async function nilaiDiHalaman(cdp, sesi, ungkapan) {
  const hasil = await cdp.kirim(
    'Runtime.evaluate',
    { expression: ungkapan, returnByValue: true, awaitPromise: true },
    sesi,
  );
  if (hasil.exceptionDetails) {
    throw new Error(`evaluasi gagal: ${hasil.exceptionDetails.text ?? 'tanpa keterangan'}`);
  }
  return hasil.result?.value;
}

// Tunggu dokumen selesai dimuat dan canvas-nya sudah ada, lalu beri jeda
// napas supaya animasi pembuka adegan sempat menggambar frame pertamanya.
async function tungguTenang(cdp, sesi) {
  const tenggat = Date.now() + 15000;
  for (;;) {
    const siap = await nilaiDiHalaman(
      cdp,
      sesi,
      "document.readyState === 'complete' && document.querySelector('#hand .card') !== null",
    );
    if (siap) break;
    if (Date.now() > tenggat) throw new Error('halaman tidak kunjung siap dalam 15000 ms');
    await tidur(120);
  }
  await tidur(1100);
}

async function jepretDiBawahBatas(cdp, sesi) {
  for (const kualitas of TANGGA_KUALITAS) {
    const { data } = await cdp.kirim(
      'Page.captureScreenshot',
      { format: 'jpeg', quality: kualitas, fromSurface: true },
      sesi,
    );
    const byte = Buffer.from(data, 'base64');
    if (byte.byteLength < BATAS_BYTE) return { byte, kualitas };
  }
  throw new Error(`jepretan tetap >= ${BATAS_BYTE} byte di kualitas terendah`);
}

async function main() {
  const adegan = JSON.parse(readFileSync(join(AKAR, 'shots.json'), 'utf8'));
  if (!Array.isArray(adegan) || adegan.length === 0) throw new Error('shots.json kosong atau bukan array');
  mkdirSync(join(AKAR, 'screenshots'), { recursive: true });

  const { server, port } = await sajikanGame();
  const chrome = luncurkanChrome(cariChrome());
  let cdp;
  const galatPerAdegan = new Map();
  let adeganAktif = '(belum mulai)';
  const catatGalat = (teks) => {
    const daftar = galatPerAdegan.get(adeganAktif) ?? [];
    daftar.push(teks);
    galatPerAdegan.set(adeganAktif, daftar);
  };

  try {
    cdp = await sambungkan(await chrome.alamatWs);
    const { targetId } = await cdp.kirim('Target.createTarget', { url: 'about:blank' });
    const { sessionId: sesi } = await cdp.kirim('Target.attachToTarget', { targetId, flatten: true });

    cdp.pada('Runtime.exceptionThrown', ({ exceptionDetails }) => {
      const rincian = exceptionDetails?.exception?.description ?? exceptionDetails?.text ?? 'exception tanpa teks';
      catatGalat(`exception: ${String(rincian).split('\n')[0]}`);
    });
    cdp.pada('Runtime.consoleAPICalled', ({ type, args }) => {
      if (type !== 'error') return;
      const teks = (args ?? []).map((a) => a.value ?? a.description ?? '').join(' ');
      catatGalat(`console.error: ${teks}`);
    });
    cdp.pada('Log.entryAdded', ({ entry }) => {
      if (entry?.level === 'error') catatGalat(`log: ${entry.text ?? entry.url ?? 'tanpa teks'}`);
    });

    await cdp.kirim('Page.enable', {}, sesi);
    await cdp.kirim('Runtime.enable', {}, sesi);
    await cdp.kirim('Log.enable', {}, sesi);
    await cdp.kirim(
      'Emulation.setDeviceMetricsOverride',
      { width: LEBAR, height: TINGGI, deviceScaleFactor: 1, mobile: false },
      sesi,
    );

    for (const { name, query } of adegan) {
      adeganAktif = name;
      const url = `http://127.0.0.1:${port}/${query ?? ''}`;
      const termuat = cdp.tungguKejadian('Page.loadEventFired', 20000);
      await cdp.kirim('Page.navigate', { url }, sesi);
      await termuat;
      await tungguTenang(cdp, sesi);
      const { byte, kualitas } = await jepretDiBawahBatas(cdp, sesi);
      writeFileSync(join(AKAR, 'screenshots', name), byte);
      const jumlahGalat = (galatPerAdegan.get(name) ?? []).length;
      console.log(`${name}: ${byte.byteLength} byte, kualitas ${kualitas}, galat halaman ${jumlahGalat}`);
    }
  } finally {
    try {
      cdp?.ws.close();
    } catch {
      // Soket sudah tertutup; tidak ada yang perlu diselamatkan.
    }
    chrome.proses.kill('SIGKILL');
    server.close();
    rmSync(chrome.profil, { recursive: true, force: true });
  }

  let totalGalat = 0;
  for (const [nama, daftar] of galatPerAdegan) {
    for (const teks of daftar) {
      totalGalat += 1;
      console.error(`GALAT [${nama}] ${teks}`);
    }
  }
  if (totalGalat > 0) {
    console.error(`playtest GAGAL: ${totalGalat} galat halaman`);
    process.exitCode = 1;
    return;
  }
  console.log(`playtest lulus: ${adegan.length} adegan, 0 galat halaman, semua jepretan < ${BATAS_BYTE} byte`);
}

main().catch((galat) => {
  console.error(`playtest GAGAL: ${galat instanceof Error ? galat.message : String(galat)}`);
  process.exitCode = 1;
});
