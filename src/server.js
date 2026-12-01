const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const XLSX = require('xlsx');
const QRCode = require('qrcode');
const puppeteer = require('puppeteer');
const { Client, LocalAuth, MessageMedia } = require('whatsapp-web.js');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

const PORT = process.env.PORT || 3000;
const UPLOAD_DIR = path.join(__dirname, '../uploads');
const MAX_MENSAJES = 50;
const INTERVALO_MS = 60 * 1000;
const MAX_SESSIONS = 8;
const PROTOCOL_TIMEOUT = 120000; // 2 minutos

if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true });

// ─── Shared browser ───────────────────────────────────────────────────────────
let sharedBrowser = null;
let browserLaunching = false;

async function getSharedBrowser() {
  // Si hay un lanzamiento en curso, esperar hasta que termine
  if (browserLaunching) {
    await new Promise(resolve => setTimeout(resolve, 5000));
    return getSharedBrowser();
  }

  // Si el browser existe y está conectado, devolverlo
  if (sharedBrowser) {
    try {
      if (sharedBrowser.isConnected()) return sharedBrowser;
    } catch (_) {}
    // No está conectado — limpiar
    sharedBrowser = null;
  }

  browserLaunching = true;
  console.log('Launching shared browser...');

  try {
    sharedBrowser = await puppeteer.launch({
      headless: true,
      protocolTimeout: PROTOCOL_TIMEOUT,
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-gpu',
        '--no-first-run',
        '--no-zygote',
        '--single-process',
        '--disable-extensions',
        '--disable-background-networking',
        '--disable-default-apps',
        '--js-flags=--max-old-space-size=512',
      ]
    });

    sharedBrowser.on('disconnected', () => {
      console.warn('Shared browser disconnected — will relaunch on next request');
      sharedBrowser = null;
    });

    console.log('Shared browser launched OK');
    return sharedBrowser;
  } catch (err) {
    console.error('Browser launch failed:', err.message);
    sharedBrowser = null;
    throw err;
  } finally {
    browserLaunching = false;
  }
}

// ─── Multer ───────────────────────────────────────────────────────────────────
const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOAD_DIR),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname);
    cb(null, `${Date.now()}-${file.fieldname}${ext}`);
  }
});
const upload = multer({ storage, limits: { fileSize: 20 * 1024 * 1024 } });

const sessions = {};

app.use(express.static(path.join(__dirname, '../public')));

// ─── Health check ─────────────────────────────────────────────────────────────
app.get('/health', (req, res) => {
  const browserOk = sharedBrowser && sharedBrowser.isConnected();
  res.json({
    status: 'ok',
    browser: browserOk ? 'connected' : 'disconnected',
    sessions: Object.keys(sessions).length,
  });
});

// Limpia las sesiones guardadas de WhatsApp en disco
app.get('/clear-sessions', (req, res) => {
  const authDir = path.join(__dirname, '../../.wwebjs_auth');
  const cacheDir = path.join(__dirname, '../../.wwebjs_cache');

  let cleared = [];

  // Destruir todos los clientes activos
  for (const [id, s] of Object.entries(sessions)) {
    if (s.client) { try { s.client.destroy(); } catch (_) {} }
    s.client = null;
    s.ready = false;
  }

  // Borrar carpetas de sesión guardadas
  [authDir, cacheDir].forEach(dir => {
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
      cleared.push(dir);
    }
  });

  // Reiniciar browser
  if (sharedBrowser) {
    try { sharedBrowser.close(); } catch (_) {}
    sharedBrowser = null;
  }

  res.json({ status: 'cleared', dirs: cleared });
});

// ─── Parse Excel ─────────────────────────────────────────────────────────────
function parseExcel(filePath) {
  const wb = XLSX.readFile(filePath);
  const ws = wb.Sheets[wb.SheetNames[0]];
  const rows = XLSX.utils.sheet_to_json(ws, { header: 1, defval: null });
  const contacts = [];
  for (const row of rows) {
    const n1 = row[0] ? String(row[0]).replace(/[^0-9]/g, '').slice(-10) : null;
    const n2 = row[1] ? String(row[1]).replace(/[^0-9]/g, '').slice(-10) : null;
    const nums = [n1, n2].filter(n => n && n.length === 10);
    if (nums.length) contacts.push({ nums });
  }
  return contacts;
}

// ─── Socket.io ────────────────────────────────────────────────────────────────
io.on('connection', (socket) => {
  const activeCount = Object.keys(sessions).length;
  if (activeCount >= MAX_SESSIONS) {
    socket.emit('error', { msg: 'Capacidad máxima alcanzada (8 sesiones). Intenta más tarde.' });
    socket.disconnect();
    return;
  }

  console.log(`Cliente conectado: ${socket.id}`);
  sessions[socket.id] = { client: null, sending: false, count: 0, ready: false };

  socket.on('disconnect', () => {
    const s = sessions[socket.id];
    if (s && s.client) { try { s.client.destroy(); } catch (_) {} }
    delete sessions[socket.id];
    console.log(`Cliente desconectado: ${socket.id}`);
  });

  socket.on('init-whatsapp', async () => {
    const s = sessions[socket.id];

    // Destruir cliente anterior si existe
    if (s.client) {
      try { await s.client.destroy(); } catch (_) {}
      s.client = null;
      s.ready = false;
    }

    socket.emit('wa-status', { msg: 'Iniciando navegador...' });

    try {
      const browser = await getSharedBrowser();
      const wsEndpoint = browser.wsEndpoint();

      socket.emit('wa-status', { msg: 'Conectando a WhatsApp...' });

      const client = new Client({
        authStrategy: new LocalAuth({ clientId: `session-${socket.id}` }),
        puppeteer: {
          browserWSEndpoint: wsEndpoint,
          protocolTimeout: PROTOCOL_TIMEOUT,
        },
        restartOnAuthFail: true,
        takeoverOnConflict: true,
        takeoverTimeoutMs: 10000,
      });

      s.client = client;

      client.on('qr', async (qr) => {
        try {
          const qrImage = await QRCode.toDataURL(qr);
          socket.emit('qr', { qrImage });
        } catch (e) { console.error('QR error:', e.message); }
      });

      client.on('ready', () => {
        console.log(`WhatsApp listo: ${socket.id}`);
        s.ready = true;
        socket.emit('whatsapp-ready');
      });

      client.on('auth_failure', () => {
        s.ready = false;
        socket.emit('error', { msg: 'Error de autenticación. Recarga la página.' });
      });

      client.on('disconnected', (reason) => {
        console.log(`Desconectado (${socket.id}):`, reason);
        s.ready = false;
        socket.emit('whatsapp-disconnected');
      });

      await client.initialize();

    } catch (err) {
      console.error('Initialize error:', err.message);
      // Si el error es de browser caído, limpiar para forzar relanzamiento
      if (err.message.includes('Target closed') || err.message.includes('connect')) {
        sharedBrowser = null;
      }
      socket.emit('error', { msg: 'Error al iniciar WhatsApp. Intenta de nuevo en unos segundos.' });
    }
  });

  socket.on('start-sending', async ({ excelPath, imagePath, mensaje }) => {
    const s = sessions[socket.id];
    if (!s || !s.client || !s.ready) return socket.emit('error', { msg: 'WhatsApp no está conectado.' });
    if (s.sending) return socket.emit('error', { msg: 'Ya hay un envío en curso.' });

    let contacts;
    try { contacts = parseExcel(excelPath); }
    catch (err) { return socket.emit('error', { msg: 'Error al leer el Excel: ' + err.message }); }

    if (!contacts.length) return socket.emit('error', { msg: 'No se encontraron números válidos en el Excel.' });

    let media = null;
    if (imagePath && fs.existsSync(imagePath)) {
      try { media = MessageMedia.fromFilePath(imagePath); }
      catch (e) { console.error('Media error:', e.message); }
    }

    const limited = contacts.slice(0, MAX_MENSAJES);
    s.sending = true;
    s.count = 0;
    socket.emit('sending-started', { total: limited.length });

    for (let i = 0; i < limited.length; i++) {
      if (!s.sending) break;
      const contacto = limited[i];

      for (const num of contacto.nums) {
        if (!s.sending) break;
        try {
          // getNumberId devuelve el ID real que WhatsApp tiene para el número (o null si no existe).
          // Es más robusto que armar "57XXXXXXXXXX@c.us" a mano.
          const numberId = await s.client.getNumberId(`57${num}`);
          if (!numberId) {
            socket.emit('msg-status', { i: i + 1, total: limited.length, numero: num, status: 'no_registrado' });
          } else {
            const chatId = numberId._serialized;
            const opts = { sendSeen: false };
            if (media) await s.client.sendMessage(chatId, media, { ...opts, caption: mensaje });
            else await s.client.sendMessage(chatId, mensaje, opts);
            s.count++;
            socket.emit('msg-status', { i: i + 1, total: limited.length, numero: num, status: 'enviado' });
          }
        } catch (err) {
          const msg = err.message || '';
          const isFrameError = msg.includes('detached') || msg.includes('Execution context') || msg.includes('Target closed') || msg.includes('Frame');
          console.warn(`Error en ${num}:`, msg);
          socket.emit('msg-status', {
            i: i + 1, total: limited.length, numero: num, status: 'error',
            razon: isFrameError ? 'Error transitorio de conexión' : msg
          });
        }

        if (i < limited.length - 1) await sleep(INTERVALO_MS);
      }
    }

    s.sending = false;
    socket.emit('sending-done', { enviados: s.count, total: limited.length });
  });

  socket.on('stop-sending', () => {
    const s = sessions[socket.id];
    if (s) s.sending = false;
    socket.emit('sending-stopped');
  });
});

// ─── Upload ───────────────────────────────────────────────────────────────────
app.post('/upload', upload.fields([
  { name: 'excel', maxCount: 1 },
  { name: 'imagen', maxCount: 1 }
]), (req, res) => {
  const result = {};
  if (req.files.excel) result.excelPath = req.files.excel[0].path;
  if (req.files.imagen) result.imagePath = req.files.imagen[0].path;
  res.json(result);
});

// ─── Error handler global ─────────────────────────────────────────────────────
process.on('unhandledRejection', (reason) => {
  const msg = reason && reason.message ? reason.message : String(reason);
  if (
    msg.includes('detached') || msg.includes('Execution context') ||
    msg.includes('Target closed') || msg.includes('Frame') || msg.includes('null')
  ) {
    console.warn('Puppeteer error capturado globalmente:', msg);
  } else {
    console.error('Unhandled rejection:', msg);
  }
});

function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

// Pre-lanzar browser al arrancar
getSharedBrowser().catch(err => console.error('Pre-launch failed:', err.message));

server.listen(PORT, () => console.log(`✅ Plataforma corriendo en http://localhost:${PORT}`));