'use strict';
/**
 * 安装到本机（当前用户）：
 *   1. 复制程序到 %LOCALAPPDATA%\LargeImageViewer
 *   2. 生成隐藏启动脚本 start.vbs
 *   3. 创建 桌面快捷方式 + 开始菜单快捷方式
 * 用法: node install.js
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const os = require('os');
const { execFileSync } = require('child_process');

const SRC = __dirname;
const DEST = process.env.LIV_INSTALL_DIR || path.join(process.env.LOCALAPPDATA || os.homedir(), 'LargeImageViewer');
const PORT = Number(process.env.LIV_PORT || 8731);

function stopRunningService() {
  return new Promise(resolve => {
    const req = http.request({ host: '127.0.0.1', port: PORT, path: '/api/quit', method: 'POST', timeout: 1200 }, res => { res.resume(); });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.end();
    setTimeout(() => resolve(true), 900);
  });
}

function vbsContent(nodeExe) {
  const q = 'Chr(34)';
  return [
    'Option Explicit',
    'Dim fso, dir, launch, exe, args, i, sh, cmd',
    'Set fso = CreateObject("Scripting.FileSystemObject")',
    'dir = fso.GetParentFolderName(WScript.ScriptFullName)',
    'launch = dir & "\\launch.js"',
    `If fso.FileExists("${nodeExe.replace(/\\/g, '\\\\')}") Then`,
    `  exe = ${q} & "${nodeExe.replace(/\\/g, '\\\\')}" & ${q}`,
    'Else',
    '  exe = "node"',
    'End If',
    'args = ""',
    'For i = 0 To WScript.Arguments.Count - 1',
    `  args = args & " " & ${q} & WScript.Arguments(i) & ${q}`,
    'Next',
    'cmd = exe & " " & ' + q + ' & launch & ' + q + ' & args',
    'Set sh = CreateObject("WScript.Shell")',
    'sh.CurrentDirectory = dir',
    'sh.Run cmd, 0, False',
    ''
  ].join('\r\n');
}

function writeVbs(file, content) {
  const buf = /^[\x00-\x7F]*$/.test(content)
    ? Buffer.from(content, 'ascii')
    : Buffer.concat([Buffer.from([0xFF, 0xFE]), Buffer.from(content, 'utf16le')]);
  fs.writeFileSync(file, buf);
}

(async () => {
  console.log('安装目录:', DEST);
  await stopRunningService();

  fs.mkdirSync(DEST, { recursive: true });
  // .git 与 dist 不属于运行环境：拷过去既没用，又会因 objects 里的只读文件让下次安装报 EIO
  const skip = new Set(['testdata', 'cache', 'shots', 'node_modules/.cache', 'shot-open.png', 'shot-open2.png', '.stopmem', '.stopmem2', '.git', 'dist', '.workbuddy']);
  for (const name of fs.readdirSync(SRC)) {
    if (skip.has(name)) continue;
    const from = path.join(SRC, name);
    const to = path.join(DEST, name);
    const st = fs.statSync(from);
    if (st.isDirectory()) fs.cpSync(from, to, { recursive: true, force: true });
    else fs.copyFileSync(from, to);
    console.log('  +', name);
  }
  // 清掉历史版本遗留在安装目录里的 .git（早期版本没有跳过它）
  const staleGit = path.join(DEST, '.git');
  if (fs.existsSync(staleGit)) {
    try { fs.rmSync(staleGit, { recursive: true, force: true }); console.log('  - 清理遗留 .git'); }
    catch (e) { console.log('  ! 无法清理遗留 .git：', e.code || e.message); }
  }
  // node_modules 必须完整拷贝（含 sharp 的原生二进制）
  fs.cpSync(path.join(SRC, 'node_modules'), path.join(DEST, 'node_modules'), { recursive: true, force: true });
  console.log('  + node_modules');

  const vbs = path.join(DEST, 'start.vbs');
  writeVbs(vbs, vbsContent(process.execPath));
  console.log('  + start.vbs');

  const icon = path.join(DEST, 'icon.ico');
  const desktop = path.join(os.homedir(), 'Desktop');
  const startMenu = path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'Microsoft', 'Windows', 'Start Menu', 'Programs');
  fs.mkdirSync(startMenu, { recursive: true });

  const links = [path.join(desktop, '超大图片查看器.lnk'), path.join(startMenu, '超大图片查看器.lnk')];
  const ps = [
    '$ErrorActionPreference="Stop"',
    '$ws = New-Object -ComObject WScript.Shell',
    'foreach ($p in @($env:LIV_LNK1, $env:LIV_LNK2)) {',
    '  if (-not $p) { continue }',
    '  $s = $ws.CreateShortcut($p)',
    '  $s.TargetPath = $env:LIV_VBS',
    '  $s.WorkingDirectory = $env:LIV_DIR',
    '  if (Test-Path $env:LIV_ICON) { $s.IconLocation = $env:LIV_ICON }',
    '  $s.Description = "超大图片查看器（支持 10GB 以内高清大图）"',
    '  $s.Save()',
    '}'
  ].join(';');
  execFileSync('powershell.exe', ['-NoProfile', '-Command', ps], {
    stdio: 'inherit',
    env: { ...process.env, LIV_LNK1: links[0], LIV_LNK2: links[1], LIV_VBS: vbs, LIV_DIR: DEST, LIV_ICON: icon }
  });
  for (const l of links) console.log(fs.existsSync(l) ? '  ✔ 快捷方式: ' + l : '  ✘ 快捷方式创建失败: ' + l);

  console.log('\n安装完成。双击桌面「超大图片查看器」即可启动。');
  console.log('卸载：删除 ' + DEST + ' 与上述两个快捷方式即可。');
})();
