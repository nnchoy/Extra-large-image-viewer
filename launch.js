'use strict';
/**
 * 桌面启动器：
 *  1. 若服务未运行 -> 后台隐藏启动 server.js
 *  2. 等待服务就绪
 *  3. 用 Edge/Chrome 的 --app 模式打开独立窗口（无地址栏、无标签页）
 * 用法: node launch.js [图片完整路径]
 */
const { spawn } = require('child_process');
const http = require('http');
const path = require('path');
const fs = require('fs');

const PORT = Number(process.env.LIV_PORT || 8731);
const BASE = `http://127.0.0.1:${PORT}`;
const SERVER = path.join(__dirname, 'server.js');

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function ping() {
  return new Promise(resolve => {
    const req = http.get(BASE + '/api/health', res => { res.resume(); resolve(res.statusCode === 200); });
    req.on('error', () => resolve(false));
    req.setTimeout(1500, () => { req.destroy(); resolve(false); });
  });
}

function findBrowser() {
  const env = process.env;
  const list = [
    [env['PROGRAMFILES(X86)'], 'Microsoft\\Edge\\Application\\msedge.exe'],
    [env['PROGRAMFILES'], 'Microsoft\\Edge\\Application\\msedge.exe'],
    [env['PROGRAMFILES'], 'Google\\Chrome\\Application\\chrome.exe'],
    [env['PROGRAMFILES(X86)'], 'Google\\Chrome\\Application\\chrome.exe'],
    [env['LOCALAPPDATA'], 'Google\\Chrome\\Application\\chrome.exe']
  ];
  for (const [root, rel] of list) {
    if (!root) continue;
    const p = path.join(root, rel);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function openWindow(target) {
  const exe = findBrowser();
  if (exe) {
    const child = spawn(exe, [`--app=${target}`, '--window-size=1480,920'], {
      detached: true, stdio: 'ignore', windowsHide: false
    });
    child.unref();
    return;
  }
  spawn('cmd.exe', ['/c', 'start', '', target], { detached: true, stdio: 'ignore' }).unref();
}

(async () => {
  const args = process.argv.slice(2);
  const fileArg = args.find(a => !a.startsWith('-'));

  let up = await ping();
  if (!up) {
    const child = spawn(process.execPath, [SERVER], {
      detached: true, stdio: 'ignore', windowsHide: true, cwd: __dirname, env: process.env
    });
    child.unref();
    for (let i = 0; i < 120 && !up; i++) { await sleep(150); up = await ping(); }
  }
  if (!up) {
    console.error('[launch] 服务启动失败，请手动运行: node server.js');
    process.exit(1);
  }
  openWindow(BASE + (fileArg ? `?open=${encodeURIComponent(fileArg)}` : ''));
})();
