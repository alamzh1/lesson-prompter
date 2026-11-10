// «Предыдущее приложение» для теста фокуса: обычное окно с полем, значение поля печатается в stdout.
const { app, BrowserWindow } = require('electron');

const html = `<!doctype html><html><body><input id="field" autofocus style="width:90%">
<script>const f=document.getElementById('field');f.addEventListener('input',()=>{document.title='VALUE:'+f.value});window.addEventListener('focus',()=>f.focus());</script></body></html>`;

app.whenReady().then(async () => {
  const win = new BrowserWindow({ width: 320, height: 120, x: 40, y: 500, webPreferences: { sandbox: true } });
  win.webContents.on('page-title-updated', (_event, title) => process.stdout.write(`${title}\n`));
  await win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
  app.focus({ steal: true });
  win.focus();
  process.stdout.write(`READY:${process.pid}\n`);
});
