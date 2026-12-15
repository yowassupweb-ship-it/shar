/**
 * Загруженность ПК для индикатора в шапке Shar OS.
 *
 * CPU — средняя загрузка между замерами os.cpus(); RAM — занятая доля памяти ОС;
 * VRAM — занятая видеопамять через nvidia-smi (если видеокарта NVIDIA и утилита
 * доступна; на остальных конфигурациях просто нет поля vram).
 */
const os = require('os');
const { execFile } = require('child_process');
const { ipcMain } = require('electron');

function cpuTimes() {
  let idle = 0;
  let total = 0;
  for (const cpu of os.cpus() || []) {
    const t = cpu.times || {};
    idle += t.idle || 0;
    total += (t.user || 0) + (t.nice || 0) + (t.sys || 0) + (t.idle || 0) + (t.irq || 0);
  }
  return { idle, total };
}

let lastCpu = cpuTimes();
let cpuPercent = null;

function sampleCpu() {
  const cur = cpuTimes();
  const idle = cur.idle - lastCpu.idle;
  const total = cur.total - lastCpu.total;
  lastCpu = cur;
  if (total > 0) {
    cpuPercent = Math.max(0, Math.min(100, Math.round((1 - idle / total) * 100)));
  }
}

sampleCpu();
const cpuTimer = setInterval(sampleCpu, 2000);
if (typeof cpuTimer.unref === 'function') cpuTimer.unref();

function ramPercent() {
  const total = os.totalmem();
  if (!total) return null;
  return Math.max(0, Math.min(100, Math.round((1 - os.freemem() / total) * 100)));
}

let vram = null;
let vramAt = 0;
let vramPromise = null;
let vramUnavailable = false;
const VRAM_TTL_MS = 5000;

function parseNvidiaSmi(output) {
  let used = 0;
  let total = 0;
  for (const line of String(output || '').trim().split(/\r?\n/)) {
    const parts = line.split(',').map((part) => Number(part.trim()));
    if (parts.length >= 2 && Number.isFinite(parts[0]) && Number.isFinite(parts[1]) && parts[1] > 0) {
      used += parts[0];
      total += parts[1];
    }
  }
  if (!(total > 0)) return null;
  return { usedMb: Math.round(used), totalMb: Math.round(total), percent: Math.max(0, Math.min(100, Math.round((used / total) * 100))) };
}

function refreshVram() {
  if (vramUnavailable) return Promise.resolve(null);
  if (Date.now() - vramAt < VRAM_TTL_MS) return Promise.resolve(vram);
  if (vramPromise) return vramPromise;
  vramAt = Date.now();
  vramPromise = new Promise((resolve) => {
    execFile(
      'nvidia-smi',
      ['--query-gpu=memory.used,memory.total', '--format=csv,noheader,nounits'],
      { timeout: 2000, windowsHide: true },
      (err, stdout) => {
        if (err) {
          if (err.code === 'ENOENT') vramUnavailable = true;
          vram = null;
        } else {
          vram = parseNvidiaSmi(stdout);
        }
        vramPromise = null;
        resolve(vram);
      },
    );
  });
  return vramPromise;
}

async function snapshot() {
  await refreshVram();
  return {
    cpu: cpuPercent,
    ram: ramPercent(),
    vram: vram ? vram.percent : null,
    vramUsedMb: vram ? vram.usedMb : null,
    vramTotalMb: vram ? vram.totalMb : null,
  };
}

function register() {
  ipcMain.removeHandler('system:get-load');
  ipcMain.handle('system:get-load', () => snapshot());
}

module.exports = { register, parseNvidiaSmi };
