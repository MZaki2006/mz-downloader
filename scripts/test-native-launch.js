const { spawn, execSync } = require('child_process');
const fs = require('fs');

try {
  execSync('taskkill /IM "MZ Downloader.exe" /F', { stdio: 'ignore' });
} catch {}

const child = spawn('cmd.exe', ['/c', 'D:\\APP2\\MZ Downloader\\native-host\\mz-native-host.bat'], {
  stdio: ['pipe', 'pipe', 'pipe'],
});

const payload = Buffer.from(JSON.stringify({ action: 'launch' }), 'utf-8');
const header = Buffer.alloc(4);
header.writeUInt32LE(payload.length, 0);
child.stdin.write(Buffer.concat([header, payload]));
child.stdin.end();

let out = Buffer.alloc(0);
child.stdout.on('data', (d) => {
  out = Buffer.concat([out, d]);
});
child.on('close', async () => {
  if (out.length >= 4) {
    const len = out.readUInt32LE(0);
    const resp = out.subarray(4, 4 + len).toString('utf-8');
    console.log('Native host response:', resp);
  } else {
    console.log('Native host raw output:', out.toString('utf-8'));
  }

  let ok = false;
  for (let i = 0; i < 25; i++) {
    await new Promise((r) => setTimeout(r, 500));
    try {
      const r = await fetch('http://127.0.0.1:45731/health').then((x) => x.json());
      if (r.ok) {
        console.log('Launched app HEALTH OK:', JSON.stringify(r));
        ok = true;
        break;
      }
    } catch {}
  }

  const tasks = JSON.parse(fs.readFileSync('D:/APP2/MZ Downloader/data/tasks.json', 'utf-8'));
  const history = JSON.parse(fs.readFileSync('D:/APP2/MZ Downloader/data/history.json', 'utf-8'));
  console.log('Cleaned broken tasks -> tasks.length =', tasks.length, 'history.length =', history.length);
  process.exit(ok && tasks.length === 0 ? 0 : 1);
});
