const { spawn } = require('child_process');
const path = require('path');

// Chrome Native Messaging protocol: 4-byte little-endian length prefix + UTF-8 JSON
function sendMessage(obj) {
  const json = Buffer.from(JSON.stringify(obj), 'utf-8');
  const len = Buffer.alloc(4);
  len.writeUInt32LE(json.length, 0);
  process.stdout.write(Buffer.concat([len, json]));
}

let buffer = Buffer.alloc(0);
process.stdin.on('data', (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  if (buffer.length < 4) return;
  const msgLen = buffer.readUInt32LE(0);
  if (buffer.length < 4 + msgLen) return;
  const body = buffer.slice(4, 4 + msgLen).toString('utf-8');
  buffer = buffer.slice(4 + msgLen);

  try {
    const msg = JSON.parse(body);
    if (msg.action === 'launch') {
      const exePath = path.resolve(__dirname, '..', 'MZ Downloader.exe');
      const args = msg.background ? ['--minimized'] : [];
      const child = spawn(exePath, args, {
        detached: true,
        stdio: 'ignore',
        windowsHide: Boolean(msg.background),
      });
      child.unref();
      sendMessage({ ok: true, launched: exePath, background: Boolean(msg.background) });
    } else {
      sendMessage({ ok: true });
    }
  } catch (err) {
    sendMessage({ ok: false, error: String(err) });
  }
  setTimeout(() => process.exit(0), 200);
});
